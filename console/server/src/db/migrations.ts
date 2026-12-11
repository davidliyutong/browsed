// Append-only SQLite schema migrations per docs/ARCHITECTURE.md Section 7.2.
// Append new entries; never edit an applied one.
import { all, type DB } from "./index";

export const migrations: { name: string; sql: string }[] = [
  {
    name: "0001_init",
    sql: `
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  email TEXT,
  display_name TEXT,
  password_hash TEXT,
  oidc_sub TEXT,
  role TEXT NOT NULL DEFAULT 'user',
  status TEXT NOT NULL DEFAULT 'active',
  totp_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER
);
CREATE UNIQUE INDEX users_username ON users(username COLLATE NOCASE);
CREATE UNIQUE INDEX users_oidc_sub ON users(oidc_sub) WHERE oidc_sub IS NOT NULL;
CREATE INDEX users_email ON users(email COLLATE NOCASE);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT,
  peer_ip TEXT,
  mfa_pending INTEGER NOT NULL DEFAULT 0,
  mfa_failures INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expires ON sessions(expires_at);

CREATE TABLE browsers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'chromium',
  image TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'stopped',
  runtime_type TEXT NOT NULL DEFAULT 'docker',
  runtime_ref TEXT,
  transport_uri TEXT,
  stream_protocol TEXT NOT NULL DEFAULT 'rfb-novnc',
  collab_mode TEXT NOT NULL DEFAULT 'exclusive',
  files_enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL,
  vnc_secrets_enc TEXT NOT NULL,
  volume_name TEXT NOT NULL,
  last_error TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX browsers_name ON browsers(name COLLATE NOCASE) WHERE status != 'deleting';
CREATE INDEX browsers_status ON browsers(status);

CREATE TABLE browser_members (
  browser_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (browser_id, user_id)
);
CREATE INDEX browser_members_user ON browser_members(user_id);
`,
  },
];

const split = (sql: string) =>
  sql
    .split(/;\s*\n/)
    .map((s) => s.trim())
    .filter(Boolean);

/** Applies pending migrations transactionally. */
export async function migrate(db: DB): Promise<void> {
  await db.prepare("CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)").run();
  const done = new Set((await all<{ name: string }>(db, "SELECT name FROM _migrations")).map((r) => r.name));
  for (const m of migrations) {
    if (done.has(m.name)) continue;
    const stmts = split(m.sql).map((s) => db.prepare(s));
    stmts.push(db.prepare("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)").bind(m.name, Date.now()));
    try {
      await db.batch(stmts);
    } catch (e) {
      const row = await db.prepare("SELECT 1 AS x FROM _migrations WHERE name = ?").bind(m.name).first();
      if (!row) throw e;
    }
  }
}

const migratedByDb = new WeakMap<DB, Promise<void>>();

/** Memoized per DB instance (safe across multiple in-memory test DBs). */
export function ensureMigrated(db: DB): Promise<void> {
  let p = migratedByDb.get(db);
  if (!p) {
    p = migrate(db).catch((e) => {
      migratedByDb.delete(db);
      throw e;
    });
    migratedByDb.set(db, p);
  }
  return p;
}
