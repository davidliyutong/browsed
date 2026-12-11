import { Hono } from "hono";
import { requireAdmin } from "../auth";
import { all, now, one, stmt } from "../db";
import type { AppEnv, Ctx, UserRow } from "../env";
import { encrypt, hashPassword } from "../lib/crypto";
import { badRequest, conflict, notFound } from "../lib/errors";
import {
  body,
  bool,
  imageRefOf,
  int,
  isUniqueConstraintError,
  likeArg,
  oneOf,
  optStr,
  password,
  str,
  usernameOf,
} from "../lib/http";
import { newId } from "../lib/ids";
import { clearOidcCache, discover } from "../lib/oidc";
import { getSettings, parseBrowserConfig, publicAdminSettings, putSetting } from "../services/settings";
import { toUser } from "../services/users";
import type { BrowserRole } from "../types";

const r = new Hono<AppEnv>();

r.use("*", async (c, next) => {
  requireAdmin(c);
  await next();
});

async function otherActiveAdmins(c: Ctx, id: string): Promise<number> {
  return (
    await one<{ n: number }>(
      c.env.DB,
      "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active' AND id != ?",
      id,
    )
  )!.n;
}

// ---- Overview

r.get("/overview", async (c) => {
  const db = c.env.DB;
  const counts = (await one<{
    users_total: number;
    browsers_total: number;
    browsers_running: number;
    active_sessions: number;
  }>(
    db,
    `SELECT
       (SELECT COUNT(*) FROM users) AS users_total,
       (SELECT COUNT(*) FROM browsers WHERE status != 'deleting') AS browsers_total,
       (SELECT COUNT(*) FROM browsers WHERE status = 'running') AS browsers_running,
       (SELECT COUNT(*) FROM sessions WHERE expires_at > ? AND mfa_pending = 0) AS active_sessions`,
    now(),
  ))!;
  return c.json({
    users_total: counts.users_total,
    browsers_total: counts.browsers_total,
    browsers_running: counts.browsers_running,
    active_sessions: counts.active_sessions,
    runtime_type: c.env.RUNTIME.type,
  });
});

// ---- Users (cursor pagination)

type UserCursor = { created_at: number; id: string };

function encodeCursor(c: UserCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

function decodeCursor(raw: string | undefined): UserCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<UserCursor>;
    if (typeof parsed.created_at === "number" && typeof parsed.id === "string") {
      return { created_at: parsed.created_at, id: parsed.id };
    }
  } catch {
    // fall through
  }
  throw badRequest("invalid cursor");
}

r.get("/users", async (c) => {
  const q = (c.req.query("q") ?? "").trim();
  const limit = int(c.req.query("limit") ?? 50, "limit", 1, 200);
  const cursor = decodeCursor(c.req.query("cursor") || undefined);

  const clauses: string[] = [];
  const args: unknown[] = [];

  if (q) {
    clauses.push("(username LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\')");
    const like = likeArg(q);
    args.push(like, like, like);
  }
  if (cursor) {
    clauses.push("(created_at < ? OR (created_at = ? AND id < ?))");
    args.push(cursor.created_at, cursor.created_at, cursor.id);
  }

  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = await all<UserRow>(
    c.env.DB,
    `SELECT * FROM users ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
    ...args,
    limit + 1,
  );

  let nextCursor: string | null = null;
  if (rows.length > limit) {
    rows.pop();
    const last = rows[rows.length - 1]!;
    nextCursor = encodeCursor({ created_at: last.created_at, id: last.id });
  }
  return c.json({ users: rows.map(toUser), next_cursor: nextCursor });
});

r.post("/users", async (c) => {
  const b = await body(c);
  const username = usernameOf(b.username);
  const pw = b.password === undefined || b.password === null || b.password === "" ? null : password(b.password);
  const email = optStr(b.email, "email", 254) ?? null;
  const displayName = optStr(b.display_name, "display_name", 128) ?? null;
  const role = b.role === undefined ? "user" : oneOf(b.role, "role", ["admin", "user"] as const);

  if (await one(c.env.DB, "SELECT 1 AS x FROM users WHERE username = ? COLLATE NOCASE", username)) {
    throw conflict("name_taken", "username already exists");
  }

  const id = newId();
  const t = now();
  try {
    await c.env.DB.prepare(
      `INSERT INTO users (id, username, email, display_name, password_hash, role, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
    )
      .bind(id, username, email, displayName, pw ? await hashPassword(pw) : null, role, t)
      .run();
  } catch (e) {
    if (isUniqueConstraintError(e)) throw conflict("name_taken", "username already exists");
    throw e;
  }

  const row = (await one<UserRow>(c.env.DB, "SELECT * FROM users WHERE id = ?", id))!;
  return c.json({ user: toUser(row) }, 201);
});

