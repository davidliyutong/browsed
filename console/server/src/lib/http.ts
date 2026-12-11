// Request parsing & strict validation helpers per docs/API.md.
import type { Ctx } from "../env";
import { badRequest } from "./errors";

export async function body<T = Record<string, unknown>>(c: Ctx): Promise<T> {
  try {
    const parsed = await c.req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw badRequest("JSON body must be an object");
    }
    return parsed as T;
  } catch (e) {
    if (e instanceof Error && e.message === "JSON body must be an object") throw e;
    throw badRequest("invalid JSON body");
  }
}

export function str(v: unknown, field: string, max = 255): string {
  if (typeof v !== "string" || !v.trim()) throw badRequest(`${field} is required`);
  const trimmed = v.trim();
  if (trimmed.length > max) throw badRequest(`${field} is too long (max ${max})`);
  return trimmed;
}

export function optStr(v: unknown, field: string, max = 255): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  return str(v, field, max);
}

export function int(v: unknown, field: string, min: number, max: number): number {
  const n = typeof v === "string" && v !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) {
    throw badRequest(`${field} must be an integer in [${min}, ${max}]`);
  }
  return n;
}

export function num(v: unknown, field: string, min: number, max: number): number {
  const n = typeof v === "string" && v !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max) {
    throw badRequest(`${field} must be a number in [${min}, ${max}]`);
  }
  return n;
}

export function bool(v: unknown, field: string): boolean {
  if (typeof v !== "boolean") throw badRequest(`${field} must be a boolean`);
  return v;
}

export function oneOf<T extends string>(v: unknown, field: string, values: readonly T[]): T {
  if (!values.includes(v as T)) throw badRequest(`${field} must be one of ${values.join(", ")}`);
  return v as T;
}

// Naming rules from docs/API.md
export const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
export const BROWSER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function usernameOf(v: unknown): string {
  const s = str(v, "username", 32);
  if (!USERNAME_RE.test(s)) {
    throw badRequest("username must be 1-32 chars starting with a letter or digit, containing only letters, digits, '.', '_', '-'");
  }
  return s;
}

export function browserNameOf(v: unknown): string {
  const s = str(v, "name", 64);
  if (!BROWSER_NAME_RE.test(s)) {
    throw badRequest("browser name must be 1-64 chars starting with a letter or digit, containing only letters, digits, '.', '_', '-'");
  }
  return s;
}

// eslint-disable-next-line no-control-regex
const INVALID_FILENAME_CHAR_RE = /[/\\\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

function assertValidTransferFilename(s: string): string {
  if (
    !s ||
    s !== s.trim() ||
    s.length > 255 ||
    Buffer.byteLength(s, "utf8") > 255 ||
    INVALID_FILENAME_CHAR_RE.test(s) ||
    s === "." ||
    s === ".."
  ) {
    throw badRequest(
      "invalid file name (1-255 UTF-8 bytes, no leading/trailing spaces, '/', '\\', control characters, '.' or '..')",
    );
  }
  return s;
}

/** Validates a transfer filename without changing Unicode normalization (for reading/deleting existing files). */
export function validateRawTransferFilename(v: unknown): string {
  if (typeof v !== "string") throw badRequest("file name is required");
  return assertValidTransferFilename(v);
}

/** Validates and normalizes (NFC) a transfer filename per docs/API.md (for uploads). */
export function transferFilenameOf(v: unknown): string {
  if (typeof v !== "string") throw badRequest("file name is required");
  return assertValidTransferFilename(v.normalize("NFC"));
}

/** Validates a container image reference (non-empty, max 256 chars, no whitespace or control chars). */
export function imageRefOf(v: unknown, field = "image"): string {
  const s = str(v, field, 256);
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(s)) {
    throw badRequest(`${field} must not contain whitespace or control characters`);
  }
  return s;
}

/** Helper to detect SQLite UNIQUE constraint violations cleanly across Node versions. */
export function isUniqueConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /UNIQUE constraint failed/i.test(err.message);
}

export function password(v: unknown, field = "password"): string {
  if (typeof v !== "string" || v.length < 8 || v.length > 256) {
    throw badRequest(`${field} must be 8-256 characters`);
  }
  return v;
}

/** Escape LIKE wildcards; use with `ESCAPE '\\'`. */
export const likeArg = (q: string) => `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

/** Public origin used for OIDC redirect URIs and cookie security flags. */
export function publicOrigin(c: Ctx): string {
  if (c.env.PUBLIC_URL) return c.env.PUBLIC_URL.replace(/\/+$/, "");
  const u = new URL(c.req.url);
  if (!c.env.TRUST_PROXY) {
    return `${u.protocol.slice(0, -1).toLowerCase()}://${u.host}`;
  }
  const rawProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const proto = rawProto === "http" || rawProto === "https" ? rawProto : u.protocol.slice(0, -1).toLowerCase();
  const host = c.req.header("x-forwarded-host")?.split(",")[0]?.trim() || u.host;
  return `${proto}://${host}`;
}

/** Only same-site relative paths to prevent open redirects or header injection. */
export const safeRedirect = (r: string | undefined) =>
  // eslint-disable-next-line no-control-regex
  r && r.startsWith("/") && !r.startsWith("//") && !r.startsWith("/\\") && !/[\u0000-\u001f\u007f]/.test(r) ? r : "/";

/** Parse Cookie header manually (used by WebSocket upgrade handler outside Hono). */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}
