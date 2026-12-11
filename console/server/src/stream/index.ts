// Extensible registry of remote display stream adapters (e.g. "rfb-novnc"; future: "kasmvnc", "webrtc").
import type { StreamProtocol } from "../types";
import { RfbNoVncAdapter } from "./rfb";
import type { StreamAdapter } from "./types";

export type { StreamAdapter, StreamContext } from "./types";
export { RfbNoVncAdapter } from "./rfb";

export class StreamAdapterRegistry {
  private readonly adapters = new Map<string, StreamAdapter>();

  constructor(list: readonly StreamAdapter[] = [new RfbNoVncAdapter()]) {
    for (const adapter of list) this.register(adapter);
  }

  register(adapter: StreamAdapter): void {
    this.adapters.set(adapter.protocol, adapter);
  }

  get(protocol: string): StreamAdapter | undefined {
    return this.adapters.get(protocol);
  }

  protocols(): readonly StreamProtocol[] {
    return [...this.adapters.keys()] as StreamProtocol[];
  }
}

export const defaultStreamAdapters = new StreamAdapterRegistry();
