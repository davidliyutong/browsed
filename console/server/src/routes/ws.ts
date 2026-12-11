// HTTP Upgrade handler for real-time WebSockets:
//   - GET /api/browsers/:id/ws/control (JSON presence + exclusive control handoff)
//   - GET /api/browsers/:id/ws/rfb     (binary RFB stream proxy)
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { resolveAuthSession, resolveClientIp, SESSION_COOKIE } from "../auth";
import { defaultCollabPolicies } from "../collab/policy";
import { ensureMigrated } from "../db/migrations";
import type { Bindings } from "../env";
import { ApiError } from "../lib/errors";
import { parseCookies } from "../lib/http";
import { decryptVncSecrets, loadBrowserAccess, parseRowConfig } from "../services/browsers";
import { toUserRef } from "../services/users";
import { defaultStreamAdapters } from "../stream";
import { MAX_C2S_BUFFER_BYTES } from "../stream/rfb-parser";

const CONTROL_PATH_RE = /^\/api\/browsers\/([^/]+)\/ws\/control$/;
const RFB_PATH_RE = /^\/api\/browsers\/([^/]+)\/ws\/rfb$/;
const MAX_CONTROL_PAYLOAD_BYTES = 64 * 1024;

const STATUS_TEXT: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  500: "Internal Server Error",
};

function rejectUpgrade(socket: Duplex, status: number, code: string, message: string): void {
  if (socket.destroyed || !socket.writable) return;
  const body = JSON.stringify({ error: { code, message } });
  const reason = STATUS_TEXT[status] ?? "Error";
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      `Connection: close\r\n\r\n` +
      body,
  );
}

function rawToUtf8(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

export function createUpgradeHandler(env: Bindings) {
  const controlWss = new WebSocketServer({ noServer: true, maxPayload: MAX_CONTROL_PAYLOAD_BYTES });
  const rfbWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_C2S_BUFFER_BYTES,
    handleProtocols(protocols) {
      if (protocols.has("binary")) return "binary";
      const first = protocols.values().next().value;
      return first ?? false;
    },
  });
  const streamRegistry = env.STREAMS ?? defaultStreamAdapters;
  const collabRegistry = env.COLLAB_POLICIES ?? defaultCollabPolicies;

  return async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    try {
      await ensureMigrated(env.DB);
      const url = new URL(req.url ?? "/", "http://localhost");
      const controlMatch = CONTROL_PATH_RE.exec(url.pathname);
      const rfbMatch = RFB_PATH_RE.exec(url.pathname);

      if (!controlMatch && !rfbMatch) {
        return rejectUpgrade(socket, 404, "not_found", "websocket route not found");
      }

      let browserId: string;
      try {
        browserId = decodeURIComponent((controlMatch ?? rfbMatch)![1]!);
      } catch {
        return rejectUpgrade(socket, 400, "bad_request", "invalid browser id encoding");
      }
      const cookies = parseCookies(req.headers.cookie);
      const xffHeader = req.headers["x-forwarded-for"];
      const peerIpHeader = req.headers["x-netbird-peer-ip"];
      const peerIp = resolveClientIp(
        {
          xForwardedFor: Array.isArray(xffHeader) ? xffHeader.join(", ") : xffHeader,
          xNetBirdPeerIp: Array.isArray(peerIpHeader) ? peerIpHeader[0] : peerIpHeader,
        },
        Boolean(env.TRUST_PROXY),
      );

      const resolved = await resolveAuthSession(env.DB, cookies[SESSION_COOKIE], peerIp);
      if (!resolved) {
        return rejectUpgrade(socket, 401, "unauthorized", "login required");
      }
      if (resolved.session.mfa_pending) {
        return rejectUpgrade(socket, 401, "mfa_required", "two-factor verification required");
      }

      let access;
      try {
        access = await loadBrowserAccess(env.DB, resolved.user, browserId, "viewer");
      } catch (e) {
        if (e instanceof ApiError) {
          return rejectUpgrade(socket, e.status, e.code, e.message);
        }
        throw e;
      }

      const { row, role } = access;
      if (row.status !== "running") {
        return rejectUpgrade(socket, 409, "browser_not_running", "browser is not running");
      }

      const config = parseRowConfig(row);
      const userRef = toUserRef(resolved.user);
      const isAdmin = resolved.user.role === "admin";

      if (controlMatch) {
        controlWss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
          const conn = env.HUB.joinControl({
            browserId: row.id,
            authSessionId: resolved.session.id,
            user: userRef,
            role,
            isAdmin,
            collabMode: row.collab_mode,
            allowDynamicResize: config.allow_dynamic_resize,
            ws,
          });
          ws.on("message", (data: RawData) => {
            env.HUB.handleControlMessage(row.id, conn.sessionId, rawToUtf8(data));
          });
          ws.once("close", () => env.HUB.leaveControl(row.id, conn.sessionId));
          ws.once("error", () => env.HUB.leaveControl(row.id, conn.sessionId));
        });
        return;
      }

      // Stream WebSocket (dispatched cleanly by browser's stream_protocol registry)
      if (!row.transport_uri) {
        return rejectUpgrade(socket, 409, "browser_not_running", "browser transport unavailable");
      }
      const streamAdapter = streamRegistry.get(row.stream_protocol);
      if (!streamAdapter) {
        return rejectUpgrade(socket, 400, "bad_request", `unsupported stream protocol: ${row.stream_protocol}`);
      }
      const secrets = await decryptVncSecrets(env.APP_SECRET, row.vnc_secrets_enc);
      const controlSessionId = url.searchParams.get("session_id") || null;

      rfbWss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        const attached = env.HUB.attachRfb({
          browserId: row.id,
          authSessionId: resolved.session.id,
          user: userRef,
          role,
          isAdmin,
          collabMode: row.collab_mode,
          allowDynamicResize: config.allow_dynamic_resize,
          controlSessionId,
          ws,
        });

        ws.once("close", () => attached.detach());
        ws.once("error", () => attached.detach());

        void streamAdapter
          .attach({
            ws,
            transport: env.TRANSPORTS,
            transportUri: row.transport_uri!,
            secrets,
            getSession: attached.getLiveSession,
            getPolicy: () => collabRegistry.get(attached.getCollabMode()),
          })
          .catch((err) => {
            console.error(`stream attach (${row.id}, ${row.stream_protocol}):`, (err as Error).message);
          });
      });
    } catch (e) {
      console.error("ws upgrade error:", e);
      rejectUpgrade(socket, 500, "internal", "internal server error");
    }
  };
}
