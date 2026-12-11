// Docker Engine API runtime over Unix domain socket (/var/run/docker.sock) with zero Docker CLI dependency.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import { join, resolve, sep } from "node:path";
import { runtimeError } from "../lib/errors";
import type { BrowserStatus } from "../types";
import { LocalBrowserFileStore } from "./files";
import { defaultBrowserKinds } from "./kinds";
import type {
  BootstrapSecrets,
  BrowserFileStore,
  BrowserRecord,
  BrowserRuntime,
  BrowserSpec,
  ReconcileResult,
  ReconcileUpdate,
  RuntimeHandle,
  RuntimeStatus,
} from "./types";

export const LABEL_MANAGED = "browsed.managed";
export const LABEL_BROWSER_ID = "browsed.browser_id";
export const LABEL_BROWSER_NAME = "browsed.browser_name";
export const LABEL_BROWSER_KIND = "browsed.browser_kind";
export const LABEL_SPEC_HASH = "browsed.spec_hash";

/** Fatal runtime configuration error (e.g. unreadable or invalid CHROMIUM_SECCOMP_PROFILE). */
export class RuntimeConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RuntimeConfigError";
  }
}

export type DockerRuntimeOptions = {
  dockerSocket?: string;
  socketsDir: string;
  transfersDir: string;
  socketsHostDir?: string;
  transfersHostDir?: string;
  browserNetwork?: string;
  seccompProfilePath?: string;
  selfContainerId?: string;
  startTimeoutMs?: number;
  /** Skip waiting for vnc.sock in unit tests where no real Xvnc process runs. */
  skipSocketWait?: boolean;
};

type DockerResponse<T = unknown> = {
  status: number;
  raw: string;
  json: T | null;
};

type DockerContainerInspect = {
  Id: string;
  Name?: string;
  Config?: {
    Image?: string;
    Labels?: Record<string, string> | null;
  };
  State?: {
    Status?: string;
    Running?: boolean;
    ExitCode?: number;
    OOMKilled?: boolean;
    Error?: string;
  };
  Mounts?: Array<{
    Type?: string;
    Name?: string;
    Source?: string;
    Destination?: string;
  }>;
};

type DockerContainerSummary = {
  Id: string;
  Names?: string[];
  State?: string;
  Status?: string;
  Labels?: Record<string, string> | null;
};

type DockerVolumeInspect = {
  Name: string;
  Labels?: Record<string, string> | null;
};

const DOCKER_REQUEST_TIMEOUT_MS = 30_000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function safeChildDir(root: string, id: string): string {
  if (!id || id === "." || id === ".." || /[/\\\u0000]/.test(id)) {
    throw runtimeError(`invalid browser id for directory path: ${id}`);
  }
  const child = resolve(root, id);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!child.startsWith(prefix)) {
    throw runtimeError(`browser directory escapes root: ${id}`);
  }
  return child;
}

function containerNameFor(browserId: string): string {
  return `browsed-browser-${browserId}`;
}

