// Node entrypoint for Docker (LISTEN_SOCKET UDS-only) and local development (LISTEN_HOST:PORT).
import { createAdaptorServer } from "@hono/node-server";
import { Hono } from "hono";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { createApp } from "./app";
import { SessionHub } from "./collab/hub";
import { defaultCollabPolicies } from "./collab/policy";
import { migrate } from "./db/migrations";
import { NodeD1 } from "./db/node-sqlite";
import type { Bindings } from "./env";
import { randomString } from "./lib/ids";
import { hasAdmin } from "./routes/meta";
import { createUpgradeHandler } from "./routes/ws";
import { DockerRuntime, RuntimeConfigError } from "./runtime/docker";
import { defaultBrowserKinds } from "./runtime/kinds";
import { MockRuntime } from "./runtime/mock";
import type { BrowserRuntime } from "./runtime/types";
import { reconcileBrowsers } from "./services/browsers";
import { defaultStreamAdapters } from "./stream";
import { TransportRegistry } from "./transport";
import { VERSION } from "./version";

const DATA_DIR = resolve(process.env.DATA_DIR ?? "./data");
const STATIC_DIR = resolve(process.env.STATIC_DIR ?? process.env.WEB_DIR ?? "../web/dist");
const LISTEN_SOCKET = process.env.LISTEN_SOCKET?.trim() || "";
const LISTEN_HOST = process.env.LISTEN_HOST ?? process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? 8787);
const SOCKETS_DIR = resolve(process.env.SOCKETS_DIR ?? (LISTEN_SOCKET ? "/run/browsers" : join(DATA_DIR, "sockets")));
const TRANSFERS_DIR = resolve(
  process.env.TRANSFERS_DIR ?? (LISTEN_SOCKET ? "/var/lib/browsed/transfers" : join(DATA_DIR, "transfers")),
);
const MAX_UPLOAD_BYTES = process.env.MAX_UPLOAD_MB ? Number(process.env.MAX_UPLOAD_MB) * 1024 * 1024 : undefined;

mkdirSync(DATA_DIR, { recursive: true });

