import type { WebSocket } from "ws";
import type { CollabPolicy, LiveSession } from "../collab/types";
import type { BootstrapSecrets } from "../runtime/types";
import type { BrowserTransport } from "../transport/types";

export interface StreamContext {
  readonly ws: WebSocket;
  readonly transport: { dial(uri: string, signal?: AbortSignal): Promise<import("node:stream").Duplex> } | BrowserTransport;
  readonly transportUri: string;
  readonly secrets: BootstrapSecrets;
  readonly getSession: () => LiveSession;
  readonly getPolicy: () => CollabPolicy;
}

export interface StreamAdapter {
  readonly protocol: "rfb-novnc" | "kasmvnc" | "webrtc";
  attach(ctx: StreamContext): Promise<void>;
}
