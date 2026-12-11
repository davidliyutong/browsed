// Hono HTTP API application mounted at /api.
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { authenticate } from "./auth";
import { ensureMigrated } from "./db/migrations";
import type { AppEnv } from "./env";
import { ApiError, notConfigured } from "./lib/errors";
import admin from "./routes/admin";
import auth from "./routes/auth";
import browsers from "./routes/browsers";
import files from "./routes/files";
import meta from "./routes/meta";
import oidc from "./routes/oidc";
import setup from "./routes/setup";

export function createApp() {
  const app = new Hono<AppEnv>().basePath("/api");

  app.use("*", async (c, next) => {
    if (!c.env.APP_SECRET) throw notConfigured("APP_SECRET is not set on the server");
    await ensureMigrated(c.env.DB);
    await next();
  });

  app.use("*", authenticate);

  // API responses are user-scoped; prevent intermediaries from caching them.
  app.use("*", async (c, next) => {
    await next();
    if (!c.res.headers.has("cache-control")) c.header("cache-control", "no-store");
  });

  app.route("/", meta);
  app.route("/setup", setup);
  app.route("/auth", auth);
  app.route("/auth/oidc", oidc);
  app.route("/browsers", browsers);
  app.route("/browsers/:id/files", files);
  app.route("/admin", admin);

  app.notFound((c) => c.json({ error: { code: "not_found", message: "route not found" } }, 404));

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json({ error: { code: err.code, message: err.message } }, err.status as 400);
    }
    if (err instanceof HTTPException) {
      return c.json(
        { error: { code: err.status === 401 ? "unauthorized" : "bad_request", message: err.message } },
        err.status,
      );
    }
    console.error(`${c.req.method} ${c.req.path}:`, err);
    return c.json({ error: { code: "internal", message: "internal server error" } }, 500);
  });

  return app;
}
