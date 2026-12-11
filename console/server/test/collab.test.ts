import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { SessionHub, type WsHandle } from "../src/collab/hub";
import { WS_CLOSE, type ControlServerMsg } from "../src/types";
import { createTestHarness, extractCookies, MockRfbServer } from "./helpers";

class FakeWs implements WsHandle {
  readyState = 1;
  sent: ControlServerMsg[] = [];
  closedWith: { code?: number; reason?: string } | null = null;

  send(data: string | Uint8Array): void {
    if (typeof data === "string") this.sent.push(JSON.parse(data) as ControlServerMsg);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith = { code, reason };
  }
}

describe("SessionHub unit logic", () => {
  it("auto-grants control to first operator, hands off atomically, and blocks viewer take_control", () => {
    const hub = new SessionHub();
    const w1 = new FakeWs();
    const w2 = new FakeWs();
    const wv = new FakeWs();

    const c1 = hub.joinControl({
      browserId: "b1",
      authSessionId: "s1",
      user: { id: "u1", username: "op1", display_name: null },
      role: "operator",
      isAdmin: false,
      collabMode: "exclusive",
      allowDynamicResize: true,
      ws: w1,
    });
    const c2 = hub.joinControl({
      browserId: "b1",
      authSessionId: "s2",
      user: { id: "u2", username: "op2", display_name: null },
      role: "operator",
      isAdmin: false,
      collabMode: "exclusive",
      allowDynamicResize: true,
      ws: w2,
    });
    const cv = hub.joinControl({
      browserId: "b1",
      authSessionId: "s3",
      user: { id: "u3", username: "viewer", display_name: null },
      role: "viewer",
      isAdmin: false,
      collabMode: "exclusive",
      allowDynamicResize: true,
      ws: wv,
    });

    expect(hub.getPresence("b1").onlineCount).toBe(3);
    expect(hub.getPresence("b1").controller?.username).toBe("op1");

    // Viewer cannot take control
    hub.handleControlMessage("b1", cv.sessionId, JSON.stringify({ type: "take_control" }));
    expect(wv.sent.at(-1)).toMatchObject({ type: "error", code: "forbidden" });
    expect(hub.getPresence("b1").controller?.username).toBe("op1");

    // Operator 2 takes control atomically
    hub.handleControlMessage("b1", c2.sessionId, JSON.stringify({ type: "take_control" }));
    expect(hub.getPresence("b1").controller?.username).toBe("op2");
    const lastState = w1.sent.at(-1);
    expect(lastState).toMatchObject({ type: "state", controller_session_id: c2.sessionId });

    // Operator 2 releases control
    hub.handleControlMessage("b1", c2.sessionId, JSON.stringify({ type: "release_control" }));
    expect(hub.getPresence("b1").controller).toBeNull();

    // Re-claim by Operator 1 then leaveControl clears controller
    hub.handleControlMessage("b1", c1.sessionId, JSON.stringify({ type: "take_control" }));
    expect(hub.getPresence("b1").controller?.username).toBe("op1");
    hub.leaveControl("b1", c1.sessionId);
    expect(hub.getPresence("b1").controller).toBeNull();
  });

  it("immediately marks revoked RFB sessions non-operator before close event fires and prunes empty rooms", () => {
    const hub = new SessionHub();
    const wrfb = new FakeWs();
    const attached = hub.attachRfb({
      browserId: "b-rev",
      authSessionId: "s-rev",
      user: { id: "u-rev", username: "op", display_name: null },
      role: "operator",
      isAdmin: false,
      collabMode: "exclusive",
      allowDynamicResize: true,
      ws: wrfb,
    });
    expect(attached.getLiveSession()).toMatchObject({ role: "operator", isController: true });

    // Downgrade marks live session non-operator immediately (even before async WS close callback runs!)
    hub.updateBrowserUserRole("b-rev", "u-rev", "viewer");
    expect(attached.getLiveSession()).toMatchObject({ role: "viewer", isController: false, allowDynamicResize: false });
    expect(wrfb.closedWith?.code).toBe(WS_CLOSE.PERMISSION_REVOKED);
    expect(hub.getPresence("b-rev")).toEqual({ onlineCount: 0, controller: null, participants: [] });

    // closeAll closes all active rooms cleanly
    const w2 = new FakeWs();
    const attached2 = hub.attachRfb({
      browserId: "b-shutdown",
      authSessionId: "s-2",
      user: { id: "u-2", username: "op2", display_name: null },
      role: "operator",
      isAdmin: true,
      collabMode: "exclusive",
      allowDynamicResize: true,
      ws: w2,
    });
    hub.closeAll("shutdown");
    expect(attached2.getLiveSession()).toMatchObject({ role: "viewer", isController: false });
    expect(w2.closedWith?.code).toBe(1001);
  });
});

