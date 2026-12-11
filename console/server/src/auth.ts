// Session cookie authentication, client IP capture, and RBAC guards.
import type { MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { isIP } from "node:net";
import { now, one, run, type DB } from "./db";
import type { AppEnv, Ctx, SessionInfo, UserRow } from "./env";
import { sha256Hex } from "./lib/crypto";
import { forbidden, mfaRequired, unauthorized } from "./lib/errors";
import { publicOrigin } from "./lib/http";
import { newToken } from "./lib/ids";

export const SESSION_COOKIE = "browsed_session";
const DAY_MS = 86_400_000;
export const SESSION_TTL_MS = 30 * DAY_MS;

export const isSecure = (c: Ctx) => publicOrigin(c).toLowerCase().startsWith("https:");

/**
 * Resolves the client IP from reverse-proxy forwarding headers.
 * - When `trustProxy` is true: picks the leftmost valid IP from `X-Forwarded-For`
 *   (validated with `node:net` `isIP()`), falling back to trimmed `X-NetBird-Peer-IP`.
 * - When `trustProxy` is false: ignores `X-Forwarded-For` and returns trimmed
 *   `X-NetBird-Peer-IP` only if present.
 */
export function resolveClientIp(
  headers: { xForwardedFor?: string | null; xNetBirdPeerIp?: string | null },
  trustProxy: boolean,
): string | null {
  if (trustProxy && headers.xForwardedFor) {
    for (const part of headers.xForwardedFor.split(",")) {
      const candidate = part.trim();
      if (candidate && isIP(candidate) !== 0) {
        return candidate.slice(0, 64);
      }
    }
  }
  const rawPeer = headers.xNetBirdPeerIp?.trim();
  return rawPeer ? rawPeer.slice(0, 64) : null;
}

export function peerIpOf(c: Ctx): string | null {
  return resolveClientIp(
    {
      xForwardedFor: c.req.header("x-forwarded-for"),
      xNetBirdPeerIp: c.req.header("x-netbird-peer-ip"),
    },
    Boolean(c.env.TRUST_PROXY),
  );
}

/** Short human description of client from User-Agent, e.g. "Chrome on macOS". */
export function clientName(c: Ctx): string {
  const ua = c.req.header("user-agent") ?? "";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const os = /Windows/.test(ua)
    ? "Windows"
    : /Mac OS X/.test(ua)
      ? "macOS"
      : /Android/.test(ua)
        ? "Android"
        : /iPhone|iPad/.test(ua)
          ? "iOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  return os ? `${browser} on ${os}` : browser;
}

export async function createSession(
  c: Ctx,
  userId: string,
  name: string | null,
  mfaPending: boolean,
): Promise<{ token: string; sessionId: string }> {
  const token = newToken();
  const sessionId = await sha256Hex(token);
  const t = now();
  await run(
    c.env.DB,
    `INSERT INTO sessions (id, user_id, name, peer_ip, mfa_pending, mfa_failures, created_at, expires_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    sessionId,
    userId,
    name,
    peerIpOf(c),
    mfaPending,
    t,
    t + SESSION_TTL_MS,
    t,
  );
  // Best-effort pruning of expired sessions so the sessions table stays bounded.
  void run(c.env.DB, "DELETE FROM sessions WHERE expires_at <= ?", t).catch(() => {});
  return { token, sessionId };
}

export function setSessionCookie(c: Ctx, token: string) {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: isSecure(c),
    sameSite: "Lax",
    path: "/",
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

export const clearSessionCookie = (c: Ctx) =>
  deleteCookie(c, SESSION_COOKIE, {
    path: "/",
    httpOnly: true,
    secure: isSecure(c),
    sameSite: "Lax",
  });

/** Shared session token lookup used by HTTP middleware and WebSocket Upgrade auth. */
export async function resolveAuthSession(
  db: DB,
  token: string | undefined,
  peerIp?: string | null,
): Promise<{ user: UserRow; session: SessionInfo } | null> {
  if (!token) return null;
  const row = await one<
    UserRow & {
      s_id: string;
      s_name: string | null;
      s_peer_ip: string | null;
      s_mfa: number;
      s_exp: number;
      s_used: number;
    }
  >(
    db,
    `SELECT u.*, s.id AS s_id, s.name AS s_name, s.peer_ip AS s_peer_ip,
            s.mfa_pending AS s_mfa, s.expires_at AS s_exp, s.last_used_at AS s_used
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ?`,
    await sha256Hex(token),
  );
  if (!row || row.s_exp <= now() || row.status !== "active") return null;

  const { s_id, s_name, s_peer_ip, s_mfa, s_exp, s_used, ...user } = row;
  const effectivePeerIp = peerIp || s_peer_ip;
  const session: SessionInfo = {
    id: s_id,
    name: s_name,
    peer_ip: effectivePeerIp,
    mfa_pending: s_mfa,
    expires_at: s_exp,
    last_used_at: s_used,
  };

  // Throttled touch (at most once per 5 minutes, or when peer_ip updates).
  const current = now();
  if (current - s_used > 300_000 || (peerIp && peerIp !== s_peer_ip)) {
    void run(
      db,
      "UPDATE sessions SET last_used_at = ?, peer_ip = COALESCE(?, peer_ip) WHERE id = ?",
      current,
      peerIp ?? null,
      s_id,
    ).catch((e) => console.error("session touch:", e));
  }

  return { user, session };
}

/** Populates user + session on context when a valid cookie is present; never rejects by itself. */
export const authenticate: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) {
    const resolved = await resolveAuthSession(c.env.DB, token, peerIpOf(c));
    if (resolved) {
      c.set("user", resolved.user);
      c.set("session", resolved.session);
    }
  }
  await next();
};

export function requireUser(c: Ctx): UserRow {
  const u = c.get("user");
  if (!u) throw unauthorized();
  if (c.get("session")?.mfa_pending) throw mfaRequired();
  return u;
}

export function requireAdmin(c: Ctx): UserRow {
  const u = requireUser(c);
  if (u.role !== "admin") throw forbidden("admin only");
  return u;
}
