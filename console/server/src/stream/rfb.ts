// RfbNoVncAdapter: bridges browser @novnc/novnc WebSocket (SecurityType=None) to
// upstream Xvnc over BrowserTransport (SecurityType=VncAuth with role-bound password),
// enforcing bidirectional C2SRfbGate and S2CRfbFilter in real time.
import type { Duplex } from "node:stream";
import type { RawData, WebSocket } from "ws";
import { WS_CLOSE } from "../types";
import { C2SRfbGate, parsePixelFormat, RfbProtocolError, S2CRfbFilter } from "./rfb-parser";
import type { StreamAdapter, StreamContext } from "./types";
import { vncAuthResponse } from "./vnc-auth";

const RFB_VERSION_38 = Buffer.from("RFB 003.008\n", "ascii");
const RFB_VERSION_RE = /^RFB \d{3}\.\d{3}\n$/;
const SEC_TYPE_NONE = 1;
const SEC_TYPE_VNC_AUTH = 2;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_HANDSHAKE_QUEUE_BYTES = 1024 * 1024; // 1 MiB cap on pre-streaming handshake queue

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(data as Uint8Array);
}

/** Async buffered byte reader supporting exact-length reads & lossless tail draining after handshake. */
class ByteQueue {
  private buf: Buffer = Buffer.alloc(0);
  private closed: Error | null = null;
  private waiter: {
    need: number;
    resolve: (data: Buffer) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  push(chunk: Buffer): void {
    if (chunk.length === 0 || this.closed) return;
    if (this.buf.length + chunk.length > MAX_HANDSHAKE_QUEUE_BYTES) {
      this.buf = Buffer.alloc(0);
      this.fail(new RfbProtocolError("RFB handshake buffer limit exceeded"));
      return;
    }
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    this.checkWaiter();
  }

  fail(err: Error): void {
    if (this.closed) return;
    this.closed = err;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  readExact(n: number, timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<Buffer> {
    if (n === 0) return Promise.resolve(Buffer.alloc(0));
    if (this.buf.length >= n) {
      const out = Buffer.from(this.buf.subarray(0, n));
      this.buf = this.buf.length === n ? Buffer.alloc(0) : Buffer.from(this.buf.subarray(n));
      return Promise.resolve(out);
    }
    if (this.closed) return Promise.reject(this.closed);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter) {
          this.waiter = null;
          reject(new Error(`RFB handshake timed out waiting for ${n} bytes`));
        }
      }, timeoutMs);
      this.waiter = { need: n, resolve, reject, timer };
    });
  }

  drain(): Buffer {
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    return rest;
  }

  private checkWaiter(): void {
    if (!this.waiter || this.buf.length < this.waiter.need) return;
    const w = this.waiter;
    this.waiter = null;
    clearTimeout(w.timer);
    const out = Buffer.from(this.buf.subarray(0, w.need));
    this.buf = this.buf.length === w.need ? Buffer.alloc(0) : Buffer.from(this.buf.subarray(w.need));
    w.resolve(out);
  }
}

function safeWsSend(ws: WebSocket, data: Buffer): void {
  if (ws.readyState === ws.OPEN) {
    try {
      ws.send(data, { binary: true }, () => {});
    } catch {
      // Ignore write errors on dying sockets.
    }
  }
}

function safeUpstreamWrite(upstream: Duplex, data: Buffer): void {
  if (!upstream.destroyed && upstream.writable) {
    upstream.write(data);
  }
}

function safeWsClose(ws: WebSocket, code: number, reason: string): void {
  if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
    try {
      ws.close(code, reason);
    } catch {
      // Ignore close errors on already-closing sockets.
    }
  }
}

export class RfbNoVncAdapter implements StreamAdapter {
  readonly protocol = "rfb-novnc" as const;

