import { Hono } from "hono";
import { createSession, setSessionCookie } from "../auth";
import { now, one, run } from "../db";
import type { AppEnv, UserRow } from "../env";
import { hashPassword, safeEqual } from "../lib/crypto";
import { ApiError, conflict, notConfigured } from "../lib/errors";
import { body, isUniqueConstraintError, optStr, password, str, usernameOf } from "../lib/http";
import { newId } from "../lib/ids";
import { toUser } from "../services/users";
import { hasAdmin } from "./meta";

const r = new Hono<AppEnv>();

// One-off bootstrap: only succeeds while no active admin exists.
r.post("/", async (c) => {
  if (await hasAdmin(c.env.DB)) throw conflict("setup_done", "setup already completed");
  const expected = c.env.BOOTSTRAP_SECRET;
  if (!expected) throw notConfigured("BOOTSTRAP_SECRET is not set on the server");

  const b = await body(c);
  if (!safeEqual(str(b.secret, "secret", 512), expected)) {
    throw new ApiError(403, "invalid_secret", "wrong bootstrap secret");
  }
  const username = usernameOf(b.username);
  const pw = password(b.password);
  const email = optStr(b.email, "email", 254) ?? null;

  if (await one(c.env.DB, "SELECT 1 AS x FROM users WHERE username = ? COLLATE NOCASE", username)) {
    throw conflict("name_taken", "username already exists");
  }

  const id = newId();
  const t = now();
  const hash = await hashPassword(pw);
  const displayName = optStr(b.display_name, "display_name", 128) ?? null;

  let inserted: number;
  try {
    // Atomic conditional insert: prevents concurrent /api/setup requests from creating two admins.
    inserted = await run(
      c.env.DB,
      `INSERT INTO users (id, username, email, display_name, password_hash, role, status, created_at, last_login_at)
       SELECT ?, ?, ?, ?, ?, 'admin', 'active', ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND status = 'active')`,
      id,
      username,
      email,
      displayName,
      hash,
      t,
      t,
    );
  } catch (e) {
    if (isUniqueConstraintError(e)) throw conflict("name_taken", "username already exists");
    throw e;
  }
  if (!inserted) {
    throw conflict("setup_done", "setup already completed");
  }
  const { token } = await createSession(c, id, "setup", false);
  setSessionCookie(c, token);
  const user = (await one<UserRow>(c.env.DB, "SELECT * FROM users WHERE id = ?", id))!;
  return c.json({ user: toUser(user) }, 201);
});

export default r;
