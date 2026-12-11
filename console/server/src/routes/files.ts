// Isolated browser file transfer API (/api/browsers/:id/files/*).
import { Readable } from "node:stream";
import { Hono } from "hono";
import { requireUser } from "../auth";
import type { AppEnv, Ctx } from "../env";
import { ApiError, badRequest } from "../lib/errors";
import { oneOf } from "../lib/http";
import { handleOf, loadBrowserAccess, parseRowConfig } from "../services/browsers";
import type { TransferArea } from "../types";

const AREAS: readonly TransferArea[] = ["downloads", "uploads"];
const DEFAULT_MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB default single-upload ceiling
const MAX_ERROR_DRAIN_BYTES = 4 * 1024 * 1024; // Drain up to 4 MiB on early 4xx rejection so HTTP/1.1 clients read the error response instead of TCP RST

async function drainRequestBody(body: ReadableStream<Uint8Array> | null): Promise<boolean> {
  if (!body || body.locked) return false;
  const reader = body.getReader();
  let drained = 0;
  try {
    while (drained <= MAX_ERROR_DRAIN_BYTES) {
      const { done, value } = await reader.read();
      if (done) return true;
      drained += value?.byteLength ?? 0;
    }
    await reader.cancel().catch(() => {});
    return false;
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
}

const r = new Hono<AppEnv>();

async function loadFileContext(c: Ctx) {
  const u = requireUser(c);
  const browserId = c.req.param("id")!;
  // operator/admin only: viewer -> 403 forbidden, non-member -> 404 not_found
  const { row } = await loadBrowserAccess(c.env.DB, u, browserId, "operator");
  if (!row.files_enabled) {
    throw new ApiError(403, "files_disabled", "file transfer is disabled on this browser");
  }
  const config = parseRowConfig(row);
  const quotaBytes = config.transfer_quota_mb * 1024 * 1024;
  const store = c.env.RUNTIME.files(handleOf(row));
  return { row, config, quotaBytes, store };
}

function contentDisposition(filename: string): string {
  // ASCII fallback strips quotes/backslashes/non-ASCII; filename* carries full RFC 5987 UTF-8.
  const asciiFallback = filename.replace(/["\\\r\n]/g, "_").replace(/[^\x20-\x7e]/g, "_");
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

r.get("/", async (c) => {
  const { store, quotaBytes } = await loadFileContext(c);
  const areaParam = c.req.query("area");
  const area = areaParam ? oneOf(areaParam, "area", AREAS) : undefined;
  const { files, usedBytes } = await store.list(area);
  return c.json({ files, used_bytes: usedBytes, quota_bytes: quotaBytes });
});

r.get("/:area/:name", async (c) => {
  const { store } = await loadFileContext(c);
  const area = oneOf(c.req.param("area"), "area", AREAS);
  const name = c.req.param("name");
  const opened = await store.openRead(area, name);

  // Stream directly from the already-opened O_NOFOLLOW FileHandle (zero TOCTOU)
  // with proper pull-based backpressure via Readable.toWeb so large downloads never buffer in RAM.
  const nodeStream = opened.fh.createReadStream({ autoClose: true });
  const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;

  return new Response(webStream, {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(opened.size),
      "content-disposition": contentDisposition(opened.name),
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'",
      "cache-control": "no-store",
    },
  });
});

r.put("/:area/:name", async (c) => {
  const { store, quotaBytes } = await loadFileContext(c);
  const area = oneOf(c.req.param("area"), "area", AREAS);
  if (area !== "uploads") {
    throw badRequest("uploads are only allowed in the 'uploads' area");
  }
  const name = c.req.param("name");
  const clHeader = c.req.header("content-length");
  let declaredLength: number | undefined;
  if (clHeader !== undefined) {
    const parsed = Number(clHeader);
    if (!Number.isInteger(parsed) || parsed < 0) throw badRequest("invalid Content-Length");
    declaredLength = parsed;
  }

  const maxSingleBytes = c.env.MAX_UPLOAD_BYTES ?? DEFAULT_MAX_UPLOAD_BYTES;
  const bodyStream = c.req.raw.body ?? new Uint8Array(0);
  try {
    const file = await store.writeUpload(name, bodyStream, {
      quotaBytes,
      maxSingleBytes,
      declaredLength,
    });
    return c.json({ file }, 201);
  } catch (err) {
    const fullyDrained = await drainRequestBody(c.req.raw.body);
    if (!fullyDrained) c.header("connection", "close");
    throw err;
  }
});

r.delete("/:area/:name", async (c) => {
  const { store } = await loadFileContext(c);
  const area = oneOf(c.req.param("area"), "area", AREAS);
  const name = c.req.param("name");
  await store.remove(area, name);
  return c.body(null, 204);
});

export default r;