r.patch("/users/:id", async (c) => {
  const id = c.req.param("id");
  const u = await one<UserRow>(c.env.DB, "SELECT * FROM users WHERE id = ?", id);
  if (!u) throw notFound("user");

  const b = await body(c);
  const role = b.role === undefined ? u.role : oneOf(b.role, "role", ["admin", "user"] as const);
  const status = b.status === undefined ? u.status : oneOf(b.status, "status", ["active", "disabled"] as const);
  const displayName =
    b.display_name === undefined
      ? u.display_name
      : b.display_name === null || b.display_name === ""
        ? null
        : str(b.display_name, "display_name", 128);
  const email =
    b.email === undefined
      ? u.email
      : b.email === null || b.email === ""
        ? null
        : str(b.email, "email", 254);
  const passwordChanged = b.password !== undefined && b.password !== null && b.password !== "";
  const newHash = passwordChanged ? await hashPassword(password(b.password)) : u.password_hash;

  const losesAdmin = u.role === "admin" && u.status === "active" && (role !== "admin" || status !== "active");
  if (losesAdmin && (await otherActiveAdmins(c, id)) === 0) {
    throw conflict("conflict", "cannot remove the last active admin");
  }

  const stmts = [
    stmt(
      c.env.DB,
      "UPDATE users SET role = ?, status = ?, display_name = ?, email = ?, password_hash = ? WHERE id = ?",
      role,
      status,
      displayName,
      email,
      newHash,
      id,
    ),
  ];

  const isSelf = id === c.get("user")!.id;
  const currentSessionId = c.get("session")!.id;
  if (status === "disabled") {
    stmts.push(stmt(c.env.DB, "DELETE FROM sessions WHERE user_id = ?", id));
  } else if (passwordChanged && !isSelf) {
    stmts.push(stmt(c.env.DB, "DELETE FROM sessions WHERE user_id = ?", id));
  } else if (passwordChanged && isSelf) {
    stmts.push(stmt(c.env.DB, "DELETE FROM sessions WHERE user_id = ? AND id != ?", id, currentSessionId));
  }

  await c.env.DB.batch(stmts);

  // Immediately enforce live WebSocket permissions on status/role/password changes.
  if (status === "disabled") {
    c.env.HUB.revokeUser(id);
  } else {
    if (passwordChanged) {
      c.env.HUB.revokeUserSessionsExcept(id, isSelf ? currentSessionId : "");
    }
    if (u.role === "admin" && role === "user") {
      // Demoted from global admin: re-check per-browser grants for active connections.
      const grants = await all<{ browser_id: string; role: BrowserRole }>(
        c.env.DB,
        "SELECT browser_id, role FROM browser_members WHERE user_id = ?",
        id,
      );
      const grantMap = new Map(grants.map((g) => [g.browser_id, g.role]));
      c.env.HUB.reconcileUserGrants(id, grantMap);
    }
  }

  const row = (await one<UserRow>(c.env.DB, "SELECT * FROM users WHERE id = ?", id))!;
  return c.json({ user: toUser(row) });
});

r.delete("/users/:id", async (c) => {
  const db = c.env.DB;
  const id = c.req.param("id");
  if (id === c.get("user")!.id) throw badRequest("you cannot delete yourself");
  const u = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", id);
  if (!u) throw notFound("user");
  if (u.role === "admin" && u.status === "active" && (await otherActiveAdmins(c, id)) === 0) {
    throw conflict("conflict", "cannot remove the last active admin");
  }

  c.env.HUB.revokeUser(id);
  await db.batch([
    stmt(db, "DELETE FROM browser_members WHERE user_id = ?", id),
    stmt(db, "DELETE FROM sessions WHERE user_id = ?", id),
    stmt(db, "DELETE FROM users WHERE id = ?", id),
  ]);
  return c.body(null, 204);
});

r.get("/users/:id/browsers", async (c) => {
  const id = c.req.param("id");
  const u = await one<UserRow>(c.env.DB, "SELECT id FROM users WHERE id = ?", id);
  if (!u) throw notFound("user");
  const grants = await all<{ browser_id: string; browser_name: string; role: BrowserRole }>(
    c.env.DB,
    `SELECT bm.browser_id, b.name AS browser_name, bm.role
     FROM browser_members bm
     JOIN browsers b ON b.id = bm.browser_id AND b.status != 'deleting'
     WHERE bm.user_id = ?
     ORDER BY b.name COLLATE NOCASE`,
    id,
  );
  return c.json({ grants });
});

