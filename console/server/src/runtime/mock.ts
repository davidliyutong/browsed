// In-memory BrowserRuntime for unit tests and Docker-free development.
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomString } from "../lib/ids";
import type { BrowserStatus } from "../types";
import { LocalBrowserFileStore } from "./files";
import type {
  BootstrapSecrets,
  BrowserFileStore,
  BrowserRecord,
  BrowserRuntime,
  BrowserSpec,
  ReconcileResult,
  RuntimeHandle,
  RuntimeStatus,
} from "./types";

type MockEntry = {
  spec: BrowserSpec;
  handle: RuntimeHandle;
  status: BrowserStatus;
  lastBootstrap?: BootstrapSecrets;
  startCount: number;
  stopCount: number;
};

export type MockRuntimeOptions = {
  transfersDir?: string;
  /** Optional hook to supply a real local transport URI (e.g. mock RFB server) per browser. */
  transportUriFor?: (browserId: string) => string;
};

export class MockRuntime implements BrowserRuntime {
  readonly type = "docker" as const;
  readonly transfersDir: string;
  private readonly transportUriFor?: (browserId: string) => string;
  readonly instances = new Map<string, MockEntry>();
  private ownedTempDir = false;

  constructor(opts: MockRuntimeOptions = {}) {
    if (opts.transfersDir) {
      this.transfersDir = resolve(opts.transfersDir);
    } else {
      this.transfersDir = join(tmpdir(), `browsed-mock-xfer-${randomString(8)}`);
      this.ownedTempDir = true;
    }
    this.transportUriFor = opts.transportUriFor;
  }

  async init(): Promise<void> {
    mkdirSync(this.transfersDir, { recursive: true });
  }

  async create(spec: BrowserSpec): Promise<RuntimeHandle> {
    mkdirSync(join(this.transfersDir, spec.id, "downloads"), { recursive: true });
    mkdirSync(join(this.transfersDir, spec.id, "uploads"), { recursive: true });
    const handle: RuntimeHandle = {
      browserId: spec.id,
      runtimeRef: `mock-container-${spec.id}`,
      transportUri: this.transportUriFor?.(spec.id) ?? `unix:///tmp/mock-${spec.id}.sock`,
      volumeName: `browsed-profile-${spec.id}`,
    };
    this.instances.set(spec.id, {
      spec,
      handle,
      status: "stopped",
      startCount: 0,
      stopCount: 0,
    });
    return handle;
  }

  async start(handle: RuntimeHandle, bootstrap: BootstrapSecrets, spec?: BrowserSpec): Promise<RuntimeHandle> {
    const entry = this.instances.get(handle.browserId);
    if (!entry) throw new Error(`mock container ${handle.browserId} not found`);
    if (spec) entry.spec = spec;
    entry.status = "running";
    entry.lastBootstrap = bootstrap;
    entry.startCount++;
    if (this.transportUriFor) {
      entry.handle = { ...entry.handle, transportUri: this.transportUriFor(handle.browserId) };
    }
    return entry.handle;
  }

  async stop(handle: RuntimeHandle): Promise<void> {
    const entry = this.instances.get(handle.browserId);
    if (!entry) return;
    entry.status = "stopped";
    entry.stopCount++;
  }

  async restart(handle: RuntimeHandle, bootstrap: BootstrapSecrets, spec?: BrowserSpec): Promise<RuntimeHandle> {
    await this.stop(handle);
    return this.start(handle, bootstrap, spec);
  }

  async remove(handle: RuntimeHandle, opts: { deleteData: boolean }): Promise<void> {
    this.instances.delete(handle.browserId);
    if (opts.deleteData) {
      rmSync(join(this.transfersDir, handle.browserId), { recursive: true, force: true });
    }
  }

  async inspect(handle: RuntimeHandle): Promise<RuntimeStatus> {
    const entry = this.instances.get(handle.browserId);
    if (!entry) return { status: "stopped", running: false };
    return { status: entry.status, running: entry.status === "running" };
  }

  async reconcile(known: BrowserRecord[]): Promise<ReconcileResult> {
    const updates: ReconcileResult["updates"] = [];
    for (const rec of known) {
      const entry = this.instances.get(rec.id);
      const actual: BrowserStatus = entry ? entry.status : "stopped";
      if (actual !== rec.status) {
        updates.push({ browserId: rec.id, status: actual });
      }
    }
    return { updates, orphanedContainers: [] };
  }

  files(handle: RuntimeHandle): BrowserFileStore {
    return new LocalBrowserFileStore(this.transfersDir, handle.browserId);
  }

  cleanup(): void {
    if (this.ownedTempDir) {
      rmSync(this.transfersDir, { recursive: true, force: true });
    }
  }
}
