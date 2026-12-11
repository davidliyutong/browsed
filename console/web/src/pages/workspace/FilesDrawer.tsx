import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import { Button, Empty, LayerCard, Meter, Tabs, cn } from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  CloudArrowUpIcon,
  DownloadSimpleIcon,
  FileIcon,
  FolderSimpleIcon,
  TrashIcon,
  UploadSimpleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { api, isAbortError, type TransferArea, type TransferFile } from "@/api";
import { useI18n } from "@/i18n";
import { useAsync } from "@/lib/hooks";
import { formatBytes, formatRelative } from "@/lib/format";
import { toast } from "@/lib/toast";
import { ErrorState, Loading } from "@/components/Page";
import { ConfirmDialog } from "@/components/Dialogs";
import { SearchInput } from "@/components/SearchInput";

interface UploadProgressState {
  name: string;
  current: number;
  total: number;
  pct: number;
}

export function FilesDrawer({
  browserId,
  open,
  onClose,
  pendingFiles,
  onConsumePendingFiles,
}: {
  browserId: string;
  open: boolean;
  onClose: () => void;
  pendingFiles?: File[] | null;
  onConsumePendingFiles?: () => void;
}) {
  const { t, lang, errMsg } = useI18n();
  const [area, setArea] = useState<TransferArea>("downloads");
  const [q, setQ] = useState("");
  const [uploading, setUploading] = useState<UploadProgressState | null>(null);
  const [dragging, setDragging] = useState(false);
  const [deleting, setDeleting] = useState<TransferFile | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const queueRef = useRef<File[]>([]);
  const runningRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const list = useAsync(
    () => (open ? api.browsers.files(browserId) : Promise.resolve(null)),
    [browserId, open],
  );
  const reloadRef = useRef(list.reload);
  reloadRef.current = list.reload;

  // Track mount status & abort any in-flight upload on unmount or browser change.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queueRef.current = [];
      abortRef.current?.abort();
      abortRef.current = null;
      runningRef.current = false;
    };
  }, []);

  useEffect(() => {
    setQ("");
    setDeleting(null);
    setDragging(false);
    dragDepthRef.current = 0;
    queueRef.current = [];
    abortRef.current?.abort();
    abortRef.current = null;
    runningRef.current = false;
    setUploading(null);
  }, [browserId]);

  useEffect(() => {
    if (!open) {
      setQ("");
      setDragging(false);
      dragDepthRef.current = 0;
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && deleting == null) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, deleting]);

  const drainQueue = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;

    let completed = 0;
    let lastUploadedName = "";
    let batchTotal = queueRef.current.length;

    try {
      while (queueRef.current.length > 0 && mountedRef.current) {
        const file = queueRef.current.shift()!;
        const currentIndex = completed + 1;
        batchTotal = Math.max(batchTotal, completed + 1 + queueRef.current.length);

        const ac = new AbortController();
        abortRef.current = ac;

        setUploading({
          name: file.name,
          current: currentIndex,
          total: batchTotal,
          pct: 0,
        });

        try {
          await api.browsers.uploadFile(
            browserId,
            file.name,
            file,
            (loaded, total) => {
              if (!ac.signal.aborted && mountedRef.current) {
                setUploading({
                  name: file.name,
                  current: currentIndex,
                  total: batchTotal,
                  pct: total > 0 ? Math.round((loaded / total) * 100) : 0,
                });
              }
            },
            ac.signal,
          );
          if (ac.signal.aborted || !mountedRef.current) break;
          completed += 1;
          lastUploadedName = file.name;
        } catch (err) {
          if (isAbortError(err)) {
            queueRef.current = [];
            break;
          }
          if (mountedRef.current) {
            toast.error(errMsg(err));
          }
        } finally {
          if (abortRef.current === ac) {
            abortRef.current = null;
          }
        }
      }

      if (mountedRef.current && completed > 0) {
        setArea("uploads");
        reloadRef.current();
        if (completed === 1) {
          toast.success(t("workspace.filesUploaded", { name: lastUploadedName }));
        } else {
          toast.success(t("workspace.filesUploadedBatch", { n: completed }));
        }
      }
    } finally {
      runningRef.current = false;
      if (mountedRef.current) {
        setUploading(null);
      }
    }
  }, [browserId, errMsg, t]);

  const enqueueFiles = useCallback(
    (incoming: FileList | File[] | null) => {
      if (!incoming) return;
      const files = Array.from(incoming).filter((f) => f.size > 0 || f.type !== "");
      if (files.length === 0) return;
      setArea("uploads");
      queueRef.current.push(...files);
      void drainQueue();
    },
    [drainQueue],
  );

  // Consume files dropped directly onto the workspace stage.
  useEffect(() => {
    if (open && pendingFiles && pendingFiles.length > 0) {
      enqueueFiles(pendingFiles);
      onConsumePendingFiles?.();
    }
  }, [open, pendingFiles, enqueueFiles, onConsumePendingFiles]);

  const cancelUploads = () => {
    queueRef.current = [];
    abortRef.current?.abort();
  };

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      enqueueFiles(Array.from(files));
    }
    e.target.value = "";
  };

  const onDragEnter = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setDragging(true);
  };

  const onDragOver = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
  };

  const onDragLeave = (e: DragEvent) => {
    if (!dragging) return;
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };

  const onDrop = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setDragging(false);
    enqueueFiles(e.dataTransfer.files);
  };

  const counts = useMemo(() => {
    let downloads = 0;
    let uploads = 0;
    for (const f of list.data?.files ?? []) {
      if (f.area === "downloads") downloads++;
      else if (f.area === "uploads") uploads++;
    }
    return { downloads, uploads };
  }, [list.data]);

  const areaFiles = useMemo(
    () => (list.data?.files ?? []).filter((f) => f.area === area),
    [list.data, area],
  );

  const filteredFiles = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return needle ? areaFiles.filter((f) => f.name.toLowerCase().includes(needle)) : areaFiles;
  }, [areaFiles, q]);

  if (!open) return null;

  const used = list.data?.used_bytes ?? 0;
  const quota = list.data?.quota_bytes ?? 0;
  const pct = quota > 0 ? Math.min(100, (used / quota) * 100) : 0;

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <button
        type="button"
        aria-label={t("common.close")}
        className="flex-1 cursor-default bg-kumo-overlay/45 backdrop-blur-[1px]"
        onClick={onClose}
      />
      <aside
        aria-label={t("workspace.filesTitle")}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        className="relative flex h-full w-full max-w-md flex-col border-l border-kumo-line bg-kumo-base shadow-xl"
      >
        <div className="flex items-center justify-between gap-3 border-b border-kumo-line px-5 py-4">
          <div className="flex min-w-0 items-center gap-2">
            <FolderSimpleIcon size={18} weight="duotone" className="shrink-0 text-kumo-brand" />
            <h2 className="m-0 truncate text-base font-semibold text-kumo-default">
              {t("workspace.filesTitle")}
            </h2>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={ArrowClockwiseIcon}
              aria-label={t("common.refresh")}
              loading={list.loading && list.data != null}
              onClick={list.reload}
            />
            <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={XIcon}
              aria-label={t("common.close")}
              onClick={onClose}
            />
          </div>
        </div>

        <div className="flex flex-col gap-3 border-b border-kumo-hairline px-5 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <Tabs
              variant="segmented"
              size="sm"
              value={area}
              onValueChange={(v) => setArea(v as TransferArea)}
              tabs={[
                {
                  value: "downloads",
                  label:
                    counts.downloads > 0
                      ? `${t("workspace.filesDownloads")} (${counts.downloads})`
                      : t("workspace.filesDownloads"),
                },
                {
                  value: "uploads",
                  label:
                    counts.uploads > 0
                      ? `${t("workspace.filesUploads")} (${counts.uploads})`
                      : t("workspace.filesUploads"),
                },
              ]}
            />
            <input ref={inputRef} type="file" multiple className="hidden" onChange={handleFileInputChange} />
            <Button
              size="sm"
              variant="primary"
              icon={UploadSimpleIcon}
              loading={uploading != null}
              className="shrink-0 whitespace-nowrap"
              onClick={() => inputRef.current?.click()}
            >
              {t("workspace.filesUploadBtn")}
            </Button>
          </div>

          <SearchInput
            value={q}
            onChange={setQ}
            placeholder={t("workspace.filesSearch")}
            className="max-w-full"
          />

          {uploading && (
            <div className="flex flex-col gap-1.5 rounded-lg bg-kumo-tint px-3 py-2 text-xs text-kumo-default">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium">
                  {uploading.total > 1
                    ? t("workspace.filesUploadingBatch", {
                        current: uploading.current,
                        total: uploading.total,
                        name: uploading.name,
                        pct: uploading.pct,
                      })
                    : t("workspace.filesUploading", { name: uploading.name, pct: uploading.pct })}
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  shape="square"
                  icon={XIcon}
                  aria-label={t("common.cancel")}
                  onClick={cancelUploads}
                />
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-kumo-recessed">
                <div
                  className="h-full rounded-full bg-kumo-brand transition-[width] duration-150"
                  style={{ width: `${Math.max(4, Math.min(100, uploading.pct))}%` }}
                />
              </div>
            </div>
          )}

          {quota > 0 && (
            <Meter
              label={t("workspace.filesQuota")}
              value={pct}
              customValue={t("workspace.filesQuotaValue", {
                used: formatBytes(used),
                quota: formatBytes(quota),
              })}
            />
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {area === "uploads" && (
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              className={cn(
                "mb-3 flex w-full cursor-pointer flex-col items-center justify-center gap-1.5 rounded-lg border-2 border-dashed px-4 py-4 text-center transition-colors",
                dragging
                  ? "border-kumo-brand bg-kumo-tint"
                  : "border-kumo-line bg-kumo-base hover:bg-kumo-tint",
              )}
            >
              <CloudArrowUpIcon
                size={24}
                weight="duotone"
                className={dragging ? "text-kumo-link" : "text-kumo-subtle"}
              />
              <span className="text-xs font-medium text-kumo-default">
                {dragging ? t("workspace.filesDropHere") : t("workspace.filesDropHint")}
              </span>
            </button>
          )}

          {list.error != null && <ErrorState error={list.error} onRetry={list.reload} />}
          {list.loading && !list.data ? (
            <Loading />
          ) : areaFiles.length === 0 ? (
            <Empty
              size="sm"
              icon={<FolderSimpleIcon size={36} weight="duotone" />}
              title={area === "downloads" ? t("workspace.filesEmptyDownloads") : t("workspace.filesEmptyUploads")}
              description={
                area === "downloads" ? t("workspace.filesEmptyDownloadsDesc") : t("workspace.filesEmptyUploadsDesc")
              }
            />
          ) : filteredFiles.length === 0 ? (
            <Empty
              size="sm"
              icon={<FolderSimpleIcon size={36} weight="duotone" />}
              title={t("workspace.filesNoMatches")}
              description={t("workspace.filesNoMatchesDesc")}
              contents={
                <Button size="sm" variant="secondary" onClick={() => setQ("")}>
                  {t("common.clear")}
                </Button>
              }
            />
          ) : (
            <div className="flex flex-col gap-2">
              {filteredFiles.map((f) => (
                <LayerCard
                  key={`${f.area}/${f.name}`}
                  className="flex flex-row items-center gap-3 px-3.5 py-2.5"
                >
                  <FileIcon size={18} weight="duotone" className="shrink-0 text-kumo-subtle" />
                  <div className="min-w-0 flex-1 text-left">
                    <div className="truncate text-sm font-medium text-kumo-default" title={f.name}>
                      {f.name}
                    </div>
                    <div className="flex items-center gap-2 text-xs text-kumo-subtle tabular-nums">
                      <span>{formatBytes(f.size)}</span>
                      <span>·</span>
                      <span>{formatRelative(f.modified_at, lang)}</span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <a
                      href={api.browsers.downloadHref(browserId, f.area, f.name)}
                      download={f.name}
                      aria-label={t("common.download")}
                      className="inline-flex size-6.5 items-center justify-center rounded-md text-kumo-subtle hover:bg-kumo-fill-hover hover:text-kumo-default"
                    >
                      <DownloadSimpleIcon size={15} />
                    </a>
                    <Button
                      size="sm"
                      variant="ghost"
                      shape="square"
                      icon={TrashIcon}
                      aria-label={t("common.delete")}
                      onClick={() => setDeleting(f)}
                    />
                  </div>
                </LayerCard>
              ))}
            </div>
          )}
        </div>

        {/* Full-drawer drag-and-drop overlay (works even on Downloads tab; auto-routes to Uploads) */}
        {dragging && (
          <div className="pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-xl border-2 border-dashed border-kumo-brand bg-kumo-base/90 p-6 backdrop-blur-xs">
            <div className="flex flex-col items-center gap-2 text-center">
              <CloudArrowUpIcon size={40} weight="duotone" className="text-kumo-link" />
              <span className="text-sm font-semibold text-kumo-default">{t("workspace.filesDropHere")}</span>
              <span className="max-w-xs text-xs text-kumo-subtle">{t("workspace.filesDropOverlayDesc")}</span>
            </div>
          </div>
        )}

        <ConfirmDialog
          open={deleting != null}
          onOpenChange={(o) => !o && setDeleting(null)}
          title={t("workspace.filesDeleteTitle", { name: deleting?.name ?? "" })}
          description={t("workspace.filesDeleteDesc")}
          onConfirm={async () => {
            if (!deleting) return;
            await api.browsers.deleteFile(browserId, deleting.area, deleting.name);
            toast.success(t("workspace.filesDeleted", { name: deleting.name }));
            list.reload();
          }}
        />
      </aside>
    </div>
  );
}
