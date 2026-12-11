import { build as esbuild } from "esbuild";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { randomString } from "../src/lib/ids";
import { DockerRuntime, LABEL_BROWSER_ID, LABEL_MANAGED, RuntimeConfigError } from "../src/runtime/docker";
import { DEFAULT_BROWSER_CONFIG } from "../src/services/settings";

const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type MockContainer = {
  Id: string;
  Name: string;
  Config: { Image: string; Env: string[]; Labels: Record<string, string> };
  HostConfig: Record<string, unknown>;
  State: { Status: string; Running: boolean; ExitCode: number; OOMKilled: boolean; Error: string };
  Mounts?: Array<{ Type: string; Source: string; Destination: string }>;
};

describe("DockerRuntime over Unix socket API", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  function startMockDocker(opts: {
    selfId: string;
    mounts: Array<{ Type: string; Source: string; Destination: string }>;
    failCreate?: () => boolean;
    failStart?: () => boolean;
  }) {
    const dir = join(tmpdir(), `browsed-docker-test-${randomString(8)}`);
    mkdirSync(dir, { recursive: true });
    const dockerSock = join(dir, "docker.sock");
    const socketsDir = join(dir, "sockets");
    const transfersDir = join(dir, "transfers");

    const networks = new Map<string, Record<string, unknown>>();
    const volumes = new Map<string, { Name: string; Labels: Record<string, string> }>();
    const containers = new Map<string, MockContainer>();

    // Register self console container for mount self-inspection
    containers.set(opts.selfId, {
      Id: opts.selfId,
      Name: "/browsed-console",
      Config: { Image: "browsed-console:dev", Env: [], Labels: {} },
      HostConfig: {},
      State: { Status: "running", Running: true, ExitCode: 0, OOMKilled: false, Error: "" },
      Mounts: opts.mounts,
    });

    // Register an unmanaged container and volume to test label guard
    containers.set("unmanaged-c1", {
      Id: "unmanaged-c1",
      Name: "/postgres",
      Config: { Image: "postgres:16", Env: [], Labels: {} },
      HostConfig: {},
      State: { Status: "running", Running: true, ExitCode: 0, OOMKilled: false, Error: "" },
    });
    volumes.set("unmanaged-vol", { Name: "unmanaged-vol", Labels: {} });

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url!, "http://localhost");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const jsonBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      const send = (status: number, data?: unknown) => {
        if (data === undefined) {
          res.writeHead(status).end();
        } else {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(data));
        }
      };

      // Networks
      if (req.method === "GET" && url.pathname.startsWith("/networks/")) {
        const name = decodeURIComponent(url.pathname.slice("/networks/".length));
        const net = networks.get(name);
        return net ? send(200, net) : send(404, { message: "not found" });
      }
      if (req.method === "POST" && url.pathname === "/networks/create") {
        const name = String(jsonBody.Name);
        networks.set(name, jsonBody);
        return send(201, { Id: `net-${name}` });
      }

      // Volumes
      if (req.method === "POST" && url.pathname === "/volumes/create") {
        const name = String(jsonBody.Name);
        volumes.set(name, { Name: name, Labels: (jsonBody.Labels as Record<string, string>) ?? {} });
        return send(201, volumes.get(name));
      }
      if (req.method === "GET" && url.pathname.startsWith("/volumes/")) {
        const name = decodeURIComponent(url.pathname.slice("/volumes/".length));
        const v = volumes.get(name);
        return v ? send(200, v) : send(404, { message: "no such volume" });
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/volumes/")) {
        const name = decodeURIComponent(url.pathname.slice("/volumes/".length));
        volumes.delete(name);
        return send(204);
      }

      // Containers
      if (req.method === "POST" && url.pathname === "/containers/create") {
        if (opts.failCreate?.()) {
          return send(404, { message: "No such image: bad-image:latest" });
        }
        const name = url.searchParams.get("name") ?? `c-${containers.size}`;
        // Simulate real Docker name collision enforcement
        for (const existing of containers.values()) {
          if (existing.Name === `/${name}`) {
            return send(409, { message: `Conflict. The container name "/${name}" is already in use` });
          }
        }
        const id = `cid-${name}-${containers.size}`;
        containers.set(id, {
          Id: id,
          Name: `/${name}`,
          Config: {
            Image: String(jsonBody.Image),
            Env: (jsonBody.Env as string[]) ?? [],
            Labels: (jsonBody.Labels as Record<string, string>) ?? {},
          },
          HostConfig: (jsonBody.HostConfig as Record<string, unknown>) ?? {},
          State: { Status: "created", Running: false, ExitCode: 0, OOMKilled: false, Error: "" },
        });
        return send(201, { Id: id });
      }

      if (req.method === "GET" && url.pathname === "/containers/json") {
        const out = [...containers.values()]
          .filter((c) => c.Config.Labels[LABEL_MANAGED] === "true")
          .map((c) => ({
            Id: c.Id,
            Names: [c.Name],
            State: c.State.Status,
            Labels: c.Config.Labels,
          }));
        return send(200, out);
      }

      const findContainer = (ref: string) =>
        containers.get(ref) ?? [...containers.values()].find((c) => c.Name === `/${ref}`);

      const mInspect = /^\/containers\/([^/]+)\/json$/.exec(url.pathname);
      if (req.method === "GET" && mInspect) {
        const ref = decodeURIComponent(mInspect[1]!);
        const c = findContainer(ref);
        return c ? send(200, c) : send(404, { message: "no such container" });
      }

      const mAction = /^\/containers\/([^/]+)\/(start|stop)$/.exec(url.pathname);
      if (req.method === "POST" && mAction) {
        const ref = decodeURIComponent(mAction[1]!);
        const action = mAction[2]!;
        const c = findContainer(ref);
        if (!c) return send(404, { message: "no such container" });
        if (action === "start") {
          if (opts.failStart?.()) {
            return send(500, { message: "OCI runtime create failed" });
          }
          c.State.Running = true;
          c.State.Status = "running";
        } else {
          c.State.Running = false;
          c.State.Status = "exited";
        }
        return send(204);
      }

      const mDelete = /^\/containers\/([^/]+)$/.exec(url.pathname);
      if (req.method === "DELETE" && mDelete) {
        const ref = decodeURIComponent(mDelete[1]!);
        const c = findContainer(ref);
        if (c) containers.delete(c.Id);
        return send(204);
      }

      send(404, { message: `unhandled ${req.method} ${url.pathname}` });
    });

    return {
      dir,
      dockerSock,
      socketsDir,
      transfersDir,
      networks,
      volumes,
      containers,
      start: () => new Promise<void>((resolve) => server.listen(dockerSock, resolve)),
      close: async () => {
        await new Promise<void>((r) => server.close(() => r()));
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  it("self-inspects host paths, ensures ICC-disabled network, hardens containers, writes 0600 .vncpasswd.init, and refuses unmanaged resources", async () => {
    const mock = startMockDocker({
      selfId: "console-self-123",
      mounts: [
        { Type: "volume", Source: "/var/lib/docker/volumes/socks/_data", Destination: "/tmp/placeholder-socks" },
      ],
    });
    // Patch mounts dynamically to match our temp socketsDir/transfersDir
    mock.containers.get("console-self-123")!.Mounts = [
      { Type: "volume", Source: "/host/docker/vol/socks/_data", Destination: mock.socketsDir },
      { Type: "volume", Source: "/host/docker/vol/xfers/_data", Destination: mock.transfersDir },
    ];
    await mock.start();
    cleanups.push(mock.close);

    const rt = new DockerRuntime({
      dockerSocket: mock.dockerSock,
      socketsDir: mock.socketsDir,
      transfersDir: mock.transfersDir,
      selfContainerId: "console-self-123",
      skipSocketWait: true,
    });

    await rt.init();

    // 1. Auto-discovered host paths from self-inspection
    expect(rt.getResolvedHostPaths()).toEqual({
      socketsHostDir: "/host/docker/vol/socks/_data",
      transfersHostDir: "/host/docker/vol/xfers/_data",
    });

    // 2. Network created with enable_icc="false"
    const net = mock.networks.get("browsed-browser-egress") as { Options: Record<string, string> };
    expect(net).toBeDefined();
    expect(net.Options["com.docker.network.bridge.enable_icc"]).toBe("false");

    // 3. Create browser container & verify labels, hardening, mounts, and env
    const handle = await rt.create({
      id: "br1234567890abcd",
      name: "dev-chrome",
      kind: "chromium",
      image: "browsed-browser-chromium:dev",
      config: { ...DEFAULT_BROWSER_CONFIG, width: 1600, height: 900, memory_mb: 1024, cpu_cores: 1.5, shm_mb: 512 },
    });

    const created = mock.containers.get(handle.runtimeRef)!;
    expect(created.Config.Labels[LABEL_MANAGED]).toBe("true");
    expect(created.Config.Labels[LABEL_BROWSER_ID]).toBe("br1234567890abcd");
    expect(created.HostConfig).toMatchObject({
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      Memory: 1024 * 1024 * 1024,
      NanoCpus: 1_500_000_000,
      ShmSize: 512 * 1024 * 1024,
      PidsLimit: 512,
      NetworkMode: "browsed-browser-egress",
      Binds: [
        "/host/docker/vol/socks/_data/br1234567890abcd:/run/vnc",
        "/host/docker/vol/xfers/_data/br1234567890abcd:/data/files",
        "browsed-profile-br1234567890abcd:/data/profile",
      ],
    });
    expect(created.Config.Env).toContain("BROWSER_WIDTH=1600");
    expect(created.Config.Env).toContain("BROWSER_HEIGHT=900");
    expect(created.Config.Env).toContain("CHROMIUM_SANDBOX=false");
    // VNC passwords must NEVER appear in container env!
    expect(created.Config.Env.some((e) => e.toLowerCase().includes("vnc") || e.toLowerCase().includes("pass"))).toBe(
      false,
    );

    // 4. Start writes 0600 2-line .vncpasswd.init
    await rt.start(handle, { interact: "AbCd1234", viewOnly: "XyZw5678" });
    const initFile = join(mock.socketsDir, "br1234567890abcd", ".vncpasswd.init");
    expect(readFileSync(initFile, "utf8")).toBe("AbCd1234\nXyZw5678\n");
    expect(statSync(initFile).mode & 0o777).toBe(0o600);

    // 5. Reconcile syncs running state and detects orphans
    const rec = await rt.reconcile([
      {
        id: "br1234567890abcd",
        status: "stopped",
        runtime_ref: handle.runtimeRef,
        transport_uri: handle.transportUri,
        volume_name: handle.volumeName,
      },
    ]);
    expect(rec.updates).toEqual([
      {
        browserId: "br1234567890abcd",
        status: "running",
        runtimeRef: handle.runtimeRef,
        lastError: null,
      },
    ]);

    // 6. Security invariant: refuse operations on unmanaged containers & volumes!
    await expect(
      rt.stop({
        browserId: "br1234567890abcd",
        runtimeRef: "unmanaged-c1",
        transportUri: "",
        volumeName: "unmanaged-vol",
      }),
    ).rejects.toThrow(/unmanaged container/);

    await expect(
      rt.remove(
        {
          browserId: "br1234567890abcd",
          runtimeRef: handle.runtimeRef,
          transportUri: "",
          volumeName: "unmanaged-vol",
        },
        { deleteData: true },
      ),
    ).rejects.toThrow(/unmanaged volume/);
  });

  it("rolls back volume/dirs on create failure, rolls back container on start failure, and reconciles disappeared containers", async () => {
    let shouldFailCreate = true;
    let shouldFailStart = false;
    const mock = startMockDocker({
      selfId: "console-self-456",
      mounts: [],
      failCreate: () => shouldFailCreate,
      failStart: () => shouldFailStart,
    });
    await mock.start();
    cleanups.push(mock.close);

    const rt = new DockerRuntime({
      dockerSocket: mock.dockerSock,
      socketsDir: mock.socketsDir,
      transfersDir: mock.transfersDir,
      selfContainerId: "console-self-456",
      skipSocketWait: true,
    });
    await rt.init();

    // 1. Container creation failure rolls back volume and socket/transfer dirs
    await expect(
      rt.create({
        id: "failcreate123456",
        name: "bad-img",
        kind: "chromium",
        image: "bad-image:latest",
        config: DEFAULT_BROWSER_CONFIG,
      }),
    ).rejects.toThrow(/No such image/);
    expect(mock.volumes.has("browsed-profile-failcreate123456")).toBe(false);
    expect(existsSync(join(mock.socketsDir, "failcreate123456"))).toBe(false);
    expect(existsSync(join(mock.transfersDir, "failcreate123456"))).toBe(false);

    // 2. Recreate-then-start failure rolls back newly created container & .vncpasswd.init so next start succeeds!
    shouldFailCreate = false;
    const spec1 = {
      id: "rollbackstart123",
      name: "roll-box",
      kind: "chromium" as const,
      image: "browsed-browser-chromium:v1",
      config: DEFAULT_BROWSER_CONFIG,
    };
    const handle = await rt.create(spec1);

    shouldFailStart = true;
    const spec2 = { ...spec1, image: "browsed-browser-chromium:v2" };
    await expect(rt.start(handle, { interact: "AaBb1122", viewOnly: "CcDd3344" }, spec2)).rejects.toThrow(
      /OCI runtime create failed/,
    );
    expect(existsSync(join(mock.socketsDir, spec1.id, ".vncpasswd.init"))).toBe(false);
    // Container was rolled back so retrying with a good start does NOT hit 409 name collision!
    shouldFailStart = false;
    const started = await rt.start(handle, { interact: "AaBb1122", viewOnly: "CcDd3344" }, spec2);
    expect(mock.containers.get(started.runtimeRef)?.State.Running).toBe(true);

    // 3. Reconcile clears stale runtimeRef when containers disappear (both running and stopped records)
    mock.containers.delete(started.runtimeRef);
    const rec = await rt.reconcile([
      {
        id: spec1.id,
        status: "running",
        runtime_ref: started.runtimeRef,
        transport_uri: started.transportUri,
        volume_name: started.volumeName,
      },
      {
        id: "stoppedgone12345",
        status: "stopped",
        runtime_ref: "stale-cid-gone",
        transport_uri: "unix:///tmp/stale.sock",
        volume_name: "browsed-profile-stoppedgone12345",
      },
    ]);
    expect(rec.updates).toEqual([
      {
        browserId: spec1.id,
        status: "stopped",
        runtimeRef: null,
        lastError: "container missing on startup",
      },
      {
        browserId: "stoppedgone12345",
        status: "stopped",
        runtimeRef: null,
        lastError: undefined,
      },
    ]);

    // 4. remove() cleans up volume and dirs cleanly
    await rt.remove(started, { deleteData: true });
    expect(mock.volumes.has(started.volumeName)).toBe(false);
    expect(existsSync(join(mock.socketsDir, spec1.id))).toBe(false);
    expect(existsSync(join(mock.transfersDir, spec1.id))).toBe(false);
  });

  it("validates CHROMIUM_SECCOMP_PROFILE strictly and applies seccomp=<json> + CHROMIUM_SANDBOX=true", async () => {
    const mock = startMockDocker({
      selfId: "console-seccomp-1",
      mounts: [],
    });
    await mock.start();
    cleanups.push(mock.close);

    // 1. Missing CHROMIUM_SECCOMP_PROFILE throws RuntimeConfigError mentioning container path
    const rtMissing = new DockerRuntime({
      dockerSocket: mock.dockerSock,
      socketsDir: mock.socketsDir,
      transfersDir: mock.transfersDir,
      seccompProfilePath: join(mock.dir, "does-not-exist.json"),
      selfContainerId: "console-seccomp-1",
      skipSocketWait: true,
    });
    const missingErr = await rtMissing.init().catch((e: unknown) => e);
    expect(missingErr).toBeInstanceOf(RuntimeConfigError);
    expect((missingErr as Error).message).toMatch(/CHROMIUM_SECCOMP_PROFILE/);
    expect((missingErr as Error).message).toMatch(/console container/i);
    expect((missingErr as Error).message).toMatch(/container path/i);

    // 2. Invalid JSON CHROMIUM_SECCOMP_PROFILE throws RuntimeConfigError
    const badJsonPath = join(mock.dir, "bad-seccomp.json");
    writeFileSync(badJsonPath, "{not-valid-json", "utf8");
    const rtBadJson = new DockerRuntime({
      dockerSocket: mock.dockerSock,
      socketsDir: mock.socketsDir,
      transfersDir: mock.transfersDir,
      seccompProfilePath: badJsonPath,
      selfContainerId: "console-seccomp-1",
      skipSocketWait: true,
    });
    const badJsonErr = await rtBadJson.init().catch((e: unknown) => e);
    expect(badJsonErr).toBeInstanceOf(RuntimeConfigError);
    expect((badJsonErr as Error).message).toMatch(/valid JSON/i);

    // 3. Non-object JSON CHROMIUM_SECCOMP_PROFILE throws RuntimeConfigError
    const arrayJsonPath = join(mock.dir, "array-seccomp.json");
    writeFileSync(arrayJsonPath, "[]", "utf8");
    const rtArrayJson = new DockerRuntime({
      dockerSocket: mock.dockerSock,
      socketsDir: mock.socketsDir,
      transfersDir: mock.transfersDir,
      seccompProfilePath: arrayJsonPath,
      selfContainerId: "console-seccomp-1",
      skipSocketWait: true,
    });
    await expect(rtArrayJson.init()).rejects.toBeInstanceOf(RuntimeConfigError);

    // 4. Valid JSON CHROMIUM_SECCOMP_PROFILE loads and sets seccomp=<json> + CHROMIUM_SANDBOX=true
    const profileObj = { defaultAction: "SCMP_ACT_ERRNO", syscalls: [{ names: ["clone"], action: "SCMP_ACT_ALLOW" }] };
    const validPath = join(mock.dir, "valid-seccomp.json");
    writeFileSync(validPath, JSON.stringify(profileObj, null, 2), "utf8");

    const rtValid = new DockerRuntime({
      dockerSocket: mock.dockerSock,
      socketsDir: mock.socketsDir,
      transfersDir: mock.transfersDir,
      seccompProfilePath: validPath,
      selfContainerId: "console-seccomp-1",
      skipSocketWait: true,
    });
    await rtValid.init();

    const handle = await rtValid.create({
      id: "seccomp123456789",
      name: "sandboxed-chrome",
      kind: "chromium",
      image: "browsed-browser-chromium:dev",
      config: DEFAULT_BROWSER_CONFIG,
    });
    const created = mock.containers.get(handle.runtimeRef)!;
    expect(created.HostConfig.SecurityOpt).toEqual([
      "no-new-privileges:true",
      `seccomp=${JSON.stringify(profileObj)}`,
    ]);
    expect(created.Config.Env).toContain("CHROMIUM_SANDBOX=true");
  });

  it("fails closed on startup in bundled server.mjs when CHROMIUM_SECCOMP_PROFILE or Docker init fails, and defaults TRUST_PROXY in UDS mode", async () => {
    const dir = join(tmpdir(), `browsed-node-test-${randomString(8)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    const bundlePath = join(dir, "server.mjs");
    await esbuild({
      entryPoints: [resolve(SERVER_ROOT, "src/node.ts")],
      outfile: bundlePath,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      minify: false,
      external: ["bufferutil", "utf-8-validate"],
      banner: {
        js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
      },
      logLevel: "silent",
    });

    const runExpectExit = (envOverrides: Record<string, string>) =>
      new Promise<{ code: number | null; stderr: string }>((resolveResult, rejectResult) => {
        const child = spawn(process.execPath, [bundlePath], {
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            ...envOverrides,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          rejectResult(new Error(`server process did not exit promptly; stderr=${stderr}`));
        }, 5_000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolveResult({ code, stderr });
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          rejectResult(err);
        });
      });

    // 1. Missing CHROMIUM_SECCOMP_PROFILE in UDS mode exits non-zero and NEVER creates LISTEN_SOCKET
    const missingSeccompSock = join(dir, "missing-seccomp.sock");
    const res1 = await runExpectExit({
      DATA_DIR: join(dir, "data1"),
      SOCKETS_DIR: join(dir, "socks1"),
      TRANSFERS_DIR: join(dir, "xfers1"),
      LISTEN_SOCKET: missingSeccompSock,
      CHROMIUM_SECCOMP_PROFILE: "/nonexistent/seccomp.json",
    });
    expect(res1.code).not.toBe(0);
    expect(res1.stderr).toMatch(/CHROMIUM_SECCOMP_PROFILE/);
    expect(res1.stderr).toMatch(/console container/i);
    expect(existsSync(missingSeccompSock)).toBe(false);

    // 2. Unreachable DOCKER_SOCKET in UDS mode also exits non-zero and NEVER creates LISTEN_SOCKET
    const missingDockerSock = join(dir, "missing-docker.sock");
    const res2 = await runExpectExit({
      DATA_DIR: join(dir, "data2"),
      SOCKETS_DIR: join(dir, "socks2"),
      TRANSFERS_DIR: join(dir, "xfers2"),
      LISTEN_SOCKET: missingDockerSock,
      DOCKER_SOCKET: join(dir, "nonexistent-docker.sock"),
    });
    expect(res2.code).not.toBe(0);
    expect(existsSync(missingDockerSock)).toBe(false);

    // 3. Missing CHROMIUM_SECCOMP_PROFILE in TCP mode is STILL fatal even with ALLOW_UNAVAILABLE_RUNTIME=1
    const res3 = await runExpectExit({
      DATA_DIR: join(dir, "data3"),
      SOCKETS_DIR: join(dir, "socks3"),
      TRANSFERS_DIR: join(dir, "xfers3"),
      LISTEN_HOST: "127.0.0.1",
      PORT: "0",
      ALLOW_UNAVAILABLE_RUNTIME: "1",
      CHROMIUM_SECCOMP_PROFILE: "/nonexistent/seccomp.json",
    });
    expect(res3.code).not.toBe(0);
    expect(res3.stderr).toMatch(/CHROMIUM_SECCOMP_PROFILE/);

    // 4. UDS mode defaults TRUST_PROXY=true and allows explicit TRUST_PROXY=false
    const httpGetUds = (socketPath: string, path: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
        const req = http.get({ socketPath, path, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
          res.on("error", rejectReq);
        });
        req.on("error", rejectReq);
      });

    const startUdsServer = async (socketPath: string, extraEnv: Record<string, string>) => {
      const child: ChildProcess = spawn(process.execPath, [bundlePath], {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          DATA_DIR: join(dir, `data-${randomString(6)}`),
          SOCKETS_DIR: join(dir, `socks-${randomString(6)}`),
          TRANSFERS_DIR: join(dir, `xfers-${randomString(6)}`),
          LISTEN_SOCKET: socketPath,
          RUNTIME_TYPE: "mock",
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stop = async () => {
        if (child.exitCode === null) {
          child.kill("SIGTERM");
          await new Promise<void>((r) => {
            const t = setTimeout(() => {
              child.kill("SIGKILL");
              r();
            }, 3_000);
            child.once("exit", () => {
              clearTimeout(t);
              r();
            });
          });
        }
      };
      cleanups.push(stop);

      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          throw new Error(`server exited unexpectedly with code ${child.exitCode}`);
        }
        if (existsSync(socketPath)) {
          try {
            const health = await httpGetUds(socketPath, "/api/health");
            if (health.status === 200) return { stop };
          } catch {
            // keep polling until socket accepts
          }
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("timed out waiting for UDS server health");
    };

    const udsDefaultSock = join(dir, "uds-default.sock");
    const srvDefault = await startUdsServer(udsDefaultSock, {});
    const infoDefault = await httpGetUds(udsDefaultSock, "/api/info", {
      Host: "unix",
      "X-Forwarded-Proto": "https",
      "X-Forwarded-Host": "browsed.uds.example",
    });
    expect(infoDefault.status).toBe(200);
    expect((JSON.parse(infoDefault.body) as { public_url: string }).public_url).toBe("https://browsed.uds.example");
    await srvDefault.stop();

    const udsDisabledSock = join(dir, "uds-disabled.sock");
    const srvDisabled = await startUdsServer(udsDisabledSock, { TRUST_PROXY: "false" });
    const infoDisabled = await httpGetUds(udsDisabledSock, "/api/info", {
      Host: "unix",
      "X-Forwarded-Proto": "https",
      "X-Forwarded-Host": "browsed.uds.example",
    });
    expect(infoDisabled.status).toBe(200);
    expect((JSON.parse(infoDisabled.body) as { public_url: string }).public_url).toBe("http://unix");
    await srvDisabled.stop();
  });
});
