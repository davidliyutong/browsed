import { createAdaptorServer } from "@hono/node-server";
import { Hono } from "hono";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { createApp } from "../src/app";
import { SessionHub } from "../src/collab/hub";
import { migrate } from "../src/db/migrations";
import { NodeD1 } from "../src/db/node-sqlite";
import type { Bindings } from "../src/env";
import { createUpgradeHandler } from "../src/routes/ws";
import { MockRuntime } from "../src/runtime/mock";
import { verifyVncAuthResponse } from "../src/stream/vnc-auth";
import { TransportRegistry } from "../src/transport";

export type TestHarness = {
  db: NodeD1;
  runtime: MockRuntime;
  hub: SessionHub;
  transports: TransportRegistry;
  env: Bindings;
  baseUrl: string;
  wsBaseUrl: string;
  server: Server;
  close: () => Promise<void>;
  apiFetch: (path: string, init?: RequestInit & { cookie?: string; peerIp?: string }) => Promise<Response>;
};

export async function createTestHarness(opts?: {
  bootstrapSecret?: string;
  publicUrl?: string;
  trustProxy?: boolean;
  transportUriFor?: (browserId: string) => string;
  maxUploadBytes?: number;
}): Promise<TestHarness> {
  const db = new NodeD1(":memory:");
  await migrate(db);
  const runtime = new MockRuntime({ transportUriFor: opts?.transportUriFor });
  await runtime.init();
  const hub = new SessionHub();
  const transports = new TransportRegistry();

  const env: Bindings = {
    DB: db,
    APP_SECRET: "test-app-secret-0123456789abcdef0123456789abcdef",
    BOOTSTRAP_SECRET: opts?.bootstrapSecret ?? "test-bootstrap-secret",
    PUBLIC_URL: opts?.publicUrl,
    TRUST_PROXY: opts?.trustProxy,
    MAX_UPLOAD_BYTES: opts?.maxUploadBytes,
    RUNTIME: runtime,
    TRANSPORTS: transports,
    HUB: hub,
  };

  const api = createApp();
  const root = new Hono();
  root.all("/api", (c) => api.fetch(c.req.raw, env));
  root.all("/api/*", (c) => api.fetch(c.req.raw, env));

  const server = createAdaptorServer({ fetch: root.fetch }) as Server;
  server.on("upgrade", createUpgradeHandler(env));

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsBaseUrl = `ws://127.0.0.1:${addr.port}`;

  const apiFetch = (path: string, init?: RequestInit & { cookie?: string; peerIp?: string }) => {
    const headers = new Headers(init?.headers);
    if (init?.cookie) headers.set("cookie", init.cookie);
    if (init?.peerIp) headers.set("x-netbird-peer-ip", init.peerIp);
    return fetch(`${baseUrl}${path}`, {
      ...init,
      headers,
      redirect: init?.redirect ?? "manual",
    });
  };

  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    runtime.cleanup();
  };

  return { db, runtime, hub, transports, env, baseUrl, wsBaseUrl, server, close, apiFetch };
}

/** Extracts `name=value` pairs from Set-Cookie headers for forwarding in subsequent requests. */
export function extractCookies(res: Response): string {
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return list.map((c) => c.split(";")[0]!).join("; ");
}

/** Standard 32bpp 24-depth trueColor PixelFormat buffer (16 bytes). */
export function defaultPixelFormatBuf(): Buffer {
  const pf = Buffer.alloc(16);
  pf[0] = 32; // bits-per-pixel
  pf[1] = 24; // depth
  pf[2] = 0; // big-endian
  pf[3] = 1; // true-color
  pf.writeUInt16BE(255, 4); // red-max
  pf.writeUInt16BE(255, 6); // green-max
  pf.writeUInt16BE(255, 8); // blue-max
  pf[10] = 16; // red-shift
  pf[11] = 8; // green-shift
  pf[12] = 0; // blue-shift
  return pf;
}

export type MockRfbConnection = {
  socket: net.Socket;
  authRole: "interact" | "viewOnly" | null;
  clientInitShared: number | null;
  receivedChunks: Buffer[];
  handshakeDone: Promise<void>;
  sendRaw: (buf: Buffer) => void;
};

