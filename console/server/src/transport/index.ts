import type { Duplex } from "node:stream";
import { TcpTransport } from "./tcp";
import type { BrowserTransport } from "./types";
import { UnixSocketTransport } from "./unix";

export type { BrowserTransport } from "./types";
export { TcpTransport } from "./tcp";
export { UnixSocketTransport } from "./unix";

/** Dispatches dial() calls by URI scheme (`unix://`, `tcp://`, etc.). */
export class TransportRegistry {
  private readonly transports = new Map<string, BrowserTransport>();

  constructor(list: BrowserTransport[] = [new UnixSocketTransport(), new TcpTransport()]) {
    for (const t of list) this.register(t);
  }

  register(transport: BrowserTransport): void {
    this.transports.set(transport.scheme, transport);
  }

  dial(uri: string, signal?: AbortSignal): Promise<Duplex> {
    const idx = uri.indexOf("://");
    if (idx <= 0) return Promise.reject(new Error(`invalid transport URI: ${uri}`));
    const scheme = uri.slice(0, idx);
    const transport = this.transports.get(scheme);
    if (!transport) return Promise.reject(new Error(`unsupported transport scheme: ${scheme}`));
    return transport.dial(uri, signal);
  }
}
