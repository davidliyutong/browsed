import type { StreamProtocol } from "@/api";

export type DisplayMode = "fit" | "actual";
export type StreamPhase = "connecting" | "connected" | "reconnecting" | "closed";
export type TerminalCloseCode = 4001 | 4003 | 4004 | 4008;
export type CloseOverlayCode = TerminalCloseCode | "disconnected";

export function isTerminalCloseCode(code: number): code is TerminalCloseCode {
  return code === 4001 || code === 4003 || code === 4004 || code === 4008;
}

/** Imperative surface exposed by any stream viewport adapter (RFB, KasmVNC, WebRTC). */
export interface StreamViewportHandle {
  sendClipboard: (text: string) => void;
  blur: () => void;
  focus: () => void;
}

export interface StreamViewportProps {
  browserId: string;
  protocol: StreamProtocol;
  enabled: boolean;
  reconnectNonce: number;
  canInteract: boolean;
  displayMode: DisplayMode;
  allowDynamicResize: boolean;
  dynamicResize: boolean;
  onPhaseChange: (phase: StreamPhase) => void;
  onClipboard: (text: string) => void;
  onTerminalClose: (code: TerminalCloseCode) => void;
}
