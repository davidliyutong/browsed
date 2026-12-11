import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { randomString } from "../src/lib/ids";
import { DockerRuntime, LABEL_BROWSER_ID, LABEL_MANAGED } from "../src/runtime/docker";
import { DEFAULT_BROWSER_CONFIG } from "../src/services/settings";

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
});
