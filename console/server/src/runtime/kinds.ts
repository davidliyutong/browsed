// Extensible registry of supported browser kinds (e.g. "chromium"; future: "firefox", "chrome").
import type { BrowserKind, StreamProtocol } from "../types";

export type BrowserKindEnvContext = {
  hasSeccomp: boolean;
};

export type BrowserKindDescriptor = {
  readonly kind: BrowserKind;
  readonly defaultStreamProtocol: StreamProtocol;
  readonly defaultImage: string;
  /** Engine-specific container environment variables (e.g. CHROMIUM_SANDBOX for Chromium). */
  readonly extraEnv?: (ctx: BrowserKindEnvContext) => string[];
};

export const CHROMIUM_KIND: BrowserKindDescriptor = {
  kind: "chromium",
  defaultStreamProtocol: "rfb-novnc",
  defaultImage: "browsed-browser-chromium:dev",
  extraEnv: ({ hasSeccomp }) => [`CHROMIUM_SANDBOX=${hasSeccomp ? "true" : "false"}`],
};

export class BrowserKindRegistry {
  private readonly kinds = new Map<string, BrowserKindDescriptor>();

  constructor(list: readonly BrowserKindDescriptor[] = [CHROMIUM_KIND]) {
    for (const d of list) this.register(d);
  }

  register(descriptor: BrowserKindDescriptor): void {
    this.kinds.set(descriptor.kind, descriptor);
  }

  get(kind: string): BrowserKindDescriptor | undefined {
    return this.kinds.get(kind);
  }

  has(kind: string): boolean {
    return this.kinds.has(kind);
  }

  list(): readonly BrowserKind[] {
    return [...this.kinds.keys()] as BrowserKind[];
  }
}

export const defaultBrowserKinds = new BrowserKindRegistry();

export function supportedBrowserKinds(): readonly BrowserKind[] {
  return defaultBrowserKinds.list();
}

export function getBrowserKind(kind: BrowserKind): BrowserKindDescriptor {
  const desc = defaultBrowserKinds.get(kind);
  if (!desc) throw new Error(`unsupported browser kind: ${kind}`);
  return desc;
}
