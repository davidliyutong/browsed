import { Hono } from "hono";
import { one, type DB } from "../db";
import type { AppEnv } from "../env";
import { publicOrigin } from "../lib/http";
import { getSettings } from "../services/settings";
import { VERSION } from "../version";

export const hasAdmin = async (db: DB): Promise<boolean> =>
  !!(await one(db, "SELECT 1 AS x FROM users WHERE role = 'admin' AND status = 'active' LIMIT 1"));

const r = new Hono<AppEnv>();

r.get("/health", (c) => c.json({ ok: true }));

r.get("/info", async (c) => {
  const [s, admin] = await Promise.all([
    getSettings(c.env.DB, c.env.DEFAULT_BROWSER_IMAGE),
    hasAdmin(c.env.DB),
  ]);
  return c.json({
    name: s.site.name,
    version: VERSION,
    setup_required: !admin,
    oidc_enabled: s.oidc.enabled && !!s.oidc.issuer && !!s.oidc.client_id,
    oidc_button_label: s.oidc.button_label,
    password_login_enabled: s.site.password_login_enabled,
    public_url: publicOrigin(c),
  });
});

export default r;
