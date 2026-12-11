import { Hono } from "hono";
import { clearSessionCookie, clientName, createSession, requireUser, setSessionCookie } from "../auth";
import { all, now, one, run } from "../db";
import type { AppEnv, UserRow } from "../env";
import { decrypt, encrypt, hashPassword, verifyPassword } from "../lib/crypto";
import { ApiError, badRequest, conflict, forbidden, notFound, unauthorized } from "../lib/errors";
import { body, password, str } from "../lib/http";
import { newTotpSecret, otpauthUrl, verifyTotp } from "../lib/totp";
import { getSettings } from "../services/settings";
import { toUser } from "../services/users";

const MAX_MFA_FAILURES = 5;
const invalidCode = () => new ApiError(400, "invalid_code", "wrong verification code");

const r = new Hono<AppEnv>();

r.post("/login", async (c) => {
  const settings = await getSettings(c.env.DB, c.env.DEFAULT_BROWSER_IMAGE);
  if (!settings.site.password_login_enabled) {
    throw forbidden("password login is disabled");
  }
  const b = await body(c);
  const login = str(b.username, "username", 254);
  if (typeof b.password !== "string" || !b.password || b.password.length > 256) {
    throw badRequest("password is required");
  }
  // Do NOT trim password so passwords containing leading/trailing spaces match their stored hash.
  const pw = b.password;
  const u = await one<UserRow>(
    c.env.DB,
    `SELECT * FROM users
     WHERE username = ? COLLATE NOCASE OR (email = ? COLLATE NOCASE AND password_hash IS NOT NULL)
     LIMIT 1`,
    login,
    login,
  );
  if (!u || !(await verifyPassword(pw, u.password_hash))) {
    throw new ApiError(401, "invalid_credentials", "wrong username or password");
  }
  if (u.status !== "active") {
    throw new ApiError(403, "account_disabled", "account disabled");
  }

  const pending = !!u.totp_enabled;
  const { token } = await createSession(c, u.id, clientName(c), pending);
  setSessionCookie(c, token);
  const t = now();
  if (!pending) {
    await run(c.env.DB, "UPDATE users SET last_login_at = ? WHERE id = ?", t, u.id);
    u.last_login_at = t;
  }
  return c.json({ user: toUser(u), mfa_required: pending });
});

// Completes a session waiting on TOTP verification (allowed while mfa_pending === true).
r.post("/mfa", async (c) => {
  const u = c.get("user");
  const sess = c.get("session");
  if (!u || !sess) throw unauthorized();
  if (!sess.mfa_pending) return c.json({ user: toUser(u) });

  const code = str((await body(c)).code, "code", 16);
  if (!u.totp_secret || !(await verifyTotp(await decrypt(c.env.APP_SECRET, u.totp_secret), code))) {
    const fails = await one<{ mfa_failures: number }>(
      c.env.DB,
      "UPDATE sessions SET mfa_failures = mfa_failures + 1 WHERE id = ? RETURNING mfa_failures",
      sess.id,
    );
    if ((fails?.mfa_failures ?? 0) >= MAX_MFA_FAILURES) {
      await run(c.env.DB, "DELETE FROM sessions WHERE id = ?", sess.id);
      c.env.HUB.revokeAuthSession(sess.id);
      clearSessionCookie(c);
      throw unauthorized("too many invalid codes, please sign in again");
    }
    throw invalidCode();
  }
  const t = now();
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE sessions SET mfa_pending = 0, mfa_failures = 0 WHERE id = ?").bind(sess.id),
    c.env.DB.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").bind(t, u.id),
  ]);
  u.last_login_at = t;
  return c.json({ user: toUser(u) });
});

r.post("/logout", async (c) => {
  const sess = c.get("session");
  if (sess) {
    await run(c.env.DB, "DELETE FROM sessions WHERE id = ?", sess.id);
    c.env.HUB.revokeAuthSession(sess.id);
  }
  clearSessionCookie(c);
  return c.body(null, 204);
});

