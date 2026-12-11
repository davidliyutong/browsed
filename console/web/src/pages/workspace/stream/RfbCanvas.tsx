import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import RFB from "@novnc/novnc";
import { api } from "@/api";
import {
  isTerminalCloseCode,
  type StreamViewportHandle,
  type StreamViewportProps,
} from "./types";

type RfbCanvasProps = Omit<StreamViewportProps, "protocol">;

/**
 * Direct embedded `@novnc/novnc` RFB canvas adapter (zero iframe).
 * Keeps RFB socket, event listeners, and container ResizeObserver isolated behind
 * `StreamViewportHandle` so future `kasmvnc` / `webrtc` adapters drop in cleanly.
 */
export const RfbCanvas = forwardRef<StreamViewportHandle, RfbCanvasProps>(function RfbCanvas(
  {
    browserId,
    enabled,
    reconnectNonce,
    canInteract,
    displayMode,
    allowDynamicResize,
    dynamicResize,
    onPhaseChange,
    onClipboard,
    onTerminalClose,
  },
  ref,
) {
  const stageRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const connectedRef = useRef(false);

  // Refs keep live settings & callbacks fresh across reconnects without tearing down the stream.
  const canInteractRef = useRef(canInteract);
  canInteractRef.current = canInteract;
  const displayModeRef = useRef(displayMode);
  displayModeRef.current = displayMode;
  const allowDynamicResizeRef = useRef(allowDynamicResize);
  allowDynamicResizeRef.current = allowDynamicResize;
  const dynamicResizeRef = useRef(dynamicResize);
  dynamicResizeRef.current = dynamicResize;

  const onPhaseChangeRef = useRef(onPhaseChange);
  onPhaseChangeRef.current = onPhaseChange;
  const onClipboardRef = useRef(onClipboard);
  onClipboardRef.current = onClipboard;
  const onTerminalCloseRef = useRef(onTerminalClose);
  onTerminalCloseRef.current = onTerminalClose;

  useImperativeHandle(
    ref,
    () => ({
      sendClipboard: (text: string) => {
        if (!canInteractRef.current) return;
        rfbRef.current?.clipboardPasteFrom(text);
      },
      blur: () => {
        rfbRef.current?.blur();
      },
      focus: () => {
        rfbRef.current?.focus();
      },
    }),
    [],
  );

  // Sync interactive & viewport flags reactively onto the live RFB instance without reconnecting.
  useEffect(() => {
    const rfb = rfbRef.current;
    if (!rfb) return;
    rfb.viewOnly = !canInteract;
    rfb.scaleViewport = displayMode === "fit";
    rfb.clipViewport = displayMode === "actual";
    rfb.resizeSession = canInteract && allowDynamicResize && dynamicResize;
  }, [canInteract, displayMode, allowDynamicResize, dynamicResize]);

  // Notify noVNC when the stage container resizes (e.g. collapsing/expanding toolbar) without a window resize.
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl || typeof ResizeObserver === "undefined") return;

    let timer: number | null = null;
    let lastW = Math.round(stageEl.clientWidth);
    let lastH = Math.round(stageEl.clientHeight);

    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      if (w === 0 || h === 0 || (w === lastW && h === lastH)) return;
      lastW = w;
      lastH = h;
      if (!connectedRef.current) return;
      if (timer != null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        if (connectedRef.current) {
          window.dispatchEvent(new Event("resize"));
        }
      }, 120);
    });

    ro.observe(stageEl);
    return () => {
      if (timer != null) window.clearTimeout(timer);
      ro.disconnect();
    };
  }, []);

  // Connect & maintain the RFB WebSocket stream with strict unmount / StrictMode cleanup.
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!enabled || !stageEl) return;

    let disposed = false;
    let terminal = false;
    let reconnectTimer: number | null = null;
    let attempt = 0;
    let activeCleanup: (() => void) | null = null;

    connectedRef.current = false;
    onPhaseChangeRef.current("connecting");

    const teardownActive = () => {
      if (activeCleanup) {
        const fn = activeCleanup;
        activeCleanup = null;
        fn();
      }
      connectedRef.current = false;
      rfbRef.current = null;
      while (stageEl.firstChild) {
        stageEl.removeChild(stageEl.firstChild);
      }
    };

    const failTerminal = (code: 4001 | 4003 | 4004 | 4008) => {
      if (disposed || terminal) return;
      terminal = true;
      if (reconnectTimer != null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      teardownActive();
      onPhaseChangeRef.current("closed");
      onTerminalCloseRef.current(code);
    };

    const scheduleReconnect = () => {
      if (disposed || terminal || reconnectTimer != null) return;
      connectedRef.current = false;
      onPhaseChangeRef.current("reconnecting");
      const delay = Math.min(10_000, 1000 * 2 ** Math.min(attempt, 4));
      attempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (!disposed && !terminal) connect();
      }, delay);
    };

    const connect = () => {
      if (disposed || terminal) return;
      teardownActive();

      const ws = new WebSocket(api.browsers.rfbWsUrl(browserId));
      let wsCloseCode: number | null = null;

      const onWsClose = (ev: CloseEvent) => {
        wsCloseCode = ev.code;
        if (!disposed && isTerminalCloseCode(ev.code)) {
          failTerminal(ev.code);
        }
      };
      ws.addEventListener("close", onWsClose);

      const rfb = new RFB(stageEl, ws, { shared: true });
      rfbRef.current = rfb;
      rfb.background = "var(--color-kumo-recessed)";
      rfb.focusOnClick = true;
      rfb.viewOnly = !canInteractRef.current;
      rfb.scaleViewport = displayModeRef.current === "fit";
      rfb.clipViewport = displayModeRef.current === "actual";
      rfb.resizeSession =
        canInteractRef.current && allowDynamicResizeRef.current && dynamicResizeRef.current;

      const onConnect = () => {
        if (disposed || rfbRef.current !== rfb) return;
        attempt = 0;
        connectedRef.current = true;
        onPhaseChangeRef.current("connected");
      };

      const onClipboardEvent = (ev: CustomEvent<{ text: string }>) => {
        if (disposed || rfbRef.current !== rfb) return;
        onClipboardRef.current(ev.detail?.text ?? "");
      };

      const onDisconnect = () => {
        if (disposed || rfbRef.current !== rfb) return;
        connectedRef.current = false;
        if (wsCloseCode != null && isTerminalCloseCode(wsCloseCode)) {
          failTerminal(wsCloseCode);
          return;
        }
        if (!terminal) {
          scheduleReconnect();
        }
      };

      const onSecurityFailure = () => {
        if (disposed || rfbRef.current !== rfb) return;
        failTerminal(4008);
      };

      rfb.addEventListener("connect", onConnect);
      rfb.addEventListener("clipboard", onClipboardEvent);
      rfb.addEventListener("disconnect", onDisconnect);
      rfb.addEventListener("securityfailure", onSecurityFailure);

      activeCleanup = () => {
        ws.removeEventListener("close", onWsClose);
        rfb.removeEventListener("connect", onConnect);
        rfb.removeEventListener("clipboard", onClipboardEvent);
        rfb.removeEventListener("disconnect", onDisconnect);
        rfb.removeEventListener("securityfailure", onSecurityFailure);
        try {
          rfb.disconnect();
        } catch {
          // ignore disconnect errors during teardown
        }
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        } catch {
          // ignore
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
      teardownActive();
    };
  }, [browserId, enabled, reconnectNonce]);

  return (
    <div
      ref={stageRef}
      data-testid="rfb-stage"
      className="h-full w-full overflow-auto"
    />
  );
});