  async attach(ctx: StreamContext): Promise<void> {
    const { ws } = ctx;
    if (ws.readyState !== ws.OPEN) return;

    const clientQ = new ByteQueue();
    const upstreamQ = new ByteQueue();

    const onWsHandshakeMsg = (data: RawData) => clientQ.push(rawDataToBuffer(data));
    const onWsHandshakeClose = () => clientQ.fail(new Error("client websocket closed"));
    const onWsHandshakeErr = (err: Error) => clientQ.fail(err);

    // Attach client queue before dialing upstream so early client frames are never missed.
    ws.on("message", onWsHandshakeMsg);
    ws.once("close", onWsHandshakeClose);
    ws.once("error", onWsHandshakeErr);

    const ac = new AbortController();
    const onEarlyClose = () => ac.abort(new Error("client closed during connect"));
    ws.once("close", onEarlyClose);

    let upstream: Duplex;
    try {
      upstream = await ctx.transport.dial(ctx.transportUri, ac.signal);
    } catch (err) {
      ws.off("close", onEarlyClose);
      ws.off("message", onWsHandshakeMsg);
      ws.off("close", onWsHandshakeClose);
      ws.off("error", onWsHandshakeErr);
      safeWsClose(ws, 1011, "upstream browser stream unavailable");
      throw err;
    }
    ws.off("close", onEarlyClose);

    if (ws.readyState !== ws.OPEN) {
      ws.off("message", onWsHandshakeMsg);
      ws.off("close", onWsHandshakeClose);
      ws.off("error", onWsHandshakeErr);
      upstream.destroy();
      return;
    }

    const onUpHandshakeData = (chunk: Buffer | string) =>
      upstreamQ.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const onUpHandshakeClose = () => upstreamQ.fail(new Error("upstream socket closed"));
    const onUpHandshakeErr = (err: Error) => upstreamQ.fail(err);

    upstream.on("data", onUpHandshakeData);
    upstream.once("close", onUpHandshakeClose);
    upstream.once("error", onUpHandshakeErr);

    let initialPf;
    try {
      // ---- 1. ProtocolVersion ----
      const upVersion = await upstreamQ.readExact(12);
      if (!RFB_VERSION_RE.test(upVersion.toString("ascii"))) {
        throw new Error(`unexpected upstream RFB version: ${upVersion.toString("ascii")}`);
      }
      safeWsSend(ws, RFB_VERSION_38);

      const clientVersion = await clientQ.readExact(12);
      if (!RFB_VERSION_RE.test(clientVersion.toString("ascii"))) {
        throw new RfbProtocolError("invalid client RFB ProtocolVersion");
      }
      safeUpstreamWrite(upstream, RFB_VERSION_38);

      // ---- 2. Upstream Security Negotiation (VncAuth = 2) ----
      const numUpSec = (await upstreamQ.readExact(1))[0]!;
      if (numUpSec === 0) {
        const reasonLen = (await upstreamQ.readExact(4)).readUInt32BE(0);
        const reason =
          reasonLen > 0 && reasonLen <= 4096 ? (await upstreamQ.readExact(reasonLen)).toString("utf8") : "";
        throw new Error(`upstream rejected handshake: ${reason}`);
      }
      const upSecTypes = await upstreamQ.readExact(numUpSec);
      if (!upSecTypes.includes(SEC_TYPE_VNC_AUTH)) {
        throw new Error("upstream RFB server does not offer VncAuth (2)");
      }
      safeUpstreamWrite(upstream, Buffer.from([SEC_TYPE_VNC_AUTH]));

      const challenge = await upstreamQ.readExact(16);
      // Role-bound upstream VncAuth password: viewer gets viewOnly, operator gets interact.
      const vncPassword = ctx.getSession().role === "operator" ? ctx.secrets.interact : ctx.secrets.viewOnly;
      safeUpstreamWrite(upstream, vncAuthResponse(vncPassword, challenge));

      const upSecResult = (await upstreamQ.readExact(4)).readUInt32BE(0);
      if (upSecResult !== 0) {
        throw new Error(`upstream VncAuth failed (result=${upSecResult})`);
      }

      // ---- 3. Client Security Negotiation (None = 1) ----
      safeWsSend(ws, Buffer.from([1, SEC_TYPE_NONE]));
      const chosenSec = (await clientQ.readExact(1))[0]!;
      if (chosenSec !== SEC_TYPE_NONE) {
        throw new RfbProtocolError(`client requested unsupported security type: ${chosenSec}`);
      }
      safeWsSend(ws, Buffer.from([0, 0, 0, 0])); // SecurityResult = OK

      // ---- 4. ClientInit & ServerInit ----
      await clientQ.readExact(1); // Read client's shared-flag, always force shared=1 upstream!
      safeUpstreamWrite(upstream, Buffer.from([1]));

      const serverInitHeader = await upstreamQ.readExact(24);
      initialPf = parsePixelFormat(serverInitHeader, 4);
      const nameLen = serverInitHeader.readUInt32BE(20);
      if (nameLen > 65_536) {
        throw new Error(`upstream ServerInit desktop name too long: ${nameLen}`);
      }
      const desktopName = await upstreamQ.readExact(nameLen);
      safeWsSend(ws, Buffer.concat([serverInitHeader, desktopName]));
    } catch (err) {
      const failErr = err instanceof Error ? err : new Error(String(err));
      clientQ.fail(failErr);
      upstreamQ.fail(failErr);
      ws.off("message", onWsHandshakeMsg);
      ws.off("close", onWsHandshakeClose);
      ws.off("error", onWsHandshakeErr);
      upstream.off("data", onUpHandshakeData);
      upstream.off("close", onUpHandshakeClose);
      upstream.off("error", onUpHandshakeErr);
      upstream.destroy();
      if (err instanceof RfbProtocolError) {
        safeWsClose(ws, WS_CLOSE.PROTOCOL_VIOLATION, err.message.slice(0, 120));
      } else {
        safeWsClose(ws, 1011, "RFB handshake failed");
      }
      return;
    }

    // ---- 5. Switch cleanly from Handshake queues to live streaming C2S Gate + S2C Filter ----
    ws.off("message", onWsHandshakeMsg);
    ws.off("close", onWsHandshakeClose);
    ws.off("error", onWsHandshakeErr);
    upstream.off("data", onUpHandshakeData);
    upstream.off("close", onUpHandshakeClose);
    upstream.off("error", onUpHandshakeErr);

    // Guard against close events that fired right before swapping listeners.
    if (ws.readyState !== ws.OPEN) {
      if (!upstream.destroyed) upstream.destroy();
      return;
    }
    if (upstream.destroyed || upstream.closed) {
      safeWsClose(ws, 1000, "upstream closed");
      return;
    }

    const s2c = new S2CRfbFilter(initialPf, {
      getSession: ctx.getSession,
      getPolicy: ctx.getPolicy,
      onForward: (chunk) => safeWsSend(ws, chunk),
    });

    const c2s = new C2SRfbGate({
      getSession: ctx.getSession,
      getPolicy: ctx.getPolicy,
      onForward: (frame) => safeUpstreamWrite(upstream, frame),
      onPixelFormat: (pf) => s2c.setPixelFormat(pf),
    });

    let closed = false;
    const onWsMsg = (data: RawData) => {
      if (closed) return;
      try {
        c2s.push(rawDataToBuffer(data));
      } catch (err) {
        if (err instanceof RfbProtocolError) {
          shutdown(WS_CLOSE.PROTOCOL_VIOLATION, err.message.slice(0, 120));
        } else {
          shutdown(1011, "RFB frame processing error");
        }
      }
    };

    const onUpData = (chunk: Buffer | string) => {
      if (closed) return;
      try {
        s2c.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      } catch {
        shutdown(1011, "RFB upstream framing error");
      }
    };

    const shutdown = (wsCode?: number, reason?: string) => {
      if (closed) return;
      closed = true;
      ws.off("message", onWsMsg);
      upstream.off("data", onUpData);
      if (!upstream.destroyed) upstream.destroy();
      if (wsCode !== undefined) safeWsClose(ws, wsCode, reason ?? "");
    };

    ws.on("message", onWsMsg);
    upstream.on("data", onUpData);

    ws.once("close", () => shutdown());
    ws.once("error", () => shutdown());

    upstream.once("close", () => shutdown(1000, "upstream closed"));
    upstream.once("error", () => shutdown(1011, "upstream stream error"));

    // Pump any post-handshake bytes that arrived coalesced with ClientInit / ServerInit!
    const leftoverClient = clientQ.drain();
    if (leftoverClient.length > 0) {
      try {
        c2s.push(leftoverClient);
      } catch (err) {
        if (err instanceof RfbProtocolError) {
          shutdown(WS_CLOSE.PROTOCOL_VIOLATION, err.message.slice(0, 120));
        } else {
          shutdown(1011, "RFB frame processing error");
        }
        return;
      }
    }

    const leftoverUpstream = upstreamQ.drain();
    if (leftoverUpstream.length > 0) {
      try {
        s2c.push(leftoverUpstream);
      } catch {
        shutdown(1011, "RFB upstream framing error");
      }
    }
  }
}
