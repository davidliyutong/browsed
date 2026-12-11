import { Hono } from "hono";
import { requireAdmin, requireUser } from "../auth";
import { defaultCollabPolicies } from "../collab/policy";
import { all, now, one, run, stmt } from "../db";
import type { AppEnv, BrowserRow, UserRow } from "../env";
import { ApiError, badRequest, conflict, notFound, runtimeError } from "../lib/errors";
import { body, bool, browserNameOf, imageRefOf, isUniqueConstraintError, oneOf } from "../lib/http";
import { newId } from "../lib/ids";
import { defaultBrowserKinds } from "../runtime/kinds";
import {
  decryptVncSecrets,
  encryptVncSecrets,
  generateVncSecrets,
  handleOf,
  loadBrowserAccess,
  parseRowConfig,
  specOf,
  toBrowser,
  withBrowserLock,
} from "../services/browsers";
import { getSettings, parseBrowserConfig } from "../services/settings";
import { defaultStreamAdapters } from "../stream";
import type { BrowserMember, BrowserRole } from "../types";

const BROWSER_ROLES: readonly BrowserRole[] = ["viewer", "operator"];

function parseDescription(v: unknown, fallback: string): string {
  if (v === undefined) return fallback;
  if (v === null) return "";
  if (typeof v !== "string") throw badRequest("description must be a string");
  return v.trim().slice(0, 512);
}

const r = new Hono<AppEnv>();

// ---- List browsers (all for admin, granted only for regular user)

r.get("/", async (c) => {
  const u = requireUser(c);
  if (u.role === "admin") {
    const rows = await all<BrowserRow>(
      c.env.DB,
      "SELECT * FROM browsers WHERE status != 'deleting' ORDER BY created_at DESC",
    );
    return c.json({
      browsers: rows.map((row) => toBrowser(row, "operator", true, c.env.HUB)),
    });
  }

  const rows = await all<BrowserRow & { member_role: BrowserRole }>(
    c.env.DB,
    `SELECT b.*, bm.role AS member_role
     FROM browsers b
     JOIN browser_members bm ON bm.browser_id = b.id AND bm.user_id = ?
     WHERE b.status != 'deleting'
     ORDER BY b.created_at DESC`,
    u.id,
  );
  return c.json({
    browsers: rows.map((row) => toBrowser(row, row.member_role, false, c.env.HUB)),
  });
});

// ---- Get single browser (+ live participants)

r.get("/:id", async (c) => {
  const u = requireUser(c);
  const { row, role, canManage } = await loadBrowserAccess(c.env.DB, u, c.req.param("id"), "viewer");
  const presence = c.env.HUB.getPresence(row.id);
  return c.json({
    browser: toBrowser(row, role, canManage, c.env.HUB),
    participants: presence.participants,
  });
});

// ---- Create browser (admin only)

