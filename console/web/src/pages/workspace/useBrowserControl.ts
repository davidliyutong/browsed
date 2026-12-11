import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  type BrowserRole,
  type CollabMode,
  type ControlClientMsg,
  type ControlServerMsg,
  type Participant,
} from "@/api";
import { isTerminalCloseCode, type TerminalCloseCode } from "./stream/types";

export interface ControlState {
  selfSessionId: string;
  role: BrowserRole;
  collabMode: CollabMode;
  controllerSessionId: string | null;
  participants: Participant[];
}

/**
 * Policy boundary for client-side interactivity.
 * Extend this switch when adding `concurrent` or `partitioned` collaboration modes.
 */
export function canInteractForCollabMode(
  collabMode: CollabMode,
  role: BrowserRole,
  isController: boolean,
): boolean {
  if (role !== "operator") return false;
  switch (collabMode) {
    case "exclusive":
      return isController;
    default:
      return false;
  }
}

export function useBrowserControl({
  browserId,
  enabled,
  reconnectNonce,
  onTerminalClose,
  onControlLost,
  onServerError,
}: {
  browserId: string | null;
  enabled: boolean;
  reconnectNonce: number;
  onTerminalClose: (code: TerminalCloseCode) => void;
  onControlLost?: (nextController: Participant) => void;
  onServerError?: (message: string) => void;
}) {
  const [controlState, setControlState] = useState<ControlState | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const prevControllerRef = useRef<string | null>(null);

  const onTerminalCloseRef = useRef(onTerminalClose);
  onTerminalCloseRef.current = onTerminalClose;
  const onControlLostRef = useRef(onControlLost);
  onControlLostRef.current = onControlLost;
  const onServerErrorRef = useRef(onServerError);
  onServerErrorRef.current = onServerError;

  useEffect(() => {
    setControlState(null);
    prevControllerRef.current = null;
  }, [browserId]);

  useEffect(() => {
    if (!browserId || !enabled) {
      return;
    }

    let disposed = false;
    let terminal = false;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let attempt = 0;

    const cleanupSocket = () => {
      if (pingTimer != null) {
        window.clearInterval(pingTimer);
        pingTimer = null;
      }
      if (wsRef.current) {
        const old = wsRef.current;
        wsRef.current = null;
        old.onopen = null;
        old.onmessage = null;
        old.onclose = null;
        old.onerror = null;
        try {
          old.close();
        } catch {
          // ignore
        }
      }
    };

    const scheduleReconnect = () => {
      if (disposed || terminal || reconnectTimer != null) return;
      const delay = Math.min(10_000, 1000 * 2 ** Math.min(attempt, 4));
      attempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (!disposed && !terminal) connect();
      }, delay);
    };

    const connect = () => {
      if (disposed || terminal) return;
      cleanupSocket();

      const ws = new WebSocket(api.browsers.controlWsUrl(browserId));
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed || wsRef.current !== ws) return;
        attempt = 0;
        pingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            const msg: ControlClientMsg = { type: "ping" };
            ws.send(JSON.stringify(msg));
          }
        }, 25_000);
      };

      ws.onmessage = (ev) => {
        if (disposed || wsRef.current !== ws) return;
        try {
          const msg = JSON.parse(String(ev.data)) as ControlServerMsg;
          if (msg.type === "state") {
            const wasMe =
              prevControllerRef.current != null && prevControllerRef.current === msg.self_session_id;
            const isNowMe = msg.controller_session_id === msg.self_session_id;
            prevControllerRef.current = msg.controller_session_id;
            setControlState({
              selfSessionId: msg.self_session_id,
              role: msg.role,
              collabMode: msg.collab_mode,
              controllerSessionId: msg.controller_session_id,
              participants: msg.participants,
            });
            if (wasMe && !isNowMe && msg.controller_session_id != null) {
              const nextCtrl = msg.participants.find((p) => p.session_id === msg.controller_session_id);
              if (nextCtrl) onControlLostRef.current?.(nextCtrl);
            }
          } else if (msg.type === "error") {
            onServerErrorRef.current?.(msg.message || msg.code);
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = (ev) => {
        if (disposed || wsRef.current !== ws) return;
        if (pingTimer != null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (isTerminalCloseCode(ev.code)) {
          terminal = true;
          cleanupSocket();
          onTerminalCloseRef.current(ev.code);
        } else if (!terminal) {
          scheduleReconnect();
        }
      };
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer != null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      cleanupSocket();
    };
  }, [browserId, enabled, reconnectNonce]);

  const sendControl = useCallback((msg: ControlClientMsg): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }, []);

  return { controlState, sendControl };
}