function specHash(spec: BrowserSpec, hasSeccomp: boolean): string {
  const payload = JSON.stringify({
    image: spec.image,
    kind: spec.kind,
    config: {
      width: spec.config.width,
      height: spec.config.height,
      memory_mb: spec.config.memory_mb,
      cpu_cores: spec.config.cpu_cores,
      shm_mb: spec.config.shm_mb,
      start_url: spec.config.start_url,
      timezone: spec.config.timezone,
      locale: spec.config.locale,
    },
    hasSeccomp,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export class DockerRuntime implements BrowserRuntime {
  readonly type = "docker" as const;

  private readonly dockerSocket: string;
  private readonly socketsDir: string;
  private readonly transfersDir: string;
  private hostSocketsDir: string;
  private hostTransfersDir: string;
  private readonly explicitSocketsHostDir?: string;
  private readonly explicitTransfersHostDir?: string;
  private readonly browserNetwork: string;
  private readonly seccompProfilePath?: string;
  private readonly selfContainerId: string;
  private readonly startTimeoutMs: number;
  private readonly skipSocketWait: boolean;
  private seccompProfileJson: string | null = null;

  constructor(opts: DockerRuntimeOptions) {
    this.dockerSocket = opts.dockerSocket ?? process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
    this.socketsDir = resolve(opts.socketsDir);
    this.transfersDir = resolve(opts.transfersDir);
    this.explicitSocketsHostDir = opts.socketsHostDir || undefined;
    this.explicitTransfersHostDir = opts.transfersHostDir || undefined;
    this.hostSocketsDir = this.explicitSocketsHostDir ? resolve(this.explicitSocketsHostDir) : this.socketsDir;
    this.hostTransfersDir = this.explicitTransfersHostDir ? resolve(this.explicitTransfersHostDir) : this.transfersDir;
    this.browserNetwork = opts.browserNetwork ?? process.env.DOCKER_BROWSER_NETWORK ?? "browsed-browser-egress";
    this.seccompProfilePath = opts.seccompProfilePath?.trim() || undefined;
    this.selfContainerId = opts.selfContainerId ?? process.env.HOSTNAME ?? os.hostname();
    this.startTimeoutMs = opts.startTimeoutMs ?? 15_000;
    this.skipSocketWait = opts.skipSocketWait ?? false;
  }

  /** Resolved host backing paths (exposed for observability & tests). */
  getResolvedHostPaths(): { socketsHostDir: string; transfersHostDir: string } {
    return {
      socketsHostDir: this.hostSocketsDir,
      transfersHostDir: this.hostTransfersDir,
    };
  }

  private request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = DOCKER_REQUEST_TIMEOUT_MS,
  ): Promise<DockerResponse<T>> {
    return new Promise((resolvePromise, rejectPromise) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
      const headers: http.OutgoingHttpHeaders = {
        Host: "localhost",
        Accept: "application/json",
      };
      if (payload !== undefined) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = payload.byteLength;
      }

      const req = http.request(
        {
          socketPath: this.dockerSocket,
          method,
          path,
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let json: T | null = null;
            if (raw.trim()) {
              try {
                json = JSON.parse(raw) as T;
              } catch {
                json = null;
              }
            }
            resolvePromise({ status: res.statusCode ?? 0, raw, json });
          });
          res.on("error", rejectPromise);
        },
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`timed out after ${timeoutMs}ms`));
      });
      req.on("error", (err) => {
        rejectPromise(runtimeError(`docker socket error (${method} ${path}): ${err.message}`));
      });
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  private dockerErrMessage(res: DockerResponse<unknown>, fallback: string): string {
    if (res.json && typeof res.json === "object" && "message" in res.json) {
      const m = (res.json as { message?: unknown }).message;
      if (typeof m === "string" && m) return m;
    }
    return res.raw.trim() || `${fallback} (HTTP ${res.status})`;
  }

  /**
   * Security invariant: inspect container labels before any mutation/inspection and refuse
   * to touch any container not labeled `browsed.managed=true` (and matching browser_id).
   */
  private async inspectManagedContainer(
    containerRef: string,
    expectedBrowserId?: string,
  ): Promise<DockerContainerInspect | null> {
    const res = await this.request<DockerContainerInspect>(
      "GET",
      `/containers/${encodeURIComponent(containerRef)}/json`,
    );
    if (res.status === 404) return null;
    if (res.status !== 200 || !res.json) {
      throw runtimeError(`failed to inspect container ${containerRef}: ${this.dockerErrMessage(res, "inspect failed")}`);
    }
    const labels = res.json.Config?.Labels ?? {};
    if (labels[LABEL_MANAGED] !== "true") {
      throw runtimeError(`refusing operation on unmanaged container ${containerRef}`);
    }
    if (expectedBrowserId && labels[LABEL_BROWSER_ID] !== expectedBrowserId) {
      throw runtimeError(
        `refusing operation: container ${containerRef} belongs to browser '${labels[LABEL_BROWSER_ID] ?? ""}', expected '${expectedBrowserId}'`,
      );
    }
    return res.json;
  }

  /** Security invariant: verify volume carries browsed.managed=true + matching browser_id before removal. */
  private async assertManagedVolume(volumeName: string, expectedBrowserId: string): Promise<boolean> {
    const res = await this.request<DockerVolumeInspect>("GET", `/volumes/${encodeURIComponent(volumeName)}`);
    if (res.status === 404) return false;
    if (res.status !== 200 || !res.json) {
      throw runtimeError(`failed to inspect volume ${volumeName}: ${this.dockerErrMessage(res, "inspect failed")}`);
    }
    const labels = res.json.Labels ?? {};
    if (labels[LABEL_MANAGED] !== "true" || labels[LABEL_BROWSER_ID] !== expectedBrowserId) {
      throw runtimeError(`refusing operation on unmanaged volume ${volumeName}`);
    }
    return true;
  }

  /**
   * Resolves the managed container for a browser handle, checking `handle.runtimeRef` first
   * (failing closed if it refers to an unmanaged resource) and falling back to the deterministic
   * managed container name `browsed-browser-<id>` if `runtimeRef` is empty or missing.
   */
  private async findManagedContainer(handle: RuntimeHandle): Promise<DockerContainerInspect | null> {
    if (handle.runtimeRef) {
      const info = await this.inspectManagedContainer(handle.runtimeRef, handle.browserId);
      if (info) return info;
    }
    const byName = containerNameFor(handle.browserId);
    if (byName === handle.runtimeRef) return null;
    return this.inspectManagedContainer(byName, handle.browserId);
  }

  private ensureBrowserDirs(browserId: string): { sockDir: string; xferDir: string } {
    const sockDir = safeChildDir(this.socketsDir, browserId);
    const xferDir = safeChildDir(this.transfersDir, browserId);
    mkdirSync(sockDir, { recursive: true, mode: 0o770 });
    mkdirSync(join(xferDir, "downloads"), { recursive: true, mode: 0o770 });
    mkdirSync(join(xferDir, "uploads"), { recursive: true, mode: 0o770 });
    try {
      chmodSync(sockDir, 0o770);
      chmodSync(xferDir, 0o770);
      chmodSync(join(xferDir, "downloads"), 0o770);
      chmodSync(join(xferDir, "uploads"), 0o770);
    } catch {
      // Ignore chmod errors if directory is owned by another uid on host bind mounts
    }
    return { sockDir, xferDir };
  }

  async init(): Promise<void> {
    // Optional Chromium seccomp profile (fail closed before creating dirs or touching Docker)
    if (this.seccompProfilePath) {
      let raw: string;
      try {
        raw = readFileSync(this.seccompProfilePath, "utf8");
      } catch (err) {
        throw new RuntimeConfigError(
          `failed to read CHROMIUM_SECCOMP_PROFILE at ${JSON.stringify(this.seccompProfilePath)}: ${(err as Error).message}. ` +
            "CHROMIUM_SECCOMP_PROFILE is read inside the console container; mount the seccomp JSON file into the console container and set CHROMIUM_SECCOMP_PROFILE to the container path.",
          { cause: err },
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new RuntimeConfigError(
          `failed to parse CHROMIUM_SECCOMP_PROFILE at ${JSON.stringify(this.seccompProfilePath)} as valid JSON: ${(err as Error).message}. ` +
            "CHROMIUM_SECCOMP_PROFILE is read inside the console container; mount a valid seccomp JSON file into the console container and set CHROMIUM_SECCOMP_PROFILE to the container path.",
          { cause: err },
        );
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new RuntimeConfigError(
          `invalid CHROMIUM_SECCOMP_PROFILE at ${JSON.stringify(this.seccompProfilePath)}: seccomp profile must be a JSON object. ` +
            "CHROMIUM_SECCOMP_PROFILE is read inside the console container; mount a valid seccomp JSON file into the console container and set CHROMIUM_SECCOMP_PROFILE to the container path.",
        );
      }
      this.seccompProfileJson = JSON.stringify(parsed);
    }

    mkdirSync(this.socketsDir, { recursive: true });
    mkdirSync(this.transfersDir, { recursive: true });

    // 1. Self-inspect mounts to resolve host backing paths for SOCKETS_DIR & TRANSFERS_DIR
    if (!this.explicitSocketsHostDir || !this.explicitTransfersHostDir) {
      await this.discoverHostPaths();
    }

    // 2. Ensure isolated browser-egress network exists with enable_icc="false"
    await this.ensureBrowserNetwork();
  }

  private async discoverHostPaths(): Promise<void> {
    if (!this.selfContainerId) return;
    const res = await this.request<DockerContainerInspect>(
      "GET",
      `/containers/${encodeURIComponent(this.selfContainerId)}/json`,
    );
    if (res.status !== 200 || !res.json?.Mounts) {
      // Running directly on host (local dev) or container ID not discoverable: keep local paths.
      return;
    }
    for (const m of res.json.Mounts) {
      if (!m.Destination || !m.Source) continue;
      const dest = resolve(m.Destination);
      if (!this.explicitSocketsHostDir && dest === this.socketsDir) {
        this.hostSocketsDir = m.Source;
      }
      if (!this.explicitTransfersHostDir && dest === this.transfersDir) {
        this.hostTransfersDir = m.Source;
      }
    }
  }

  private async ensureBrowserNetwork(): Promise<void> {
    const getRes = await this.request<{ Options?: Record<string, string> }>(
      "GET",
      `/networks/${encodeURIComponent(this.browserNetwork)}`,
    );
    if (getRes.status === 200) {
      const icc = getRes.json?.Options?.["com.docker.network.bridge.enable_icc"];
      if (icc !== "false") {
        console.warn(
          `[DockerRuntime] network '${this.browserNetwork}' exists without enable_icc="false" (got ${JSON.stringify(icc)})`,
        );
      }
      return;
    }
    if (getRes.status !== 404) {
      throw runtimeError(
        `failed to check browser network '${this.browserNetwork}': ${this.dockerErrMessage(getRes, "network inspect failed")}`,
      );
    }

    const createRes = await this.request("POST", "/networks/create", {
      Name: this.browserNetwork,
      Driver: "bridge",
      CheckDuplicate: true,
      Options: {
        "com.docker.network.bridge.enable_icc": "false",
      },
      Labels: {
        [LABEL_MANAGED]: "true",
      },
    });
    if (createRes.status !== 201 && createRes.status !== 200 && createRes.status !== 409) {
      throw runtimeError(
        `failed to create browser network '${this.browserNetwork}': ${this.dockerErrMessage(createRes, "network create failed")}`,
      );
    }
  }

  private async createContainerForSpec(spec: BrowserSpec, volumeName: string): Promise<string> {
    const containerName = containerNameFor(spec.id);
    // Clean up any stale managed container left behind under the deterministic name (e.g. crash mid-recreate).
    const existing = await this.inspectManagedContainer(containerName, spec.id);
    if (existing) {
      const delRes = await this.request("DELETE", `/containers/${encodeURIComponent(existing.Id)}?force=true`);
      if (delRes.status !== 204 && delRes.status !== 404) {
        throw runtimeError(
          `failed to remove stale browser container: ${this.dockerErrMessage(delRes, "container remove failed")}`,
        );
      }
    }

    const hostSockDir = join(this.hostSocketsDir, spec.id);
    const hostXferDir = join(this.hostTransfersDir, spec.id);

    const securityOpt = ["no-new-privileges:true"];
    if (this.seccompProfileJson) {
      securityOpt.push(`seccomp=${this.seccompProfileJson}`);
    }

    const kindDesc = defaultBrowserKinds.get(spec.kind);
    const extraEnv = kindDesc?.extraEnv?.({ hasSeccomp: !!this.seccompProfileJson }) ?? [];
    const env = [
      `BROWSER_WIDTH=${spec.config.width}`,
      `BROWSER_HEIGHT=${spec.config.height}`,
      `BROWSER_START_URL=${spec.config.start_url}`,
      `BROWSER_LOCALE=${spec.config.locale}`,
      `TZ=${spec.config.timezone}`,
      ...extraEnv,
    ];

    const payload = {
      Image: spec.image,
      Env: env,
      Labels: {
        [LABEL_MANAGED]: "true",
        [LABEL_BROWSER_ID]: spec.id,
        [LABEL_BROWSER_NAME]: spec.name,
        [LABEL_BROWSER_KIND]: spec.kind,
        [LABEL_SPEC_HASH]: specHash(spec, !!this.seccompProfileJson),
      },
      HostConfig: {
        Binds: [
          `${hostSockDir}:/run/vnc`,
          `${hostXferDir}:/data/files`,
          `${volumeName}:/data/profile`,
        ],
        CapDrop: ["ALL"],
        SecurityOpt: securityOpt,
        Memory: spec.config.memory_mb * 1024 * 1024,
        NanoCpus: Math.round(spec.config.cpu_cores * 1_000_000_000),
        ShmSize: spec.config.shm_mb * 1024 * 1024,
        PidsLimit: 512,
        NetworkMode: this.browserNetwork,
        RestartPolicy: { Name: "no" },
      },
      NetworkingConfig: {
        EndpointsConfig: {
          [this.browserNetwork]: {},
        },
      },
    };

    const res = await this.request<{ Id: string }>(
      "POST",
      `/containers/create?name=${encodeURIComponent(containerName)}`,
      payload,
    );
    if (res.status !== 201 || !res.json?.Id) {
      throw runtimeError(`failed to create browser container: ${this.dockerErrMessage(res, "container create failed")}`);
    }
    return res.json.Id;
  }

  async create(spec: BrowserSpec): Promise<RuntimeHandle> {
    const { sockDir, xferDir } = this.ensureBrowserDirs(spec.id);
    const volumeName = `browsed-profile-${spec.id}`;

    // Create labeled persistent profile volume
    const volRes = await this.request("POST", "/volumes/create", {
      Name: volumeName,
      Labels: {
        [LABEL_MANAGED]: "true",
        [LABEL_BROWSER_ID]: spec.id,
      },
    });
    if (volRes.status !== 201 && volRes.status !== 200) {
      rmSync(sockDir, { recursive: true, force: true });
      rmSync(xferDir, { recursive: true, force: true });
      throw runtimeError(`failed to create profile volume: ${this.dockerErrMessage(volRes, "volume create failed")}`);
    }

    let containerId: string;
    try {
      containerId = await this.createContainerForSpec(spec, volumeName);
    } catch (err) {
      // Roll back volume and directories so failed creates never leak host/Docker resources.
      await this.request("DELETE", `/volumes/${encodeURIComponent(volumeName)}?force=true`).catch(() => {});
      rmSync(sockDir, { recursive: true, force: true });
      rmSync(xferDir, { recursive: true, force: true });
      throw err;
    }

    const sockPath = join(sockDir, "vnc.sock");
    return {
      browserId: spec.id,
      runtimeRef: containerId,
      transportUri: `unix://${sockPath}`,
      volumeName,
    };
  }

  async start(handle: RuntimeHandle, bootstrap: BootstrapSecrets, spec?: BrowserSpec): Promise<RuntimeHandle> {
    const { sockDir } = this.ensureBrowserDirs(handle.browserId);
    let info = await this.findManagedContainer(handle);
    let createdFresh = false;

    // Recreate container transparently if missing or if image/config changed via PATCH.
    if (spec) {
      const wantedHash = specHash(spec, !!this.seccompProfileJson);
      const currentHash = info?.Config?.Labels?.[LABEL_SPEC_HASH];
      if (!info || currentHash !== wantedHash) {
        if (info) {
          const delRes = await this.request("DELETE", `/containers/${encodeURIComponent(info.Id)}?force=true`);
          if (delRes.status !== 204 && delRes.status !== 404) {
            throw runtimeError(
              `failed to replace browser container: ${this.dockerErrMessage(delRes, "container remove failed")}`,
            );
          }
        }
        const activeRef = await this.createContainerForSpec(spec, handle.volumeName);
        createdFresh = true;
        info = await this.inspectManagedContainer(activeRef, handle.browserId);
      }
    }

    if (!info) {
      throw runtimeError(`browser container ${handle.runtimeRef || handle.browserId} does not exist`);
    }

    // Write 0600 2-line bootstrap VNC password file (interact\nviewOnly\n) and remove stale vnc.sock.
    const vncSockPath = join(sockDir, "vnc.sock");
    const passwdInitPath = join(sockDir, ".vncpasswd.init");
    rmSync(vncSockPath, { force: true });
    writeFileSync(passwdInitPath, `${bootstrap.interact}\n${bootstrap.viewOnly}\n`, { mode: 0o600 });
    chmodSync(passwdInitPath, 0o600);

    try {
      const startRes = await this.request("POST", `/containers/${encodeURIComponent(info.Id)}/start`);
      if (startRes.status !== 204 && startRes.status !== 304) {
        throw runtimeError(`failed to start browser container: ${this.dockerErrMessage(startRes, "container start failed")}`);
      }

      if (!this.skipSocketWait) {
        await this.waitForSocketReady(info.Id, handle.browserId, vncSockPath, passwdInitPath);
      }
    } catch (err) {
      rmSync(passwdInitPath, { force: true });
      rmSync(vncSockPath, { force: true });
      if (createdFresh) {
        // Roll back the freshly-created container so DB never holds a stale runtime_ref while
        // Docker retains a name-colliding container.
        await this.request("DELETE", `/containers/${encodeURIComponent(info.Id)}?force=true`).catch(() => {});
      }
      throw err;
    }

    return {
      ...handle,
      runtimeRef: info.Id,
      transportUri: `unix://${vncSockPath}`,
    };
  }

  private async waitForSocketReady(
    containerId: string,
    browserId: string,
    vncSockPath: string,
    passwdInitPath: string,
  ): Promise<void> {
    const deadline = Date.now() + this.startTimeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(vncSockPath)) {
        try {
          if (statSync(vncSockPath).isSocket()) return;
        } catch {
          // keep polling
        }
      }
      const st = await this.inspectManagedContainer(containerId, browserId);
      if (st && !st.State?.Running && st.State?.Status !== "created") {
        rmSync(passwdInitPath, { force: true });
        const detail = st.State?.Error || `exited with code ${st.State?.ExitCode ?? "unknown"}`;
        throw runtimeError(`browser container terminated before VNC socket became ready: ${detail}`);
      }
      await sleep(100);
    }
    rmSync(passwdInitPath, { force: true });
    // Stop container that failed to bring up VNC before timeout so it is not left running orphaned.
    await this.request("POST", `/containers/${encodeURIComponent(containerId)}/stop?t=5`).catch(() => {});
    throw runtimeError(`timed out waiting for VNC socket at ${vncSockPath}`);
  }

  async stop(handle: RuntimeHandle): Promise<void> {
    const info = await this.findManagedContainer(handle);
    if (info) {
      const res = await this.request("POST", `/containers/${encodeURIComponent(info.Id)}/stop?t=10`);
      if (res.status !== 204 && res.status !== 304 && res.status !== 404) {
        throw runtimeError(`failed to stop browser container: ${this.dockerErrMessage(res, "container stop failed")}`);
      }
    }
    const sockDir = safeChildDir(this.socketsDir, handle.browserId);
    rmSync(join(sockDir, "vnc.sock"), { force: true });
    rmSync(join(sockDir, ".vncpasswd.init"), { force: true });
  }

  async restart(handle: RuntimeHandle, bootstrap: BootstrapSecrets, spec?: BrowserSpec): Promise<RuntimeHandle> {
    await this.stop(handle);
    return this.start(handle, bootstrap, spec);
  }

  async remove(handle: RuntimeHandle, opts: { deleteData: boolean }): Promise<void> {
    const info = await this.findManagedContainer(handle);
    if (info) {
      const res = await this.request("DELETE", `/containers/${encodeURIComponent(info.Id)}?force=true`);
      if (res.status !== 204 && res.status !== 404) {
        throw runtimeError(
          `failed to remove browser container: ${this.dockerErrMessage(res, "container remove failed")}`,
        );
      }
    }

    rmSync(safeChildDir(this.socketsDir, handle.browserId), { recursive: true, force: true });

    if (opts.deleteData) {
      if (handle.volumeName) {
        const exists = await this.assertManagedVolume(handle.volumeName, handle.browserId);
        if (exists) {
          const volRes = await this.request("DELETE", `/volumes/${encodeURIComponent(handle.volumeName)}?force=true`);
          if (volRes.status !== 204 && volRes.status !== 404) {
            throw runtimeError(
              `failed to remove profile volume: ${this.dockerErrMessage(volRes, "volume remove failed")}`,
            );
          }
        }
      }
      rmSync(safeChildDir(this.transfersDir, handle.browserId), { recursive: true, force: true });
    }
  }

  async inspect(handle: RuntimeHandle): Promise<RuntimeStatus> {
    const info = await this.findManagedContainer(handle);
    if (!info) return { status: "stopped", running: false };
    const running = !!info.State?.Running;
    const status: BrowserStatus = running
      ? "running"
      : info.State?.OOMKilled || info.State?.Status === "dead"
        ? "error"
        : "stopped";
    return {
      status,
      running,
      exitCode: info.State?.ExitCode ?? null,
      error: info.State?.Error || (info.State?.OOMKilled ? "container killed (OOM)" : null),
    };
  }

  async reconcile(known: BrowserRecord[]): Promise<ReconcileResult> {
    const filters = encodeURIComponent(JSON.stringify({ label: [`${LABEL_MANAGED}=true`] }));
    const res = await this.request<DockerContainerSummary[]>(
      "GET",
      `/containers/json?all=true&filters=${filters}`,
    );
    if (res.status !== 200 || !Array.isArray(res.json)) {
      throw runtimeError(`failed to list managed containers: ${this.dockerErrMessage(res, "container list failed")}`);
    }

    const byBrowserId = new Map<string, DockerContainerSummary>();
    const knownIds = new Set(known.map((k) => k.id));
    const orphanedContainers: string[] = [];

    for (const c of res.json) {
      const bid = c.Labels?.[LABEL_BROWSER_ID];
      if (!bid) continue;
      if (!knownIds.has(bid)) {
        orphanedContainers.push(c.Id);
      } else {
        byBrowserId.set(bid, c);
      }
    }

    const updates: ReconcileUpdate[] = [];
    for (const rec of known) {
      if (rec.status === "deleting") continue;
      const container = byBrowserId.get(rec.id);
      if (!container) {
        if (rec.status !== "stopped" || rec.runtime_ref !== null) {
          updates.push({
            browserId: rec.id,
            status: "stopped",
            runtimeRef: null,
            lastError:
              rec.status === "running" || rec.status === "creating"
                ? "container missing on startup"
                : rec.status === "error"
                  ? null
                  : undefined,
          });
        }
        continue;
      }
      const isRunning = container.State === "running";
      const actualStatus: BrowserStatus = isRunning
        ? "running"
        : container.State === "dead"
          ? "error"
          : "stopped";
      if (actualStatus !== rec.status || container.Id !== rec.runtime_ref) {
        updates.push({
          browserId: rec.id,
          status: actualStatus,
          runtimeRef: container.Id,
          lastError: actualStatus === "running" ? null : undefined,
        });
      }
    }

    return { updates, orphanedContainers };
  }

  files(handle: RuntimeHandle): BrowserFileStore {
    return new LocalBrowserFileStore(this.transfersDir, handle.browserId);
  }
}
