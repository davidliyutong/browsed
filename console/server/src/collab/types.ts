import type { BrowserRole, CollabMode, UserRef } from "../types";

export type InputEvent =
  | { kind: "key"; down: boolean; keysym: number }
  | { kind: "pointer"; buttonMask: number; x: number; y: number }
  | { kind: "qemu_key"; down: boolean; keysym: number; keycode: number };

export interface LiveSession {
  readonly sessionId: string;
  readonly authSessionId: string;
  readonly browserId: string;
  readonly user: UserRef;
  readonly role: BrowserRole;
  readonly isAdmin: boolean;
  readonly allowDynamicResize: boolean;
  readonly isController: boolean;
}

export interface CollabPolicy {
  readonly mode: CollabMode | "concurrent" | "partitioned";
  canSendInput(session: LiveSession, event: InputEvent): boolean;
  canResize(session: LiveSession): boolean;
  canWriteClipboard(session: LiveSession): boolean;
  canReadClipboard(session: LiveSession): boolean;
}
