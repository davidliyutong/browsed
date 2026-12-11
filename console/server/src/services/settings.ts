// Runtime settings stored as JSON rows in `settings` table.
import { all, now, run, type DB } from "../db";
import { badRequest } from "../lib/errors";
import { bool, int, num, str } from "../lib/http";
import type { BrowserConfig } from "../types";

export type OidcSettings = {
  enabled: boolean;
  issuer: string;
  client_id: string;
  /** Encrypted with APP_SECRET; never returned to clients. */
  client_secret: string;
  scopes: string;
  admin_group: string;
  button_label: string;
  auto_register: boolean;
};

export type BrowserDefaults = BrowserConfig & {
  image: string;
};

export type Settings = {
  site: {
    name: string;
    password_login_enabled: boolean;
  };
  oidc: OidcSettings;
  defaults: BrowserDefaults;
};

export const DEFAULT_BROWSER_CONFIG: BrowserConfig = {
  width: 1440,
  height: 900,
  allow_dynamic_resize: true,
  memory_mb: 2048,
  cpu_cores: 2,
  shm_mb: 1024,
  start_url: "about:blank",
  timezone: "UTC",
  locale: "en-US",
  transfer_quota_mb: 2048,
};

export function defaultSettings(defaultImage?: string): Settings {
  return {
    site: {
      name: "browsed",
      password_login_enabled: true,
    },
    oidc: {
      enabled: false,
      issuer: "",
      client_id: "",
      client_secret: "",
      scopes: "openid profile email",
      admin_group: "",
      button_label: "Sign in with OIDC",
      auto_register: true,
    },
    defaults: {
      image: defaultImage || process.env.DEFAULT_BROWSER_IMAGE || "browsed-browser-chromium:dev",
      ...DEFAULT_BROWSER_CONFIG,
    },
  };
}

export async function getSettings(db: DB, defaultImage?: string): Promise<Settings> {
  const rows = await all<{ key: string; value: string }>(db, "SELECT key, value FROM settings");
  const s = defaultSettings(defaultImage) as unknown as Record<string, Record<string, unknown>>;
  for (const r of rows) {
    if (r.key === "site_name") {
      // Backwards-friendly handling if stored as a top-level key
      try {
        const parsed = JSON.parse(r.value);
        if (typeof parsed === "string") s.site.name = parsed;
      } catch {
        s.site.name = r.value;
      }
    } else if (r.key in s) {
      try {
        const parsed = JSON.parse(r.value);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          s[r.key] = { ...s[r.key], ...(parsed as Record<string, unknown>) };
        }
      } catch {
        // Ignore corrupted JSON row and fall back to defaults.
      }
    }
  }
  return s as unknown as Settings;
}

export async function putSetting<K extends keyof Settings>(db: DB, key: K, value: Settings[K]): Promise<void> {
  await run(
    db,
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    key,
    JSON.stringify(value),
    now(),
  );
}

// eslint-disable-next-line no-control-regex
const START_URL_RE = /^(about:blank|https?:\/\/\S+|data:text\/html(?:;[A-Za-z0-9=_-]+)*,[^\u0000-\u001f\u007f]+)$/i;
const TIMEZONE_RE = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/;
const LOCALE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/** Validates and merges a partial BrowserConfig over `base`. */
export function parseBrowserConfig(input: unknown, base: BrowserConfig): BrowserConfig {
  if (input === undefined || input === null) return { ...base };
  if (typeof input !== "object" || Array.isArray(input)) {
    throw badRequest("config must be an object");
  }
  const b = input as Record<string, unknown>;
  const out: BrowserConfig = { ...base };

  if (b.width !== undefined) out.width = int(b.width, "config.width", 640, 3840);
  if (b.height !== undefined) out.height = int(b.height, "config.height", 480, 2160);
  if (b.allow_dynamic_resize !== undefined) {
    out.allow_dynamic_resize = bool(b.allow_dynamic_resize, "config.allow_dynamic_resize");
  }
  if (b.memory_mb !== undefined) out.memory_mb = int(b.memory_mb, "config.memory_mb", 256, 65536);
  if (b.cpu_cores !== undefined) out.cpu_cores = num(b.cpu_cores, "config.cpu_cores", 0.25, 64);
  if (b.shm_mb !== undefined) out.shm_mb = int(b.shm_mb, "config.shm_mb", 64, 16384);
  if (b.start_url !== undefined) {
    const u = str(b.start_url, "config.start_url", 2048);
    if (!START_URL_RE.test(u)) {
      throw badRequest("config.start_url must be 'about:blank', an http(s) URL, or a data:text/html URL");
    }
    out.start_url = u;
  }
  if (b.timezone !== undefined) {
    const tz = str(b.timezone, "config.timezone", 64);
    if (!TIMEZONE_RE.test(tz)) throw badRequest("config.timezone has invalid format");
    out.timezone = tz;
  }
  if (b.locale !== undefined) {
    const loc = str(b.locale, "config.locale", 32);
    if (!LOCALE_RE.test(loc)) throw badRequest("config.locale has invalid format");
    out.locale = loc;
  }
  if (b.transfer_quota_mb !== undefined) {
    out.transfer_quota_mb = int(b.transfer_quota_mb, "config.transfer_quota_mb", 1, 1_048_576);
  }
  return out;
}

export function publicAdminSettings(s: Settings) {
  return {
    site_name: s.site.name,
    password_login_enabled: s.site.password_login_enabled,
    oidc: {
      enabled: s.oidc.enabled,
      issuer: s.oidc.issuer,
      client_id: s.oidc.client_id,
      has_client_secret: !!s.oidc.client_secret,
      scopes: s.oidc.scopes,
      admin_group: s.oidc.admin_group,
      button_label: s.oidc.button_label,
      auto_register: s.oidc.auto_register,
    },
    defaults: { ...s.defaults },
  };
}