describe("Live WebSocket revocation & upgrade guards", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  function waitClose(ws: WebSocket): Promise<number> {
    return new Promise((resolve) => {
      if (ws.readyState === ws.CLOSED) return resolve(1006);
      ws.once("close", (code) => resolve(code));
    });
  }

  function expectUpgradeHttpError(url: string, cookie?: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, cookie ? { headers: { cookie } } : undefined);
      ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.once("open", () => {
        ws.close();
        reject(new Error("expected upgrade rejection, but opened"));
      });
    });
  }

  it("enforces immediate 4001/4003/4004 closes on session revoke, downgrade, removal, disable, and stop", async () => {
    let rfbUri = "";
    const h = await createTestHarness({
      transportUriFor: () => rfbUri,
    });
    let mockRfb: MockRfbServer | null = null;
    cleanups.push(async () => {
      await mockRfb?.close();
      await h.close();
    });

    const setup = await h.apiFetch("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: "test-bootstrap-secret", username: "admin", password: "password123" }),
    });
    const adminCookie = extractCookies(setup);

    const brRes = await h.apiFetch("/api/browsers", {
      method: "POST",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "b-live", auto_start: false }),
    });
    const { browser } = (await brRes.json()) as { browser: { id: string } };

    // Upgrade rejected with 401 when unauthenticated, 409 when stopped
    expect(await expectUpgradeHttpError(`${h.wsBaseUrl}/api/browsers/${browser.id}/ws/control`)).toBe(401);
    expect(await expectUpgradeHttpError(`${h.wsBaseUrl}/api/browsers/${browser.id}/ws/control`, adminCookie)).toBe(409);

    // Start mock RFB server & start browser
    mockRfb = new MockRfbServer({ interact: "dummy123", viewOnly: "dummy456" });
    rfbUri = await mockRfb.listenTcp();
    await h.apiFetch(`/api/browsers/${browser.id}/start`, { method: "POST", cookie: adminCookie });
    // Replace mock server with the browser's actual generated secrets
    const realSecrets = h.runtime.instances.get(browser.id)!.lastBootstrap!;
    await mockRfb.close();
    mockRfb = new MockRfbServer(realSecrets);
    rfbUri = await mockRfb.listenTcp();
    // Restart so transport_uri points to the fresh port
    await h.apiFetch(`/api/browsers/${browser.id}/restart`, { method: "POST", cookie: adminCookie });

    // Create alice (not a member yet -> 404 on upgrade!)
    const uRes = await h.apiFetch("/api/admin/users", {
      method: "POST",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "password123" }),
    });
    const { user: alice } = (await uRes.json()) as { user: { id: string } };
    const login1 = await h.apiFetch("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "password123" }),
    });
    const aliceCookie = extractCookies(login1);

    // Non-member receives 404 (never 403!)
    expect(await expectUpgradeHttpError(`${h.wsBaseUrl}/api/browsers/${browser.id}/ws/control`, aliceCookie)).toBe(404);

    // Grant operator -> connect control + RFB
    await h.apiFetch(`/api/browsers/${browser.id}/members/${alice.id}`, {
      method: "PUT",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "operator" }),
    });

    const ctrlWs = new WebSocket(`${h.wsBaseUrl}/api/browsers/${browser.id}/ws/control`, {
      headers: { cookie: aliceCookie },
    });
    const firstState = JSON.parse(
      (await new Promise<Buffer>((r) => ctrlWs.once("message", (d: Buffer) => r(d)))).toString(),
    ) as ControlServerMsg;
    expect(firstState).toMatchObject({ type: "state", role: "operator" });

    const rfbWs = new WebSocket(`${h.wsBaseUrl}/api/browsers/${browser.id}/ws/rfb`, {
      headers: { cookie: aliceCookie },
    });
    await new Promise<void>((r) => rfbWs.once("open", () => r()));

    // 1. Downgrade operator -> viewer: control lock revoked, control WS receives viewer state, RFB WS closes 4003!
    const rfbCloseP = waitClose(rfbWs);
    const downgradedStateP = new Promise<ControlServerMsg>((r) =>
      ctrlWs.once("message", (d: Buffer) => r(JSON.parse(d.toString()) as ControlServerMsg)),
    );
    await h.apiFetch(`/api/browsers/${browser.id}/members/${alice.id}`, {
      method: "PUT",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "viewer" }),
    });
    expect(await rfbCloseP).toBe(WS_CLOSE.PERMISSION_REVOKED);
    expect(await downgradedStateP).toMatchObject({
      type: "state",
      role: "viewer",
      controller_session_id: null,
    });

    // 2. Remove member -> control WS closes immediately with 4003!
    const ctrlCloseP = waitClose(ctrlWs);
    await h.apiFetch(`/api/browsers/${browser.id}/members/${alice.id}`, {
      method: "DELETE",
      cookie: adminCookie,
    });
    expect(await ctrlCloseP).toBe(WS_CLOSE.PERMISSION_REVOKED);

    // 3. Re-grant, reconnect, then logout -> closes immediately with 4001!
    await h.apiFetch(`/api/browsers/${browser.id}/members/${alice.id}`, {
      method: "PUT",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "operator" }),
    });
    const ctrlWs2 = new WebSocket(`${h.wsBaseUrl}/api/browsers/${browser.id}/ws/control`, {
      headers: { cookie: aliceCookie },
    });
    await new Promise<void>((r) => ctrlWs2.once("message", () => r()));
    const logoutCloseP = waitClose(ctrlWs2);
    await h.apiFetch("/api/auth/logout", { method: "POST", cookie: aliceCookie });
    expect(await logoutCloseP).toBe(WS_CLOSE.SESSION_EXPIRED);

    // 4. Re-login, connect, then admin disables user -> closes immediately with 4003!
    const login2 = await h.apiFetch("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "password123" }),
    });
    const aliceCookie2 = extractCookies(login2);
    const ctrlWs3 = new WebSocket(`${h.wsBaseUrl}/api/browsers/${browser.id}/ws/control`, {
      headers: { cookie: aliceCookie2 },
    });
    await new Promise<void>((r) => ctrlWs3.once("message", () => r()));
    const disableCloseP = waitClose(ctrlWs3);
    await h.apiFetch(`/api/admin/users/${alice.id}`, {
      method: "PATCH",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "disabled" }),
    });
    expect(await disableCloseP).toBe(WS_CLOSE.PERMISSION_REVOKED);

    // 5. Admin connects then stops browser -> closes immediately with 4004!
    const adminWs = new WebSocket(`${h.wsBaseUrl}/api/browsers/${browser.id}/ws/control`, {
      headers: { cookie: adminCookie },
    });
    await new Promise<void>((r) => adminWs.once("message", () => r()));
    const stopCloseP = waitClose(adminWs);
    await h.apiFetch(`/api/browsers/${browser.id}/stop`, { method: "POST", cookie: adminCookie });
    expect(await stopCloseP).toBe(WS_CLOSE.BROWSER_STOPPED);
  });
});