// ---- Settings

r.get("/settings", async (c) => {
  const s = await getSettings(c.env.DB, c.env.DEFAULT_BROWSER_IMAGE);
  return c.json(publicAdminSettings(s));
});

r.patch("/settings", async (c) => {
  const db = c.env.DB;
  const b = await body<Record<string, unknown>>(c);
  const s = await getSettings(db, c.env.DEFAULT_BROWSER_IMAGE);

  if (b.site_name !== undefined || b.password_login_enabled !== undefined) {
    const site = { ...s.site };
    if (b.site_name !== undefined) site.name = str(b.site_name, "site_name", 64);
    if (b.password_login_enabled !== undefined) {
      site.password_login_enabled = bool(b.password_login_enabled, "password_login_enabled");
    }
    await putSetting(db, "site", site);
  }

  if (b.oidc !== undefined) {
    if (!b.oidc || typeof b.oidc !== "object" || Array.isArray(b.oidc)) {
      throw badRequest("oidc must be an object");
    }
    const x = b.oidc as Record<string, unknown>;
    const o = { ...s.oidc };
    const optSettingStr = (v: unknown, field: string, max: number) => {
      if (v === null || v === "") return "";
      if (typeof v !== "string") throw badRequest(`${field} must be a string`);
      const trimmed = v.trim();
      if (trimmed.length > max) throw badRequest(`${field} is too long (max ${max})`);
      return trimmed;
    };
    if (x.enabled !== undefined) o.enabled = bool(x.enabled, "oidc.enabled");
    if (x.issuer !== undefined) o.issuer = optSettingStr(x.issuer, "oidc.issuer", 512);
    if (x.client_id !== undefined) o.client_id = optSettingStr(x.client_id, "oidc.client_id", 256);
    if (x.client_secret !== undefined) {
      if (x.client_secret === null) {
        o.client_secret = "";
      } else if (typeof x.client_secret === "string") {
        if (x.client_secret.length > 1024) throw badRequest("oidc.client_secret is too long (max 1024)");
        if (x.client_secret) o.client_secret = await encrypt(c.env.APP_SECRET, x.client_secret);
      } else {
        throw badRequest("oidc.client_secret must be a string or null");
      }
    }
    if (x.scopes !== undefined) o.scopes = optSettingStr(x.scopes, "oidc.scopes", 256) || "openid profile email";
    if (x.button_label !== undefined) {
      o.button_label = optSettingStr(x.button_label, "oidc.button_label", 64) || "Sign in with OIDC";
    }
    if (x.admin_group !== undefined) o.admin_group = optSettingStr(x.admin_group, "oidc.admin_group", 256);
    if (x.auto_register !== undefined) o.auto_register = bool(x.auto_register, "oidc.auto_register");

    if (o.issuer) {
      assertHttpUrl(o.issuer, "oidc.issuer");
    }
    if (!o.scopes.split(/\s+/).includes("openid")) throw badRequest("oidc.scopes must include openid");
    if (o.enabled && (!o.issuer || !o.client_id)) {
      throw badRequest("oidc.issuer and oidc.client_id are required to enable OIDC");
    }
    await putSetting(db, "oidc", o);
    clearOidcCache();
  }

  if (b.defaults !== undefined) {
    if (!b.defaults || typeof b.defaults !== "object" || Array.isArray(b.defaults)) {
      throw badRequest("defaults must be an object");
    }
    const d = b.defaults as Record<string, unknown>;
    const nextCfg = parseBrowserConfig(d, s.defaults);
    const image = d.image !== undefined ? imageRefOf(d.image, "defaults.image") : s.defaults.image;
    await putSetting(db, "defaults", { ...nextCfg, image });
  }

  return c.json(publicAdminSettings(await getSettings(db, c.env.DEFAULT_BROWSER_IMAGE)));
});

function assertHttpUrl(raw: string, field: string): void {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw badRequest(`${field} must be a valid http(s) URL`);
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) {
    throw badRequest(`${field} must be a valid http(s) URL`);
  }
}

r.post("/settings/oidc/test", async (c) => {
  const issuer = str((await body(c)).issuer, "issuer", 512);
  assertHttpUrl(issuer, "issuer");
  const d = await discover(issuer, true);
  return c.json({
    ok: true,
    authorization_endpoint: d.authorization_endpoint,
    token_endpoint: d.token_endpoint,
    jwks_uri: d.jwks_uri,
  });
});

export default r;
