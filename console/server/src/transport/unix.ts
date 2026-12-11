import net from "node:net";
import type { Duplex } from "node:stream";
import type { BrowserTransport } from "./types";

const MAX_RETRIES = 10;
const RETRY_DELAY_MS = 150;
const CONNECT_TIMEOUT_MS = 5_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function connectOnce(socketPath: string, signal?: AbortSignal): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const sock = net.createConnection({ path: socketPath });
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
    const timer = setTimeout(() => fail(new Error(`Unix socket dial timed out (${socketPath})`)), CONNECT_TIMEOUT_MS);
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

/** Connects to a browser's RFB Unix domain socket (uri: `unix:///path/to/vnc.sock`). */
export class UnixSocketTransport implements BrowserTransport {
  readonly scheme = "unix" as const;

  async dial(uri: string, signal?: AbortSignal): Promise<Duplex> {
    if (!uri.startsWith("unix://")) {
      throw new Error(`UnixSocketTransport expected unix:// URI, got ${uri}`);
    }
    const socketPath = uri.slice("unix://".length);
    if (!socketPath) throw new Error("empty unix socket path");

    let lastErr: unknown;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        return await connectOnce(socketPath, signal);
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException).code;
        if ((code === "ENOENT" || code === "ECONNREFUSED") && attempt + 1 < MAX_RETRIES) {
          await sleep(RETRY_DELAY_MS, signal);
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }
}
