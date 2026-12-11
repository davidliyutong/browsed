import type { Duplex } from "node:stream";

export interface BrowserTransport {
  readonly scheme: "unix" | "tcp" | "tls";
  dial(uri: string, signal?: AbortSignal): Promise<Duplex>;
}
