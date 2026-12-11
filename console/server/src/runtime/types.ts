import type { FileHandle } from "node:fs/promises";
import type { BrowserConfig, BrowserKind, BrowserStatus, TransferArea, TransferFile } from "../types";

export type BootstrapSecrets = {
  interact: string;
  viewOnly: string;
};

export type BrowserSpec = {
  id: string;
  name: string;
  kind: BrowserKind;
  image: string;
  config: BrowserConfig;
};

export type RuntimeHandle = {
  browserId: string;
  runtimeRef: string;
  transportUri: string;
  volumeName: string;
};

export type RuntimeStatus = {
  status: BrowserStatus;
  running: boolean;
  exitCode?: number | null;
  error?: string | null;
};

export type BrowserRecord = {
  id: string;
  status: BrowserStatus;
  runtime_ref: string | null;
  transport_uri: string | null;
  volume_name: string;
};

export type ReconcileUpdate = {
  browserId: string;
  status: BrowserStatus;
  runtimeRef?: string | null;
  lastError?: string | null;
};

export type ReconcileResult = {
  updates: ReconcileUpdate[];
  orphanedContainers: string[];
};

export type OpenedTransferFile = {
  fh: FileHandle;
  name: string;
  area: TransferArea;
  size: number;
  modifiedAt: number;
};

export interface BrowserFileStore {
  list(area?: TransferArea): Promise<{ files: TransferFile[]; usedBytes: number }>;
  openRead(area: TransferArea, name: string): Promise<OpenedTransferFile>;
  writeUpload(
    name: string,
    body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Uint8Array,
    opts: { quotaBytes: number; maxSingleBytes?: number; declaredLength?: number },
  ): Promise<TransferFile>;
  remove(area: TransferArea, name: string): Promise<void>;
}

export interface BrowserRuntime {
  readonly type: "docker" | "kubernetes" | "remote-agent";
  init(): Promise<void>;
  create(spec: BrowserSpec): Promise<RuntimeHandle>;
  start(handle: RuntimeHandle, bootstrap: BootstrapSecrets, spec?: BrowserSpec): Promise<RuntimeHandle>;
  stop(handle: RuntimeHandle): Promise<void>;
  restart(handle: RuntimeHandle, bootstrap: BootstrapSecrets, spec?: BrowserSpec): Promise<RuntimeHandle>;
  remove(handle: RuntimeHandle, opts: { deleteData: boolean }): Promise<void>;
  inspect(handle: RuntimeHandle): Promise<RuntimeStatus>;
  reconcile(known: BrowserRecord[]): Promise<ReconcileResult>;
  files(handle: RuntimeHandle): BrowserFileStore;
}