r.get("/me", async (c) => {
  const u = c.get("user");
  const sess = c.get("session");
  if (!u || !sess) throw unauthorized();
  return c.json({ user: toUser(u), mfa_pending: !!sess.mfa_pending });
});

// ---- TOTP management

r.post("/totp/setup", async (c) => {
  const u = requireUser(c);
  if (u.totp_enabled) throw conflict("conflict", "two-factor authentication is already enabled");
  const secret = newTotpSecret();
  await run(c.env.DB, "UPDATE users SET totp_secret = ? WHERE id = ?", await encrypt(c.env.APP_SECRET, secret), u.id);
  const s = await getSettings(c.env.DB, c.env.DEFAULT_BROWSER_IMAGE);
  return c.json({ secret, otpauth_url: otpauthUrl(secret, u.username, s.site.name) });
});

r.post("/totp/enable", async (c) => {
  const u = requireUser(c);
  const code = str((await body(c)).code, "code", 16);
  if (u.totp_enabled) throw conflict("conflict", "two-factor authentication is already enabled");
  if (!u.totp_secret) throw conflict("conflict", "call /api/auth/totp/setup first");
  if (!(await verifyTotp(await decrypt(c.env.APP_SECRET, u.totp_secret), code))) throw invalidCode();
  await run(c.env.DB, "UPDATE users SET totp_enabled = 1 WHERE id = ?", u.id);
  return c.body(null, 204);
});

r.post("/totp/disable", async (c) => {
  const u = requireUser(c);
  const code = str((await body(c)).code, "code", 16);
  if (!u.totp_enabled || !u.totp_secret) throw conflict("conflict", "two-factor authentication is not enabled");
  if (!(await verifyTotp(await decrypt(c.env.APP_SECRET, u.totp_secret), code))) throw invalidCode();
  await run(c.env.DB, "UPDATE users SET totp_enabled = 0, totp_secret = NULL WHERE id = ?", u.id);
  return c.body(null, 204);
});

// ---- Password change

r.post("/password", async (c) => {
  const u = requireUser(c);
  const b = await body(c);
  if (u.password_hash) {
    const currentPw = typeof b.current_password === "string" ? b.current_password : "";
    if (!(await verifyPassword(currentPw, u.password_hash))) {
      throw new ApiError(401, "invalid_credentials", "current password is wrong");
    }
  } else if (u.role !== "admin") {
    throw forbidden("only admins can add a local password");
  }
  const hash = await hashPassword(password(b.new_password, "new_password"));
  const currentId = c.get("session")!.id;
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(hash, u.id),
    c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?").bind(u.id, currentId),
  ]);
  c.env.HUB.revokeUserSessionsExcept(u.id, currentId);
  return c.body(null, 204);
});

// ---- Active sessions

r.get("/sessions", async (c) => {
  const u = requireUser(c);
  const current = c.get("session")!.id;
  const rows = await all<{
    id: string;
    name: string | null;
    peer_ip: string | null;
    created_at: number;
    last_used_at: number;
    expires_at: number;
  }>(
    c.env.DB,
    `SELECT id, name, peer_ip, created_at, last_used_at, expires_at
     FROM sessions
     WHERE user_id = ? AND expires_at > ? AND mfa_pending = 0
     ORDER BY last_used_at DESC`,
    u.id,
    now(),
  );
  return c.json({
    sessions: rows.map((s) => ({
      id: s.id,
      name: s.name,
      peer_ip: s.peer_ip,
      created_at: s.created_at,
      last_used_at: s.last_used_at,
      expires_at: s.expires_at,
      current: s.id === current,
    })),
  });
});

r.delete("/sessions/:id", async (c) => {
  const u = requireUser(c);
  const id = c.req.param("id");
  const n = await run(c.env.DB, "DELETE FROM sessions WHERE id = ? AND user_id = ?", id, u.id);
  if (!n) throw notFound("session");
  c.env.HUB.revokeAuthSession(id);
  if (id === c.get("session")!.id) clearSessionCookie(c);
  return c.body(null, 204);
});

export default r;
