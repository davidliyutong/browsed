import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTestHarness, extractCookies } from "./helpers";

describe("File Transfer security (symlink escape, O_NOFOLLOW, filename rules, quota, RBAC)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it("enforces upload/download/delete, security headers, symlink rejection, traversal defense, and quota 413", async () => {
    const h = await createTestHarness();
    cleanups.push(h.close);

    const adminCookie = extractCookies(
      await h.apiFetch("/api/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: "test-bootstrap-secret", username: "admin", password: "password123" }),
      }),
    );

    // Create browser with 1 MiB transfer quota
    const { browser } = (await (
      await h.apiFetch("/api/browsers", {
        method: "POST",
        cookie: adminCookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "xfer-box", config: { transfer_quota_mb: 1 } }),
      })
    ).json()) as { browser: { id: string } };

    // Create operator, viewer, and outsider users
    const mk = async (username: string, role?: "operator" | "viewer") => {
      const { user } = (await (
        await h.apiFetch("/api/admin/users", {
          method: "POST",
          cookie: adminCookie,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username, password: "password123" }),
        })
      ).json()) as { user: { id: string } };
      if (role) {
        await h.apiFetch(`/api/browsers/${browser.id}/members/${user.id}`, {
          method: "PUT",
          cookie: adminCookie,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ role }),
        });
      }
      return extractCookies(
        await h.apiFetch("/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username, password: "password123" }),
        }),
      );
    };

    const opCookie = await mk("op-xfer", "operator");
    const viewerCookie = await mk("viewer-xfer", "viewer");
    const outsiderCookie = await mk("outsider-xfer");

    // RBAC checks
    expect((await h.apiFetch(`/api/browsers/${browser.id}/files`, { cookie: outsiderCookie })).status).toBe(404);
    expect((await h.apiFetch(`/api/browsers/${browser.id}/files`, { cookie: viewerCookie })).status).toBe(403);

    // Upload a valid file to uploads/
    const payload = Buffer.from("hello remote browser world\n", "utf8");
    const putRes = await h.apiFetch(`/api/browsers/${browser.id}/files/uploads/hello.txt`, {
      method: "PUT",
      cookie: opCookie,
      headers: { "content-type": "application/octet-stream" },
      body: payload,
    });
    expect(putRes.status).toBe(201);
    expect(((await putRes.json()) as { file: Record<string, unknown> }).file).toMatchObject({
      name: "hello.txt",
      area: "uploads",
      size: payload.length,
    });

    // PUT into downloads/ is rejected (uploads only)
    const putDownloads = await h.apiFetch(`/api/browsers/${browser.id}/files/downloads/nope.txt`, {
      method: "PUT",
      cookie: opCookie,
      body: payload,
    });
    expect(putDownloads.status).toBe(400);

    // Download verifies security headers
    const dlRes = await h.apiFetch(`/api/browsers/${browser.id}/files/uploads/hello.txt`, { cookie: opCookie });
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-disposition")).toContain('attachment; filename="hello.txt"');
    expect(dlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(dlRes.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(Buffer.from(await dlRes.arrayBuffer()).equals(payload)).toBe(true);

    // Plant a legitimate file AND a malicious symlink -> /etc/passwd in downloads/
    const dlDir = join(h.runtime.transfersDir, browser.id, "downloads");
    const ulDir = join(h.runtime.transfersDir, browser.id, "uploads");
    writeFileSync(join(dlDir, "report.pdf"), "pdf-bytes");
    symlinkSync("/etc/passwd", join(dlDir, "evil-link"));
    symlinkSync("/etc/passwd", join(ulDir, "evil-upload-link"));
    mkdirSync(join(dlDir, "subdir"));

    // Listing ONLY returns regular files (never symlinks or subdirs!)
    const listJson = (await (await h.apiFetch(`/api/browsers/${browser.id}/files`, { cookie: opCookie })).json()) as {
      files: Array<{ name: string; area: string }>;
      used_bytes: number;
      quota_bytes: number;
    };
    expect(listJson.files.map((f) => `${f.area}/${f.name}`).sort()).toEqual([
      "downloads/report.pdf",
      "uploads/hello.txt",
    ]);
    expect(listJson.quota_bytes).toBe(1024 * 1024);

    // Symlink download, symlink delete, symlink overwrite, and subdir download ALL rejected with 403!
    expect((await h.apiFetch(`/api/browsers/${browser.id}/files/downloads/evil-link`, { cookie: opCookie })).status).toBe(
      403,
    );
    expect(
      (await h.apiFetch(`/api/browsers/${browser.id}/files/downloads/evil-link`, { method: "DELETE", cookie: opCookie }))
        .status,
    ).toBe(403);
    expect(
      (
        await h.apiFetch(`/api/browsers/${browser.id}/files/uploads/evil-upload-link`, {
          method: "PUT",
          cookie: opCookie,
          body: Buffer.from("pwn"),
        })
      ).status,
    ).toBe(403);
    expect((await h.apiFetch(`/api/browsers/${browser.id}/files/downloads/subdir`, { cookie: opCookie })).status).toBe(
      403,
    );

    // Path traversal / bad filenames rejected with 400 (or 404 for dot-segments normalized by URL parser, never 200)
    for (const badName of ["..%2fetc%2fpasswd", "a%2fb", "foo%5cbar", "bad%00name", "bad%0aname"]) {
      const res = await h.apiFetch(`/api/browsers/${browser.id}/files/downloads/${badName}`, { cookie: opCookie });
      expect(res.status, `badName=${badName}`).toBe(400);
    }
    for (const dotName of ["%2e%2e", "%2e"]) {
      const res = await h.apiFetch(`/api/browsers/${browser.id}/files/downloads/${dotName}`, { cookie: opCookie });
      expect([400, 404], `dotName=${dotName}`).toContain(res.status);
    }
    // Direct store-level validation rejects bare '.' and '..' with 400 even without URL normalization
    const store = h.runtime.files({
      browserId: browser.id,
      runtimeRef: "",
      transportUri: "",
      volumeName: "",
    });
    await expect(store.openRead("downloads", ".")).rejects.toMatchObject({ status: 400, code: "bad_request" });
    await expect(store.openRead("downloads", "..")).rejects.toMatchObject({ status: 400, code: "bad_request" });

    // Quota enforcement (1 MiB): uploading 1.2 MiB fails with 413 and leaves no temp file
    const huge = Buffer.alloc(1_200_000, 0x41);
    const overQuota = await h.apiFetch(`/api/browsers/${browser.id}/files/uploads/huge.bin`, {
      method: "PUT",
      cookie: opCookie,
      body: huge,
    });
    expect(overQuota.status).toBe(413);
    expect(((await overQuota.json()) as { error: { code: string } }).error.code).toBe("payload_too_large");
    expect(readdirSync(ulDir).some((n) => n.startsWith(".browsed-upload-"))).toBe(false);

    // FIFO (named pipe) inside downloads/ is skipped in listing and rejected with 403 without blocking!
    const fifoPath = join(dlDir, "hang.fifo");
    execFileSync("mkfifo", [fifoPath]);
    expect((await h.apiFetch(`/api/browsers/${browser.id}/files/downloads/hang.fifo`, { cookie: opCookie })).status).toBe(
      403,
    );
    expect(
      (await h.apiFetch(`/api/browsers/${browser.id}/files/downloads/hang.fifo`, { method: "DELETE", cookie: opCookie }))
        .status,
    ).toBe(403);

    // Streaming upload without Content-Length exceeding quota is aborted with 413 and cleans temp files
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 20; i++) controller.enqueue(new Uint8Array(64 * 1024));
        controller.close();
      },
    });
    await expect(
      store.writeUpload("streamed-big.bin", chunkedStream, { quotaBytes: 1024 * 1024 }),
    ).rejects.toMatchObject({ status: 413, code: "payload_too_large" });
    expect(readdirSync(ulDir).some((n) => n.startsWith(".browsed-upload-"))).toBe(false);

    // Delete regular file succeeds (204)
    expect(
      (await h.apiFetch(`/api/browsers/${browser.id}/files/downloads/report.pdf`, { method: "DELETE", cookie: opCookie }))
        .status,
    ).toBe(204);

    // Replacing downloads/ directory itself with a symlink to /etc is rejected with 403!
    rmSync(dlDir, { recursive: true, force: true });
    symlinkSync("/etc", dlDir);
    expect((await h.apiFetch(`/api/browsers/${browser.id}/files/downloads/passwd`, { cookie: opCookie })).status).toBe(
      403,
    );

    // Disabling files_enabled returns 403 files_disabled
    await h.apiFetch(`/api/browsers/${browser.id}`, {
      method: "PATCH",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ files_enabled: false }),
    });
    const disabledRes = await h.apiFetch(`/api/browsers/${browser.id}/files`, { cookie: opCookie });
    expect(disabledRes.status).toBe(403);
    expect(((await disabledRes.json()) as { error: { code: string } }).error.code).toBe("files_disabled");
  });

  it("handles aborted upload temp cleanup, concurrent upload quota races, and edge-case filenames (spaces, UTF-8 bytes, NFD/NFC)", async () => {
    const h = await createTestHarness();
    cleanups.push(h.close);

    const adminCookie = extractCookies(
      await h.apiFetch("/api/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: "test-bootstrap-secret", username: "admin", password: "password123" }),
      }),
    );
    const { browser } = (await (
      await h.apiFetch("/api/browsers", {
        method: "POST",
        cookie: adminCookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "race-box", config: { transfer_quota_mb: 1 } }),
      })
    ).json()) as { browser: { id: string } };

    const store = h.runtime.files({ browserId: browser.id, runtimeRef: "", transportUri: "", volumeName: "" });
    const dlDir = join(h.runtime.transfersDir, browser.id, "downloads");
    const ulDir = join(h.runtime.transfersDir, browser.id, "uploads");

    // 1. Aborted streaming upload cleans up its temp file completely
    const failingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024));
        controller.error(new Error("client aborted connection"));
      },
    });
    await expect(store.writeUpload("aborted.bin", failingStream, { quotaBytes: 1024 * 1024 })).rejects.toThrow(
      /client aborted/,
    );
    expect(readdirSync(ulDir).some((n) => n.startsWith(".browsed-upload-"))).toBe(false);

    // 2. Edge-case filenames: leading/trailing spaces, whitespace-only, UTF-8 > 255 bytes, BiDi override rejected
    for (const bad of [" trailing.txt", "trailing.txt ", "   ", `${"汉".repeat(90)}.txt`, "evil\u202etxt.exe"]) {
      await expect(store.writeUpload(bad, new Uint8Array([1]), { quotaBytes: 1024 * 1024 })).rejects.toMatchObject({
        status: 400,
        code: "bad_request",
      });
    }

    // 3. Unicode normalization: upload NFD normalizes to NFC; pre-existing Linux NFD file in downloads/ stays readable & deletable
    const nfdName = "cafe\u0301.txt";
    const nfcName = "caf\u00e9.txt";
    const uploaded = await store.writeUpload(nfdName, new TextEncoder().encode("coffee"), { quotaBytes: 1024 * 1024 });
    expect(uploaded.name).toBe(nfcName);

    writeFileSync(join(dlDir, nfdName), "nfd-downloaded-by-chromium");
    const opened = await store.openRead("downloads", nfdName);
    await opened.fh.close();
    expect(opened.size).toBe("nfd-downloaded-by-chromium".length);
    await store.remove("downloads", nfdName);
    expect(readdirSync(dlDir)).not.toContain(nfdName);
    await store.remove("uploads", nfcName);

    // 4. Quota race safety: two concurrent 700 KiB uploads against a 1 MiB quota -> at most ONE succeeds!
    const makeSlowStream = (bytes: number) =>
      new ReadableStream<Uint8Array>({
        async start(controller) {
          const chunk = new Uint8Array(70 * 1024);
          for (let i = 0; i < Math.floor(bytes / chunk.byteLength); i++) {
            controller.enqueue(chunk);
            await new Promise((r) => setTimeout(r, 5));
          }
          controller.close();
        },
      });

    const quota = 1024 * 1024;
    const results = await Promise.allSettled([
      store.writeUpload("race-a.bin", makeSlowStream(700 * 1024), { quotaBytes: quota }),
      store.writeUpload("race-b.bin", makeSlowStream(700 * 1024), { quotaBytes: quota }),
    ]);
    const okCount = results.filter((r) => r.status === "fulfilled").length;
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(okCount).toBe(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ status: 413, code: "payload_too_large" });
    expect((await store.list()).usedBytes).toBeLessThanOrEqual(quota);
    expect(readdirSync(ulDir).some((n) => n.startsWith(".browsed-upload-"))).toBe(false);
  });
});