/**
 * Lightweight mock RFB 3.8 server speaking real VncAuth (2) with distinct interact & viewOnly
 * passwords over either a Unix domain socket or TCP loopback port.
 */
export class MockRfbServer {
  readonly server: net.Server;
  readonly connections: MockRfbConnection[] = [];
  private readonly challenge: Buffer;

  constructor(
    private readonly secrets: { interact: string; viewOnly: string },
    challenge?: Buffer,
  ) {
    this.challenge = challenge ?? Buffer.from("0123456789abcdef", "ascii");
    this.server = net.createServer((sock) => this.handleClient(sock));
  }

  async listenTcp(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const addr = this.server.address() as AddressInfo;
    return `tcp://127.0.0.1:${addr.port}`;
  }

  async listenUnix(socketPath: string): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(socketPath, resolve));
    return `unix://${socketPath}`;
  }

  async close(): Promise<void> {
    for (const c of this.connections) c.socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private handleClient(sock: net.Socket): void {
    let resolveDone!: () => void;
    let rejectDone!: (err: Error) => void;
    const handshakeDone = new Promise<void>((res, rej) => {
      resolveDone = res;
      rejectDone = rej;
    });

    const conn: MockRfbConnection = {
      socket: sock,
      authRole: null,
      clientInitShared: null,
      receivedChunks: [],
      handshakeDone,
      sendRaw: (buf) => {
        if (!sock.destroyed) sock.write(buf);
      },
    };
    this.connections.push(conn);

    let stage: "version" | "sectype" | "vncauth" | "clientinit" | "running" = "version";
    let buf: Buffer = Buffer.alloc(0);

    // Send ProtocolVersion 3.8
    sock.write(Buffer.from("RFB 003.008\n", "ascii"));

    sock.on("data", (chunk: Buffer) => {
      if (stage === "running") {
        conn.receivedChunks.push(Buffer.from(chunk));
        return;
      }
      buf = Buffer.concat([buf, chunk]);

      while (true) {
        if (stage === "version") {
          if (buf.length < 12) return;
          buf = buf.subarray(12);
          // Offer only VncAuth (2)
          sock.write(Buffer.from([1, 2]));
          stage = "sectype";
        } else if (stage === "sectype") {
          if (buf.length < 1) return;
          const chosen = buf[0]!;
          buf = buf.subarray(1);
          if (chosen !== 2) {
            sock.destroy();
            rejectDone(new Error(`unexpected sectype ${chosen}`));
            return;
          }
          sock.write(this.challenge);
          stage = "vncauth";
        } else if (stage === "vncauth") {
          if (buf.length < 16) return;
          const resp = buf.subarray(0, 16);
          buf = buf.subarray(16);
          if (verifyVncAuthResponse(this.secrets.interact, this.challenge, resp)) {
            conn.authRole = "interact";
          } else if (verifyVncAuthResponse(this.secrets.viewOnly, this.challenge, resp)) {
            conn.authRole = "viewOnly";
          } else {
            const fail = Buffer.alloc(4);
            fail.writeUInt32BE(1, 0);
            sock.write(fail);
            sock.end();
            rejectDone(new Error("invalid VncAuth password"));
            return;
          }
          sock.write(Buffer.from([0, 0, 0, 0])); // SecurityResult = OK
          stage = "clientinit";
        } else if (stage === "clientinit") {
          if (buf.length < 1) return;
          conn.clientInitShared = buf[0]!;
          buf = buf.subarray(1);
          const name = Buffer.from("mock-desktop", "utf8");
          const init = Buffer.alloc(24 + name.length);
          init.writeUInt16BE(1280, 0);
          init.writeUInt16BE(800, 2);
          defaultPixelFormatBuf().copy(init, 4);
          init.writeUInt32BE(name.length, 20);
          name.copy(init, 24);
          sock.write(init);
          stage = "running";
          resolveDone();
          if (buf.length > 0) {
            conn.receivedChunks.push(Buffer.from(buf));
            buf = Buffer.alloc(0);
          }
          return;
        } else {
          return;
        }
      }
    });

    sock.once("error", (err) => rejectDone(err));
  }
}