/** Reads a secret from env, else from DATA_DIR/<file>, else generates and persists one (0600). */
function loadOrCreateSecret(envName: string, file: string, generate: () => string): { value: string; generated: boolean } {
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv) return { value: fromEnv, generated: false };
  const path = join(DATA_DIR, file);
  if (existsSync(path)) {
    const existing = readFileSync(path, "utf8").trim();
    if (existing) return { value: existing, generated: false };
  }
  const value = generate();
  writeFileSync(path, `${value}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return { value, generated: true };
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
};

function serveStaticFile(rootDir: string, reqPath: string): Response | null {
  if (!existsSync(rootDir)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const rel = decoded.replace(/^\/+/, "");
  const full = resolve(rootDir, rel);
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  if (full !== rootDir && !full.startsWith(rootPrefix)) return null;
  if (!existsSync(full)) return null;
  const st = statSync(full);
  if (!st.isFile()) return null;

  const contentType = MIME_TYPES[extname(full).toLowerCase()] ?? "application/octet-stream";
  const cacheControl = reqPath.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
  return new Response(readFileSync(full), {
    status: 200,
    headers: {
      "content-type": contentType,
      "cache-control": cacheControl,
    },
  });
}

function parseBoolEnv(name: string, raw: string | undefined, defaultValue: boolean): boolean {
  const v = raw?.trim().toLowerCase();
  if (!v) return defaultValue;
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  throw new Error(`invalid ${name} value ${JSON.stringify(raw)} (expected true, false, 1, or 0)`);
}

async function main() {
  const trustProxy = parseBoolEnv("TRUST_PROXY", process.env.TRUST_PROXY, Boolean(LISTEN_SOCKET));
  const allowUnavailableRuntime =
    !LISTEN_SOCKET && parseBoolEnv("ALLOW_UNAVAILABLE_RUNTIME", process.env.ALLOW_UNAVAILABLE_RUNTIME, false);

  const db = new NodeD1(process.env.DATABASE_PATH ?? join(DATA_DIR, "browsed.db"));
  await migrate(db);

  const hub = new SessionHub();
  const transports = new TransportRegistry();

  let runtime: BrowserRuntime;
  if (process.env.RUNTIME_TYPE === "mock") {
    runtime = new MockRuntime({ transfersDir: TRANSFERS_DIR });
  } else {
    runtime = new DockerRuntime({
      dockerSocket: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock",
      socketsDir: SOCKETS_DIR,
      transfersDir: TRANSFERS_DIR,
      socketsHostDir: process.env.DOCKER_SOCKETS_HOST_DIR,
      transfersHostDir: process.env.DOCKER_TRANSFERS_HOST_DIR,
      browserNetwork: process.env.DOCKER_BROWSER_NETWORK ?? "browsed-browser-egress",
      seccompProfilePath: process.env.CHROMIUM_SECCOMP_PROFILE,
    });
  }

  try {
    await runtime.init();
    await reconcileBrowsers(db, runtime);
  } catch (err) {
    if (err instanceof RuntimeConfigError || !allowUnavailableRuntime) {
      db.close();
      throw err;
    }
    console.error(`[browsed] runtime init/reconcile warning (ALLOW_UNAVAILABLE_RUNTIME=1): ${(err as Error).message}`);
  }

  const appSecret = loadOrCreateSecret("APP_SECRET", "app-secret", () => randomString(48)).value;

  const env: Bindings = {
    DB: db,
    APP_SECRET: appSecret,
    PUBLIC_URL: process.env.PUBLIC_URL?.trim() || undefined,
    TRUST_PROXY: trustProxy,
    DEFAULT_BROWSER_IMAGE: process.env.DEFAULT_BROWSER_IMAGE?.trim() || undefined,
    MAX_UPLOAD_BYTES:
      MAX_UPLOAD_BYTES !== undefined && Number.isFinite(MAX_UPLOAD_BYTES) && MAX_UPLOAD_BYTES > 0
        ? MAX_UPLOAD_BYTES
        : undefined,
    RUNTIME: runtime,
    TRANSPORTS: transports,
    STREAMS: defaultStreamAdapters,
    COLLAB_POLICIES: defaultCollabPolicies,
    BROWSER_KINDS: defaultBrowserKinds,
    HUB: hub,
  };

  if (!(await hasAdmin(db))) {
    const s = loadOrCreateSecret("BOOTSTRAP_SECRET", "bootstrap-secret", () => randomString(24));
    env.BOOTSTRAP_SECRET = s.value;
    const where = process.env.BOOTSTRAP_SECRET
      ? "from $BOOTSTRAP_SECRET"
      : `stored in ${join(DATA_DIR, "bootstrap-secret")}`;
    console.log(`\n  No admin yet. Open /setup and use the bootstrap secret (${where}):\n\n      ${s.value}\n`);
  } else {
    env.BOOTSTRAP_SECRET = process.env.BOOTSTRAP_SECRET?.trim() || undefined;
  }

  const api = createApp();
  const root = new Hono();

  root.all("/api", (c) => api.fetch(c.req.raw, env));
  root.all("/api/*", (c) => api.fetch(c.req.raw, env));

  // Static SPA assets + SPA fallback for all non-/api GET/HEAD routes
  root.get("*", (c) => {
    const reqPath = new URL(c.req.url).pathname;
    const direct = serveStaticFile(STATIC_DIR, reqPath);
    if (direct) return direct;
    const index = serveStaticFile(STATIC_DIR, "/index.html");
    if (index) return index;
    return c.text("browsed console API is running (web assets not built)", 404);
  });

  const server = createAdaptorServer({ fetch: root.fetch }) as Server;
  server.on("upgrade", createUpgradeHandler(env));

  if (LISTEN_SOCKET) {
    mkdirSync(dirname(LISTEN_SOCKET), { recursive: true });
    rmSync(LISTEN_SOCKET, { force: true });
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(LISTEN_SOCKET, () => {
        server.off("error", rejectListen);
        chmodSync(LISTEN_SOCKET, 0o660);
        resolveListen();
      });
    });
    console.log(
      `browsed ${VERSION} listening on unix://${LISTEN_SOCKET} (data: ${DATA_DIR}, static: ${STATIC_DIR}, runtime: ${runtime.type})`,
    );
  } else {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(PORT, LISTEN_HOST, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });
    console.log(
      `browsed ${VERSION} listening on http://${LISTEN_HOST}:${PORT} (data: ${DATA_DIR}, static: ${STATIC_DIR}, runtime: ${runtime.type})`,
    );
  }

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    hub.closeAll("server shutting down");
    server.close(() => {
      if (LISTEN_SOCKET) rmSync(LISTEN_SOCKET, { force: true });
      db.close();
      process.exit(0);
    });
    setTimeout(() => {
      if (LISTEN_SOCKET) rmSync(LISTEN_SOCKET, { force: true });
      db.close();
      process.exit(0);
    }, 5_000).unref();
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error("fatal startup error:", err);
  process.exit(1);
});
