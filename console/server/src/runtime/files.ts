// Hardened browser file store defending against symlink escapes, FIFOs, devices, and quota bypasses.
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { forbidden, notFound, payloadTooLarge } from "../lib/errors";
import { transferFilenameOf, validateRawTransferFilename } from "../lib/http";
import { randomString } from "../lib/ids";
import type { TransferArea, TransferFile } from "../types";
import type { BrowserFileStore, OpenedTransferFile } from "./types";

const AREAS: readonly TransferArea[] = ["downloads", "uploads"];
const TMP_PREFIX = ".browsed-upload-";

type UploadCoordinator = {
  inFlightBytes: number;
  activeCount: number;
  commitTail: Promise<void>;
};

// Shared across per-request LocalBrowserFileStore instances, keyed by canonical browser transfer dir.
const uploadCoordinators = new Map<string, UploadCoordinator>();

function getUploadCoordinator(key: string): UploadCoordinator {
  let coord = uploadCoordinators.get(key);
  if (!coord) {
    coord = { inFlightBytes: 0, activeCount: 0, commitTail: Promise.resolve() };
    uploadCoordinators.set(key, coord);
  }
  return coord;
}

function maybePruneCoordinator(key: string, coord: UploadCoordinator): void {
  if (coord.activeCount === 0 && coord.inFlightBytes === 0 && uploadCoordinators.get(key) === coord) {
    uploadCoordinators.delete(key);
  }
}

async function withCommitLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const coord = getUploadCoordinator(key);
  coord.activeCount++;
  const prev = coord.commitTail;
  let release!: () => void;
  const current = new Promise<void>((r) => {
    release = r;
  });
  coord.commitTail = prev.then(() => current);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    coord.activeCount--;
    maybePruneCoordinator(key, coord);
  }
}

function isWithin(parent: string, child: string): boolean {
  const normParent = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child === parent || child.startsWith(normParent);
}

/**
 * Local filesystem implementation of BrowserFileStore for `<transfersRoot>/<browserId>/{downloads,uploads}`.
 * Treats everything inside the browser's transfer directory as untrusted (written by browser container).
 */
export class LocalBrowserFileStore implements BrowserFileStore {
  private readonly transfersRoot: string;
  private readonly browserDir: string;

  constructor(transfersRoot: string, browserId: string) {
    this.transfersRoot = resolve(transfersRoot);
    this.browserDir = resolve(this.transfersRoot, browserId);
    if (!isWithin(this.transfersRoot, this.browserDir) || this.browserDir === this.transfersRoot) {
      throw new Error(`invalid browserId for transfer store: ${browserId}`);
    }
  }

  private async ensureLayout(): Promise<{ canonicalBase: string }> {
    await mkdir(this.transfersRoot, { recursive: true });
    await mkdir(this.browserDir, { recursive: true, mode: 0o770 });
    for (const area of AREAS) {
      const p = join(this.browserDir, area);
      try {
        const st = await lstat(p);
        if (!st.isDirectory()) {
          throw forbidden(`transfer area '${area}' is not a directory`);
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
          await mkdir(p, { mode: 0o770 });
        } else {
          throw e;
        }
      }
    }
    const canonicalRoot = await realpath(this.transfersRoot);
    const canonicalBase = await realpath(this.browserDir);
    if (!isWithin(canonicalRoot, canonicalBase) || canonicalBase === canonicalRoot) {
      throw forbidden("browser transfer directory escapes root");
    }
    return { canonicalBase };
  }

