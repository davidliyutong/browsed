import http from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { clearOidcCache } from "../src/lib/oidc";
import { totpCode } from "../src/lib/totp";
import { createTestHarness, extractCookies } from "./helpers";

describe("Auth, Bootstrap, TOTP MFA, OIDC, Admin & RBAC", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    clearOidcCache();
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it("handles bootstrap setup, peer_ip capture, TOTP MFA gate + lockout, and RBAC 404 hiding", async () => {
    const h = await createTestHarness({ publicUrl: "https://browsed.example.com" });
    cleanups.push(h.close);

    // Health & Info before setup
    const health = await (await h.apiFetch("/api/health")).json();
    expect(health).toEqual({ ok: true });

    const info0 = (await (await h.apiFetch("/api/info")).json()) as Record<string, unknown>;
    expect(info0.setup_required).toBe(true);
    expect(info0.public_url).toBe("https://browsed.example.com");

    // Wrong bootstrap secret -> 403 invalid_secret
    const badSetup = await h.apiFetch("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: "wrong", username: "admin", password: "password123" }),
    });
    expect(badSetup.status).toBe(403);
    expect(((await badSetup.json()) as { error: { code: string } }).error.code).toBe("invalid_secret");

    // Correct bootstrap -> 201 + Secure cookie + peer_ip captured
    const okSetup = await h.apiFetch("/api/setup", {
      method: "POST",
      peerIp: "100.64.0.42",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        secret: "test-bootstrap-secret",
        username: "admin",
        password: "password123",
        email: "admin@example.com",
      }),
    });
    expect(okSetup.status).toBe(201);
    const setCookieHeader = okSetup.headers.getSetCookie()[0]!;
    expect(setCookieHeader).toContain("browsed_session=");
    expect(setCookieHeader).toContain("HttpOnly");
    expect(setCookieHeader).toContain("Secure");
    const adminCookie = extractCookies(okSetup);

    // Second setup -> 409 setup_done
    const dupSetup = await h.apiFetch("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: "test-bootstrap-secret", username: "admin2", password: "password123" }),
    });
    expect(dupSetup.status).toBe(409);
    expect(((await dupSetup.json()) as { error: { code: string } }).error.code).toBe("setup_done");

    // Session list records X-NetBird-Peer-IP
    const sessJson = (await (await h.apiFetch("/api/auth/sessions", { cookie: adminCookie })).json()) as {
      sessions: Array<{ id: string; peer_ip: string | null; current: boolean }>;
    };
    expect(sessJson.sessions).toHaveLength(1);
    expect(sessJson.sessions[0]!.peer_ip).toBe("100.64.0.42");
    expect(sessJson.sessions[0]!.current).toBe(true);

    // Enable TOTP for admin
    const totpSetup = (await (
      await h.apiFetch("/api/auth/totp/setup", { method: "POST", cookie: adminCookie })
    ).json()) as { secret: string; otpauth_url: string };
    expect(totpSetup.otpauth_url).toContain("otpauth://totp/");

    const currentCode = await totpCode(totpSetup.secret, Math.floor(Date.now() / 30_000));
    const enableRes = await h.apiFetch("/api/auth/totp/enable", {
      method: "POST",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: currentCode }),
    });
    expect(enableRes.status).toBe(204);

    // Fresh login requires MFA; other endpoints return 401 mfa_required
    const mfaLogin = await h.apiFetch("/api/auth/login", {
      method: "POST",
      peerIp: "100.64.0.99",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "password123" }),
    });
    expect(mfaLogin.status).toBe(200);
    const mfaBody = (await mfaLogin.json()) as { mfa_required: boolean };
    expect(mfaBody.mfa_required).toBe(true);
    const pendingCookie = extractCookies(mfaLogin);

    const blocked = await h.apiFetch("/api/browsers", { cookie: pendingCookie });
    expect(blocked.status).toBe(401);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("mfa_required");

    const mePending = await h.apiFetch("/api/auth/me", { cookie: pendingCookie });
    expect(mePending.status).toBe(200);
    expect(((await mePending.json()) as { mfa_pending: boolean }).mfa_pending).toBe(true);

    // 5 failed MFA codes revoke the pending session
    for (let i = 0; i < 4; i++) {
      const bad = await h.apiFetch("/api/auth/mfa", {
        method: "POST",
        cookie: pendingCookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "000000" }),
      });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("invalid_code");
    }
    const lockout = await h.apiFetch("/api/auth/mfa", {
      method: "POST",
      cookie: pendingCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "000000" }),
    });
    expect(lockout.status).toBe(401);

    // Login again and complete MFA cleanly
    const mfaLogin2 = await h.apiFetch("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "password123" }),
    });
    const pendingCookie2 = extractCookies(mfaLogin2);
    const okMfa = await h.apiFetch("/api/auth/mfa", {
      method: "POST",
      cookie: pendingCookie2,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: currentCode }),
    });
    expect(okMfa.status).toBe(200);
    expect((await h.apiFetch("/api/browsers", { cookie: pendingCookie2 })).status).toBe(200);

    // RBAC & 404 non-member hiding (also verify data:text/html start_url allowed and file:// / javascript: rejected)
    const badStartUrl = await h.apiFetch("/api/browsers", {
      method: "POST",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "bad-url", config: { start_url: "file:///etc/passwd" } }),
    });
    expect(badStartUrl.status).toBe(400);
    const badJsUrl = await h.apiFetch("/api/browsers", {
      method: "POST",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "bad-js", config: { start_url: "javascript:alert(1)" } }),
    });
    expect(badJsUrl.status).toBe(400);

    const b1 = (
      (await (
        await h.apiFetch("/api/browsers", {
          method: "POST",
          cookie: adminCookie,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "secret-browser",
            config: { start_url: "data:text/html,<body style=margin:0;background:lime><h1>E2E</h1></body>" },
          }),
        })
      ).json()) as { browser: { id: string } }
    ).browser;

    const bob = (
      (await (
        await h.apiFetch("/api/admin/users", {
          method: "POST",
          cookie: adminCookie,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "bob", password: "password123" }),
        })
      ).json()) as { user: { id: string } }
    ).user;

    const bobCookie = extractCookies(
      await h.apiFetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "bob", password: "password123" }),
      }),
    );

    // Non-member sees empty list and 404 (NEVER 403!) on GET /browsers/:id & /files
    const bobList = (await (await h.apiFetch("/api/browsers", { cookie: bobCookie })).json()) as { browsers: unknown[] };
    expect(bobList.browsers).toHaveLength(0);
    expect((await h.apiFetch(`/api/browsers/${b1.id}`, { cookie: bobCookie })).status).toBe(404);
    expect((await h.apiFetch(`/api/browsers/${b1.id}/files`, { cookie: bobCookie })).status).toBe(404);
    // Regular user gets 403 on admin endpoints
    expect((await h.apiFetch("/api/admin/overview", { cookie: bobCookie })).status).toBe(403);

    // Grant viewer -> bob can GET browser (role: "viewer"), gets 403 on /files
    await h.apiFetch(`/api/browsers/${b1.id}/members/${bob.id}`, {
      method: "PUT",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "viewer" }),
    });
    const bobGet = (await (await h.apiFetch(`/api/browsers/${b1.id}`, { cookie: bobCookie })).json()) as {
      browser: { role: string; can_manage: boolean };
    };
    expect(bobGet.browser.role).toBe("viewer");
    expect(bobGet.browser.can_manage).toBe(false);
    expect((await h.apiFetch(`/api/browsers/${b1.id}/files`, { cookie: bobCookie })).status).toBe(403);

    // Admin cannot delete self or last active admin
    const meAdmin = (await (await h.apiFetch("/api/auth/me", { cookie: adminCookie })).json()) as { user: { id: string } };
    expect((await h.apiFetch(`/api/admin/users/${meAdmin.user.id}`, { method: "DELETE", cookie: adminCookie })).status).toBe(400);
    expect(
      (
        await h.apiFetch(`/api/admin/users/${meAdmin.user.id}`, {
          method: "PATCH",
          cookie: adminCookie,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ role: "user" }),
        })
      ).status,
    ).toBe(409);

    // Admin cursor pagination & user grants
    const grantsRes = (await (
      await h.apiFetch(`/api/admin/users/${bob.id}/browsers`, { cookie: adminCookie })
    ).json()) as { grants: Array<{ browser_id: string; role: string }> };
    expect(grantsRes.grants).toEqual([{ browser_id: b1.id, browser_name: "secret-browser", role: "viewer" }]);

    const page1 = (await (await h.apiFetch("/api/admin/users?limit=1", { cookie: adminCookie })).json()) as {
      users: Array<{ id: string }>;
      next_cursor: string | null;
    };
    expect(page1.users).toHaveLength(1);
    expect(page1.next_cursor).toBeTruthy();
    const page2 = (await (
      await h.apiFetch(`/api/admin/users?limit=1&cursor=${encodeURIComponent(page1.next_cursor!)}`, {
        cookie: adminCookie,
      })
    ).json()) as { users: Array<{ id: string }>; next_cursor: string | null };
    expect(page2.users).toHaveLength(1);
    expect(page2.users[0]!.id).not.toBe(page1.users[0]!.id);
    expect(page2.next_cursor).toBeNull();
  });

  it("completes OIDC PKCE + nonce + JWKS verification, auto_register, admin_group, and secret encryption", async () => {
    // Spin up a local mock OIDC IdP with a real RS256 keypair
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "test-kid-1";
    jwk.alg = "RS256";
    jwk.use = "sig";

    let nextClaims: Record<string, unknown> = {};
    let lastNonce = "";
    let lastChallenge = "";
    let lastVerifier = "";

    const idp = http.createServer(async (req, res) => {
      const url = new URL(req.url!, `http://${req.headers.host}`);
      const issuer = `http://${req.headers.host}`;
      if (url.pathname === "/.well-known/openid-configuration") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            userinfo_endpoint: `${issuer}/userinfo`,
            jwks_uri: `${issuer}/jwks`,
          }),
        );
        return;
      }
      if (url.pathname === "/jwks") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        lastVerifier = form.get("code_verifier") ?? "";
        const idToken = await new SignJWT({ ...nextClaims, nonce: lastNonce })
          .setProtectedHeader({ alg: "RS256", kid: "test-kid-1" })
          .setIssuer(issuer)
          .setAudience("browsed-client")
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id_token: idToken, access_token: "mock-access" }));
        return;
      }
      if (url.pathname === "/userinfo") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: "OIDC User" }));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => idp.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((r) => idp.close(() => r())));
    const idpPort = (idp.address() as AddressInfo).port;
    const issuer = `http://127.0.0.1:${idpPort}`;

    const h = await createTestHarness();
    cleanups.push(h.close);

    const adminCookie = extractCookies(
      await h.apiFetch("/api/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: "test-bootstrap-secret", username: "admin", password: "password123" }),
      }),
    );

    // Test discovery endpoint
    const discRes = await h.apiFetch("/api/admin/settings/oidc/test", {
      method: "POST",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ issuer }),
    });
    expect(discRes.status).toBe(200);
    expect(await discRes.json()).toEqual({
      ok: true,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
    });

    // Save OIDC settings (client_secret encrypted at rest, never echoed)
    const patchRes = await h.apiFetch("/api/admin/settings", {
      method: "PATCH",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        oidc: {
          enabled: true,
          issuer,
          client_id: "browsed-client",
          client_secret: "super-secret-value",
          admin_group: "browsed-admins",
          auto_register: false,
        },
      }),
    });
    expect(patchRes.status).toBe(200);
    const saved = (await patchRes.json()) as { oidc: Record<string, unknown> };
    expect(saved.oidc.has_client_secret).toBe(true);
    expect(saved.oidc.client_secret).toBeUndefined();

    // Helper to execute start -> callback
    const runOidcFlow = async (claims: Record<string, unknown>, tamperNonce?: string) => {
      nextClaims = claims;
      const startRes = await h.apiFetch("/api/auth/oidc/start?redirect=/browsers");
      expect(startRes.status).toBe(302);
      const loc = new URL(startRes.headers.get("location")!);
      lastNonce = tamperNonce ?? loc.searchParams.get("nonce")!;
      lastChallenge = loc.searchParams.get("code_challenge")!;
      const state = loc.searchParams.get("state")!;
      const stateCookie = extractCookies(startRes);

      return h.apiFetch(`/api/auth/oidc/callback?code=auth-code-1&state=${encodeURIComponent(state)}`, {
        cookie: stateCookie,
        peerIp: "100.64.1.7",
      });
    };

    // 1. auto_register=false rejects unknown user -> /login?error=forbidden
    const rejected = await runOidcFlow({ sub: "sub-new", email: "new@example.com", preferred_username: "newbie" });
    expect(rejected.status).toBe(302);
    expect(rejected.headers.get("location")).toBe("/login?error=forbidden");
    // Verify PKCE S256 verifier matches challenge
    const expectedChallenge = Buffer.from(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(lastVerifier)),
    ).toString("base64url");
    expect(expectedChallenge).toBe(lastChallenge);

    // 2. Enable auto_register -> provisions user and promotes admin_group
    await h.apiFetch("/api/admin/settings", {
      method: "PATCH",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ oidc: { auto_register: true } }),
    });

    // Wrong nonce fails closed
    const badNonce = await runOidcFlow({ sub: "sub-1", email: "alice@example.com" }, "wrong-nonce");
    expect(badNonce.headers.get("location")).toBe("/login?error=oidc_error");

    // Valid flow with admin_group creates admin user and redirects to /browsers
    const okOidc = await runOidcFlow({
      sub: "sub-1",
      email: "alice@example.com",
      preferred_username: "alice.oidc",
      groups: ["developers", "browsed-admins"],
    });
    expect(okOidc.status).toBe(302);
    expect(okOidc.headers.get("location")).toBe("/browsers");
    const oidcCookie = extractCookies(okOidc);
    const me = (await (await h.apiFetch("/api/auth/me", { cookie: oidcCookie })).json()) as {
      user: { username: string; role: string; oidc_linked: boolean };
    };
    expect(me.user.username).toBe("alice.oidc");
    expect(me.user.role).toBe("admin");
    expect(me.user.oidc_linked).toBe(true);
  });

  it("handles concurrent /api/setup atomically, preserves password whitespace on login, and normalizes X-Forwarded-Proto", async () => {
    const h = await createTestHarness();
    cleanups.push(h.close);

    // Concurrent /api/setup with two distinct usernames -> exactly ONE succeeds (201), other gets 409 setup_done
    const [r1, r2] = await Promise.all([
      h.apiFetch("/api/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: "test-bootstrap-secret", username: "adminA", password: " secret pass " }),
      }),
      h.apiFetch("/api/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: "test-bootstrap-secret", username: "adminB", password: " secret pass " }),
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 409]);

    const winner = r1.status === 201 ? r1 : r2;
    const winnerBody = (await winner.json()) as { user: { username: string } };

    // Password with leading/trailing spaces works on /api/auth/login (not trimmed!)
    // AND uppercase X-Forwarded-Proto: HTTPS sets Secure cookie flag cleanly!
    const loginRes = await h.apiFetch("/api/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-proto": "HTTPS, http",
        "x-forwarded-host": "browsed.internal.test",
      },
      body: JSON.stringify({ username: winnerBody.user.username, password: " secret pass " }),
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.getSetCookie()[0]).toContain("Secure");

    const infoRes = (await (
      await h.apiFetch("/api/info", {
        headers: { "x-forwarded-proto": "HTTPS", "x-forwarded-host": "browsed.internal.test" },
      })
    ).json()) as { public_url: string };
    expect(infoRes.public_url).toBe("https://browsed.internal.test");
  });
});
