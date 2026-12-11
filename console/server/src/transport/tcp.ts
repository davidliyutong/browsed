import net from "node:net";
import type { Duplex } from "node:stream";
import type { BrowserTransport } from "./types";

const CONNECT_TIMEOUT_MS = 10_000;

/** Connects to a remote browser RFB endpoint over TCP (uri: `tcp://host:port`). */
export class TcpTransport implements BrowserTransport {
  readonly scheme = "tcp" as const;

  dial(uri: string, signal?: AbortSignal): Promise<Duplex> {
    if (!uri.startsWith("tcp://")) {
      return Promise.reject(new Error(`TcpTransport expected tcp:// URI, got ${uri}`));
    }
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      return Promise.reject(new Error(`invalid tcp:// URI: ${uri}`));
    }
    const host = parsed.hostname;
    const port = Number(parsed.port);
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return Promise.reject(new Error(`invalid tcp:// URI: ${uri}`));
    }

    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
      const sock = net.createConnection({ host, port });
      sock.setNoDelay(true);
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        sock.destroy();
        reject(err);
      };
      const onAbort = () => fail(signal?.reason ?? new Error("aborted"));
      const timer = setTimeout(() => fail(new Error(`TCP dial timed out (${host}:${port})`)), CONNECT_TIMEOUT_MS);
      signal?.addEventListener("abort", onAbort, { once: true });
      sock.once("connect", () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(sock);
      });
      sock.once("error", fail);
    });
  }
}