  private async resolveAreaDir(area: TransferArea): Promise<string> {
    const { canonicalBase } = await this.ensureLayout();
    const expected = join(canonicalBase, area);
    const st = await lstat(expected);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw forbidden(`transfer area '${area}' is not a regular directory`);
    }
    const canonicalArea = await realpath(expected);
    if (canonicalArea !== expected || !isWithin(canonicalBase, canonicalArea)) {
      throw forbidden(`transfer area '${area}' escapes browser transfer root`);
    }
    return canonicalArea;
  }

  private async listArea(area: TransferArea): Promise<TransferFile[]> {
    const areaDir = await this.resolveAreaDir(area);
    const entries = await readdir(areaDir);
    const out: TransferFile[] = [];
    for (const entryName of entries) {
      if (entryName.startsWith(TMP_PREFIX)) continue;
      const full = join(areaDir, entryName);
      let st;
      try {
        st = await lstat(full);
      } catch {
        continue;
      }
      // Strictly skip symlinks, directories, FIFOs, sockets, and device nodes.
      if (!st.isFile()) continue;
      out.push({
        name: entryName,
        area,
        size: st.size,
        modified_at: Math.trunc(st.mtimeMs),
      });
    }
    out.sort((a, b) => b.modified_at - a.modified_at || a.name.localeCompare(b.name));
    return out;
  }

  private async totalUsedBytes(): Promise<number> {
    const [dl, ul] = await Promise.all([this.listArea("downloads"), this.listArea("uploads")]);
    let sum = 0;
    for (const f of dl) sum += f.size;
    for (const f of ul) sum += f.size;
    return sum;
  }

  async list(area?: TransferArea): Promise<{ files: TransferFile[]; usedBytes: number }> {
    const [dl, ul] = await Promise.all([this.listArea("downloads"), this.listArea("uploads")]);
    let usedBytes = 0;
    for (const f of dl) usedBytes += f.size;
    for (const f of ul) usedBytes += f.size;

    const files =
      area === "downloads"
        ? dl
        : area === "uploads"
          ? ul
          : [...dl, ...ul].sort((a, b) => b.modified_at - a.modified_at || a.name.localeCompare(b.name));

    return { files, usedBytes };
  }

  async openRead(area: TransferArea, rawName: string): Promise<OpenedTransferFile> {
    const exactName = validateRawTransferFilename(rawName);
    const nfcName = transferFilenameOf(rawName);
    if (exactName.startsWith(TMP_PREFIX) || nfcName.startsWith(TMP_PREFIX)) {
      throw notFound("file");
    }
    const areaDir = await this.resolveAreaDir(area);

    // Open with O_NOFOLLOW | O_NONBLOCK to prevent symlink traversal and FIFO hangs.
    const flags =
      fsConstants.O_RDONLY |
      fsConstants.O_NOFOLLOW |
      (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0);

    // Try exact validated name first (so NFD filenames created by Chromium on Linux remain downloadable),
    // then fall back to NFC if distinct.
    const candidates = exactName === nfcName ? [exactName] : [exactName, nfcName];
    let fh;
    let resolvedName = exactName;
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]!;
      const targetPath = join(areaDir, candidate);
      if (!isWithin(areaDir, targetPath)) {
        throw forbidden("path escapes transfer directory");
      }
      try {
        fh = await open(targetPath, flags);
        resolvedName = candidate;
        break;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          if (i + 1 < candidates.length) continue;
          throw notFound("file");
        }
        if (code === "ELOOP" || code === "EISDIR" || code === "ENXIO" || code === "EACCES") {
          throw forbidden("symlinks and non-regular files are not allowed");
        }
        throw e;
      }
    }
    if (!fh) throw notFound("file");

    try {
      const st = await fh.stat();
      if (!st.isFile()) {
        await fh.close();
        throw forbidden("symlinks and non-regular files are not allowed");
      }
      // Double-check parent canonical path remains contained.
      const realParent = await realpath(areaDir);
      if (realParent !== areaDir) {
        await fh.close();
        throw forbidden("transfer directory changed unexpectedly");
      }
      return {
        fh,
        name: resolvedName,
        area,
        size: st.size,
        modifiedAt: Math.trunc(st.mtimeMs),
      };
    } catch (e) {
      await fh.close().catch(() => {});
      throw e;
    }
  }

  async writeUpload(
    rawName: string,
    body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Uint8Array,
    opts: { quotaBytes: number; maxSingleBytes?: number; declaredLength?: number },
  ): Promise<TransferFile> {
    const name = transferFilenameOf(rawName);
    if (name.startsWith(TMP_PREFIX)) {
      throw forbidden("reserved temporary filename prefix");
    }
    const { canonicalBase } = await this.ensureLayout();
    const areaDir = await this.resolveAreaDir("uploads");
    const targetPath = join(areaDir, name);
    if (!isWithin(areaDir, targetPath)) {
      throw forbidden("path escapes transfer directory");
    }

    // Reject if target already exists as a symlink or non-regular file.
    let existingSize = 0;
    try {
      const existing = await lstat(targetPath);
      if (!existing.isFile()) {
        throw forbidden("cannot overwrite symlink or non-regular file");
      }
      existingSize = existing.size;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }

    const coord = getUploadCoordinator(canonicalBase);
    coord.activeCount++;
    let trackedBytes = 0;
    const trackDelta = (delta: number) => {
      trackedBytes += delta;
      coord.inFlightBytes += delta;
    };
    const releaseTracked = () => {
      if (trackedBytes > 0) {
        coord.inFlightBytes -= trackedBytes;
        trackedBytes = 0;
      }
    };

    const usedBytes = await this.totalUsedBytes();
    const initialRemaining = opts.quotaBytes - (usedBytes - existingSize) - coord.inFlightBytes;
    const maxSingle = opts.maxSingleBytes ?? Number.MAX_SAFE_INTEGER;
    const maxAllowed = Math.min(initialRemaining, maxSingle);

    if (maxAllowed < 0) {
      coord.activeCount--;
      maybePruneCoordinator(canonicalBase, coord);
      throw payloadTooLarge("transfer quota exceeded");
    }
    if (opts.declaredLength !== undefined && opts.declaredLength > maxAllowed) {
      coord.activeCount--;
      maybePruneCoordinator(canonicalBase, coord);
      throw payloadTooLarge("upload exceeds transfer quota or size limit");
    }

    const tmpPath = join(areaDir, `${TMP_PREFIX}${randomString(12)}`);
    const flags =
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW;
    let fh;
    try {
      fh = await open(tmpPath, flags, 0o644);
    } catch (e) {
      coord.activeCount--;
      maybePruneCoordinator(canonicalBase, coord);
      throw e;
    }

    let written = 0;
    let closed = false;
    try {
      if (body instanceof Uint8Array) {
        if (body.byteLength > maxAllowed) throw payloadTooLarge("upload exceeds transfer quota or size limit");
        trackDelta(body.byteLength);
        if (body.byteLength > 0) await fh.write(body, 0, body.byteLength);
        written = body.byteLength;
      } else {
        for await (const chunk of toAsyncIterable(body)) {
          const buf = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
          written += buf.byteLength;
          if (written > maxSingle || usedBytes - existingSize + coord.inFlightBytes + buf.byteLength > opts.quotaBytes) {
            releaseTracked();
            throw payloadTooLarge("upload exceeds transfer quota or size limit");
          }
          trackDelta(buf.byteLength);
          if (buf.byteLength > 0) {
            let offset = 0;
            while (offset < buf.byteLength) {
              const res = await fh.write(buf, offset, buf.byteLength - offset);
              offset += res.bytesWritten;
            }
          }
        }
      }
      await fh.close();
      closed = true;

      // Serialize final quota re-check + symlink check + atomic rename across concurrent uploads.
      return await withCommitLock(canonicalBase, async () => {
        let currentExistingSize = 0;
        try {
          const afterCheck = await lstat(targetPath);
          if (!afterCheck.isFile()) {
            throw forbidden("cannot overwrite symlink or non-regular file");
          }
          currentExistingSize = afterCheck.size;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }

        const latestUsed = await this.totalUsedBytes();
        if (latestUsed - currentExistingSize + written > opts.quotaBytes) {
          releaseTracked();
          throw payloadTooLarge("upload exceeds transfer quota or size limit");
        }

        await rename(tmpPath, targetPath);
        releaseTracked();
        const st = await lstat(targetPath);
        return {
          name,
          area: "uploads" as const,
          size: st.size,
          modified_at: Math.trunc(st.mtimeMs),
        };
      });
    } catch (e) {
      // Release in-flight byte reservation immediately so concurrent valid uploads are not penalized
      // while this failed upload closes its handle and unlinks its temp file.
      releaseTracked();
      if (!closed) await fh.close().catch(() => {});
      await unlink(tmpPath).catch(() => {});
      throw e;
    } finally {
      releaseTracked();
      coord.activeCount--;
      maybePruneCoordinator(canonicalBase, coord);
    }
  }

  async remove(area: TransferArea, rawName: string): Promise<void> {
    const exactName = validateRawTransferFilename(rawName);
    const nfcName = transferFilenameOf(rawName);
    if (exactName.startsWith(TMP_PREFIX) || nfcName.startsWith(TMP_PREFIX)) {
      throw notFound("file");
    }
    const areaDir = await this.resolveAreaDir(area);
    const candidates = exactName === nfcName ? [exactName] : [exactName, nfcName];

    for (let i = 0; i < candidates.length; i++) {
      const targetPath = join(areaDir, candidates[i]!);
      if (!isWithin(areaDir, targetPath)) {
        throw forbidden("path escapes transfer directory");
      }
      let st;
      try {
        st = await lstat(targetPath);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
          if (i + 1 < candidates.length) continue;
          throw notFound("file");
        }
        throw e;
      }
      if (!st.isFile()) {
        throw forbidden("symlinks and non-regular files cannot be deleted");
      }
      await unlink(targetPath);
      return;
    }
    throw notFound("file");
  }
}

async function* toAsyncIterable(
  stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  if (Symbol.asyncIterator in stream) {
    yield* stream as AsyncIterable<Uint8Array>;
    return;
  }
  const reader = (stream as ReadableStream<Uint8Array>).getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}
