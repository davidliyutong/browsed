// Browser domain service: authorization guard, DTO conversion, VNC secrets, startup reconciliation.
import type { SessionHub } from "../collab/hub";
import { all, now, one, run, type DB } from "../db";
import type { BrowserRow, UserRow } from "../env";
import { decrypt, encrypt } from "../lib/crypto";
import { forbidden, notFound } from "../lib/errors";
import { newVncPassword } from "../lib/ids";
import type { BootstrapSecrets, BrowserRecord, BrowserRuntime, BrowserSpec, RuntimeHandle } from "../runtime/types";
import type { Browser, BrowserConfig, BrowserRole } from "../types";
import { DEFAULT_BROWSER_CONFIG } from "./settings";

const browserLifecycleLocks = new Map<string, Promise<void>>();

/**
 * Serializes mutating lifecycle operations (start, stop, restart, delete) per browser ID
 * so concurrent admin requests cannot race on container recreation or `.vncpasswd.init`.
 */
export async function withBrowserLock<T>(browserId: string, fn: () => Promise<T>): Promise<T> {
  const prev = browserLifecycleLocks.get(browserId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((r) => {
    release = r;
  });
  const tail = prev.then(() => current);
  browserLifecycleLocks.set(browserId, tail);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (browserLifecycleLocks.get(browserId) === tail) {
      browserLifecycleLocks.delete(browserId);
    }
  }
}

export function parseRowConfig(row: Pick<BrowserRow, "config_json">): BrowserConfig {
  try {
    const parsed = JSON.parse(row.config_json) as Partial<BrowserConfig>;
    return { ...DEFAULT_BROWSER_CONFIG, ...parsed };
  } catch {
    return { ...DEFAULT_BROWSER_CONFIG };
  }
}

export function toBrowser(
  row: BrowserRow,
  role: BrowserRole,
  canManage: boolean,
  hub: SessionHub,
): Browser {
  const presence = hub.getPresence(row.id);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    kind: row.kind,
    image: row.image,
    status: row.status,
    role,
    can_manage: canManage,
    stream_protocol: row.stream_protocol,
    collab_mode: row.collab_mode,
    files_enabled: !!row.files_enabled,
    config: parseRowConfig(row),
    online_count: presence.onlineCount,
    controller: presence.controller,
    last_error: row.last_error,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Generates two distinct 8-char printable ASCII VNC passwords (interact & viewOnly). */
export function generateVncSecrets(): BootstrapSecrets {
  const interact = newVncPassword();
  let viewOnly = newVncPassword();
  while (viewOnly === interact) {
    viewOnly = newVncPassword();
  }
  return { interact, viewOnly };
}

export async function encryptVncSecrets(appSecret: string, secrets: BootstrapSecrets): Promise<string> {
  return encrypt(appSecret, JSON.stringify(secrets));
}

export async function decryptVncSecrets(appSecret: string, encrypted: string): Promise<BootstrapSecrets> {
  const parsed = JSON.parse(await decrypt(appSecret, encrypted)) as Partial<BootstrapSecrets>;
  if (typeof parsed.interact !== "string" || typeof parsed.viewOnly !== "string") {
    throw new Error("corrupt encrypted VNC secrets");
  }
  return { interact: parsed.interact, viewOnly: parsed.viewOnly };
}

export function handleOf(row: BrowserRow): RuntimeHandle {
  return {
    browserId: row.id,
    runtimeRef: row.runtime_ref ?? "",
    transportUri: row.transport_uri ?? "",
    volumeName: row.volume_name,
  };
}

export function specOf(row: BrowserRow): BrowserSpec {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    image: row.image,
    config: parseRowConfig(row),
  };
}

export type BrowserAccess = {
  row: BrowserRow;
  role: BrowserRole;
  canManage: boolean;
};

/**
 * Single authorization guard for all browser endpoints & WebSockets:
 * - Global admins implicitly get effective role "operator" and canManage = true.
 * - Non-members ALWAYS receive 404 not_found (never 403) so browser IDs do not leak.
 * - Viewers requesting an "operator"-only action receive 403 forbidden.
 */
export async function loadBrowserAccess(
  db: DB,
  user: UserRow,
  browserId: string,
  needRole: BrowserRole,
): Promise<BrowserAccess> {
  const row = await one<BrowserRow>(db, "SELECT * FROM browsers WHERE id = ? AND status != 'deleting'", browserId);
  if (!row) throw notFound("browser");

  if (user.role === "admin") {
    return { row, role: "operator", canManage: true };
  }

  const grant = await one<{ role: BrowserRole }>(
    db,
    "SELECT role FROM browser_members WHERE browser_id = ? AND user_id = ?",
    browserId,
    user.id,
  );
  if (!grant) throw notFound("browser");
  if (needRole === "operator" && grant.role !== "operator") {
    throw forbidden("operator role required");
  }
  return { row, role: grant.role, canManage: false };
}

/** Reconciles SQLite browser records against the container runtime on server startup. */
export async function reconcileBrowsers(db: DB, runtime: BrowserRuntime): Promise<void> {
  const known = await all<BrowserRecord>(
    db,
    "SELECT id, status, runtime_ref, transport_uri, volume_name FROM browsers WHERE status != 'deleting'",
  );
  const res = await runtime.reconcile(known);
  const t = now();
  for (const upd of res.updates) {
    if (upd.runtimeRef !== undefined && upd.lastError !== undefined) {
      await run(
        db,
        "UPDATE browsers SET status = ?, runtime_ref = ?, last_error = ?, updated_at = ? WHERE id = ?",
        upd.status,
        upd.runtimeRef,
        upd.lastError,
        t,
        upd.browserId,
      );
    } else if (upd.runtimeRef !== undefined) {
      await run(
        db,
        "UPDATE browsers SET status = ?, runtime_ref = ?, updated_at = ? WHERE id = ?",
        upd.status,
        upd.runtimeRef,
        t,
        upd.browserId,
      );
    } else if (upd.lastError !== undefined) {
      await run(
        db,
        "UPDATE browsers SET status = ?, last_error = ?, updated_at = ? WHERE id = ?",
        upd.status,
        upd.lastError,
        t,
        upd.browserId,
      );
    } else {
      await run(db, "UPDATE browsers SET status = ?, updated_at = ? WHERE id = ?", upd.status, t, upd.browserId);
    }
  }
  if (res.orphanedContainers.length > 0) {
    console.warn(`[reconcile] found ${res.orphanedContainers.length} orphaned managed container(s):`, res.orphanedContainers);
  }
}