r.post("/", async (c) => {
  const u = requireAdmin(c);
  const b = await body(c);
  const kindRegistry = c.env.BROWSER_KINDS ?? defaultBrowserKinds;
  const collabRegistry = c.env.COLLAB_POLICIES ?? defaultCollabPolicies;
  const streamRegistry = c.env.STREAMS ?? defaultStreamAdapters;

  const kinds = kindRegistry.list();
  const collabModes = collabRegistry.modes();
  const streamProtocols = streamRegistry.protocols();

  const name = browserNameOf(b.name);
  const description = parseDescription(b.description, "");
  const kind = b.kind === undefined ? kinds[0]! : oneOf(b.kind, "kind", kinds);
  const kindDesc = kindRegistry.get(kind)!;
  const collabMode = b.collab_mode === undefined ? collabModes[0]! : oneOf(b.collab_mode, "collab_mode", collabModes);
  const streamProtocol =
    b.stream_protocol === undefined
      ? kindDesc.defaultStreamProtocol
      : oneOf(b.stream_protocol, "stream_protocol", streamProtocols);
  const filesEnabled = b.files_enabled === undefined ? true : bool(b.files_enabled, "files_enabled");
  const autoStart = b.auto_start === undefined ? true : bool(b.auto_start, "auto_start");

  if (
    await one(
      c.env.DB,
      "SELECT 1 AS x FROM browsers WHERE name = ? COLLATE NOCASE AND status != 'deleting'",
      name,
    )
  ) {
    throw conflict("name_taken", "browser name already exists");
  }

  const settings = await getSettings(c.env.DB, c.env.DEFAULT_BROWSER_IMAGE);
  const defaultImageForKind = kind === kinds[0] ? settings.defaults.image : kindDesc.defaultImage;
  const image = b.image === undefined ? defaultImageForKind : imageRefOf(b.image, "image");
  const config = parseBrowserConfig(b.config, settings.defaults);

  const id = newId();
  const secrets = generateVncSecrets();
  const secretsEnc = await encryptVncSecrets(c.env.APP_SECRET, secrets);

  let handle;
  try {
    handle = await c.env.RUNTIME.create({ id, name, kind, image, config });
  } catch (e) {
    throw e instanceof ApiError ? e : runtimeError(`failed to create browser: ${(e as Error).message}`);
  }

  const t = now();
  try {
    await run(
      c.env.DB,
      `INSERT INTO browsers
         (id, name, description, kind, image, status, runtime_type, runtime_ref, transport_uri,
          stream_protocol, collab_mode, files_enabled, config_json, vnc_secrets_enc, volume_name,
          last_error, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'stopped', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      id,
      name,
      description,
      kind,
      image,
      c.env.RUNTIME.type,
      handle.runtimeRef,
      handle.transportUri,
      streamProtocol,
      collabMode,
      filesEnabled,
      JSON.stringify(config),
      secretsEnc,
      handle.volumeName,
      u.id,
      t,
      t,
    );
  } catch (e) {
    // Roll back runtime resources if DB insertion fails (e.g. concurrent duplicate-name race).
    await c.env.RUNTIME.remove(handle, { deleteData: true }).catch(() => {});
    if (isUniqueConstraintError(e)) throw conflict("name_taken", "browser name already exists");
    throw e;
  }

  if (autoStart) {
    try {
      const started = await c.env.RUNTIME.start(handle, secrets, { id, name, kind, image, config });
      await run(
        c.env.DB,
        "UPDATE browsers SET status = 'running', runtime_ref = ?, transport_uri = ?, last_error = NULL, updated_at = ? WHERE id = ?",
        started.runtimeRef,
        started.transportUri,
        now(),
        id,
      );
    } catch (e) {
      const msg = (e as Error).message;
      await run(
        c.env.DB,
        "UPDATE browsers SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?",
        msg,
        now(),
        id,
      );
      throw e instanceof ApiError ? e : runtimeError(`failed to start browser: ${msg}`);
    }
  }

  const row = (await one<BrowserRow>(c.env.DB, "SELECT * FROM browsers WHERE id = ?", id))!;
  return c.json({ browser: toBrowser(row, "operator", true, c.env.HUB) }, 201);
});

// ---- Update browser settings/config (admin only)

r.patch("/:id", async (c) => {
  requireAdmin(c);
  const id = c.req.param("id");
  const row = await one<BrowserRow>(c.env.DB, "SELECT * FROM browsers WHERE id = ? AND status != 'deleting'", id);
  if (!row) throw notFound("browser");

  const b = await body(c);
  const collabModes = (c.env.COLLAB_POLICIES ?? defaultCollabPolicies).modes();
  const name = b.name === undefined ? row.name : browserNameOf(b.name);
  if (name.toLowerCase() !== row.name.toLowerCase()) {
    if (
      await one(
        c.env.DB,
        "SELECT 1 AS x FROM browsers WHERE name = ? COLLATE NOCASE AND id != ? AND status != 'deleting'",
        name,
        id,
      )
    ) {
      throw conflict("name_taken", "browser name already exists");
    }
  }
  const description = parseDescription(b.description, row.description);
  const image = b.image === undefined ? row.image : imageRefOf(b.image, "image");
  const collabMode =
    b.collab_mode === undefined ? row.collab_mode : oneOf(b.collab_mode, "collab_mode", collabModes);
  const filesEnabled =
    b.files_enabled === undefined ? !!row.files_enabled : bool(b.files_enabled, "files_enabled");
  const config = parseBrowserConfig(b.config, parseRowConfig(row));

  try {
    await run(
      c.env.DB,
      `UPDATE browsers
       SET name = ?, description = ?, image = ?, collab_mode = ?, files_enabled = ?, config_json = ?, updated_at = ?
       WHERE id = ?`,
      name,
      description,
      image,
      collabMode,
      filesEnabled,
      JSON.stringify(config),
      now(),
      id,
    );
  } catch (e) {
    if (isUniqueConstraintError(e)) throw conflict("name_taken", "browser name already exists");
    throw e;
  }

  c.env.HUB.updateBrowserMeta(id, {
    collabMode,
    allowDynamicResize: config.allow_dynamic_resize,
  });

  const updated = (await one<BrowserRow>(c.env.DB, "SELECT * FROM browsers WHERE id = ?", id))!;
  return c.json({ browser: toBrowser(updated, "operator", true, c.env.HUB) });
});

// ---- Delete browser (admin only)

r.delete("/:id", async (c) => {
  requireAdmin(c);
  const id = c.req.param("id");
  const deleteDataParam = c.req.query("delete_data");
  const deleteData = deleteDataParam === undefined ? true : deleteDataParam !== "0" && deleteDataParam !== "false";

  await withBrowserLock(id, async () => {
    const row = await one<BrowserRow>(c.env.DB, "SELECT * FROM browsers WHERE id = ? AND status != 'deleting'", id);
    if (!row) throw notFound("browser");

    c.env.HUB.closeBrowser(id, "browser deleted");
    await run(c.env.DB, "UPDATE browsers SET status = 'deleting', updated_at = ? WHERE id = ?", now(), id);

    try {
      await c.env.RUNTIME.remove(handleOf(row), { deleteData });
    } catch (e) {
      const msg = (e as Error).message;
      await run(
        c.env.DB,
        "UPDATE browsers SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?",
        msg,
        now(),
        id,
      );
      throw e instanceof ApiError ? e : runtimeError(`failed to remove browser: ${msg}`);
    }

    await c.env.DB.batch([
      stmt(c.env.DB, "DELETE FROM browser_members WHERE browser_id = ?", id),
      stmt(c.env.DB, "DELETE FROM browsers WHERE id = ?", id),
    ]);
  });
  return c.body(null, 204);
});

// ---- Lifecycle actions: start / stop / restart (admin only)

r.post("/:id/start", async (c) => {
  requireAdmin(c);
  const id = c.req.param("id");
  const updated = await withBrowserLock(id, async () => {
    const row = await one<BrowserRow>(c.env.DB, "SELECT * FROM browsers WHERE id = ? AND status != 'deleting'", id);
    if (!row) throw notFound("browser");
    if (row.status === "running" || row.status === "creating") {
      throw conflict("conflict", "browser is already running");
    }

    const secrets = await decryptVncSecrets(c.env.APP_SECRET, row.vnc_secrets_enc);
    try {
      const started = await c.env.RUNTIME.start(handleOf(row), secrets, specOf(row));
      await run(
        c.env.DB,
        "UPDATE browsers SET status = 'running', runtime_ref = ?, transport_uri = ?, last_error = NULL, updated_at = ? WHERE id = ?",
        started.runtimeRef,
        started.transportUri,
        now(),
        id,
      );
    } catch (e) {
      const msg = (e as Error).message;
      await run(
        c.env.DB,
        "UPDATE browsers SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?",
        msg,
        now(),
        id,
      );
      throw e instanceof ApiError ? e : runtimeError(`failed to start browser: ${msg}`);
    }

    return (await one<BrowserRow>(c.env.DB, "SELECT * FROM browsers WHERE id = ?", id))!;
  });
  return c.json({ browser: toBrowser(updated, "operator", true, c.env.HUB) });
});

r.post("/:id/stop", async (c) => {
  requireAdmin(c);
  const id = c.req.param("id");
  const updated = await withBrowserLock(id, async () => {
    const row = await one<BrowserRow>(c.env.DB, "SELECT * FROM browsers WHERE id = ? AND status != 'deleting'", id);
    if (!row) throw notFound("browser");
    if (row.status === "stopped") throw conflict("conflict", "browser is already stopped");

    c.env.HUB.closeBrowser(id, "browser stopped");
    try {
      await c.env.RUNTIME.stop(handleOf(row));
    } catch (e) {
      const msg = (e as Error).message;
      await run(
        c.env.DB,
        "UPDATE browsers SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?",
        msg,
        now(),
        id,
      );
      throw e instanceof ApiError ? e : runtimeError(`failed to stop browser: ${msg}`);
    }

    await run(
      c.env.DB,
      "UPDATE browsers SET status = 'stopped', last_error = NULL, updated_at = ? WHERE id = ?",
      now(),
      id,
    );
    return (await one<BrowserRow>(c.env.DB, "SELECT * FROM browsers WHERE id = ?", id))!;
  });
  return c.json({ browser: toBrowser(updated, "operator", true, c.env.HUB) });
});

r.post("/:id/restart", async (c) => {
  requireAdmin(c);
  const id = c.req.param("id");
  const updated = await withBrowserLock(id, async () => {
    const row = await one<BrowserRow>(c.env.DB, "SELECT * FROM browsers WHERE id = ? AND status != 'deleting'", id);
    if (!row) throw notFound("browser");

    c.env.HUB.closeBrowser(id, "browser restarting");
    const secrets = await decryptVncSecrets(c.env.APP_SECRET, row.vnc_secrets_enc);
    try {
      const restarted = await c.env.RUNTIME.restart(handleOf(row), secrets, specOf(row));
      await run(
        c.env.DB,
        "UPDATE browsers SET status = 'running', runtime_ref = ?, transport_uri = ?, last_error = NULL, updated_at = ? WHERE id = ?",
        restarted.runtimeRef,
        restarted.transportUri,
        now(),
        id,
      );
    } catch (e) {
      const msg = (e as Error).message;
      await run(
        c.env.DB,
        "UPDATE browsers SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?",
        msg,
        now(),
        id,
      );
      throw e instanceof ApiError ? e : runtimeError(`failed to restart browser: ${msg}`);
    }

    return (await one<BrowserRow>(c.env.DB, "SELECT * FROM browsers WHERE id = ?", id))!;
  });
  return c.json({ browser: toBrowser(updated, "operator", true, c.env.HUB) });
});

// ---- Browser Member Authorization (many-to-many, admin only)

type MemberRow = {
  user_id: string;
  username: string;
  display_name: string | null;
  role: BrowserRole;
  created_at: number;
  updated_at: number;
};

function toMember(m: MemberRow): BrowserMember {
  return {
    user: { id: m.user_id, username: m.username, display_name: m.display_name },
    role: m.role,
    created_at: m.created_at,
    updated_at: m.updated_at,
  };
}

r.get("/:id/members", async (c) => {
  requireAdmin(c);
  const id = c.req.param("id");
  if (!(await one(c.env.DB, "SELECT 1 AS x FROM browsers WHERE id = ? AND status != 'deleting'", id))) {
    throw notFound("browser");
  }
  const rows = await all<MemberRow>(
    c.env.DB,
    `SELECT bm.user_id, u.username, u.display_name, bm.role, bm.created_at, bm.updated_at
     FROM browser_members bm
     JOIN users u ON u.id = bm.user_id
     WHERE bm.browser_id = ?
     ORDER BY u.username COLLATE NOCASE`,
    id,
  );
  return c.json({ members: rows.map(toMember) });
});

r.put("/:id/members/:userId", async (c) => {
  requireAdmin(c);
  const id = c.req.param("id");
  const userId = c.req.param("userId");

  if (!(await one(c.env.DB, "SELECT 1 AS x FROM browsers WHERE id = ? AND status != 'deleting'", id))) {
    throw notFound("browser");
  }
  const targetUser = await one<UserRow>(c.env.DB, "SELECT * FROM users WHERE id = ?", userId);
  if (!targetUser) throw notFound("user");

  const b = await body(c);
  const role = oneOf(b.role, "role", BROWSER_ROLES);
  const t = now();

  await run(
    c.env.DB,
    `INSERT INTO browser_members (browser_id, user_id, role, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(browser_id, user_id) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`,
    id,
    userId,
    role,
    t,
    t,
  );

  // Immediately revoke control lock and close RFB WS on role change (operator <-> viewer) for non-admins.
  if (targetUser.role !== "admin") {
    c.env.HUB.updateBrowserUserRole(id, userId, role);
  }

  const saved = (await one<MemberRow>(
    c.env.DB,
    `SELECT bm.user_id, u.username, u.display_name, bm.role, bm.created_at, bm.updated_at
     FROM browser_members bm
     JOIN users u ON u.id = bm.user_id
     WHERE bm.browser_id = ? AND bm.user_id = ?`,
    id,
    userId,
  ))!;
  return c.json({ member: toMember(saved) });
});

r.delete("/:id/members/:userId", async (c) => {
  requireAdmin(c);
  const id = c.req.param("id");
  const userId = c.req.param("userId");

  if (!(await one(c.env.DB, "SELECT 1 AS x FROM browsers WHERE id = ? AND status != 'deleting'", id))) {
    throw notFound("browser");
  }
  const deleted = await run(
    c.env.DB,
    "DELETE FROM browser_members WHERE browser_id = ? AND user_id = ?",
    id,
    userId,
  );
  if (!deleted) throw notFound("member");

  const targetUser = await one<Pick<UserRow, "role">>(c.env.DB, "SELECT role FROM users WHERE id = ?", userId);
  if (targetUser?.role !== "admin") {
    c.env.HUB.revokeBrowserUser(id, userId);
  }

  return c.body(null, 204);
});

export default r;
