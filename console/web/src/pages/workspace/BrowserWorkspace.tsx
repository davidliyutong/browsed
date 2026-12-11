import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { useNavigate, useParams } from "react-router";
import { Badge, Button, DropdownMenu, Empty, Loader, Popover, Tooltip, TooltipProvider } from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  ArrowLeftIcon,
  ArrowsInSimpleIcon,
  ArrowsOutSimpleIcon,
  CaretDownIcon,
  CaretUpIcon,
  CloudArrowUpIcon,
  CursorClickIcon,
  FolderSimpleIcon,
  HandPalmIcon,
  LockSimpleIcon,
  MonitorIcon,
  PlayIcon,
  SignInIcon,
  UsersIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import { api, type Browser, type BrowserRole, type Participant } from "@/api";
import { useI18n } from "@/i18n";
import { useAsync, useDocumentTitle } from "@/lib/hooks";
import { useSession } from "@/lib/session";
import { displayName } from "@/lib/format";
import { copyText, toast } from "@/lib/toast";
import { ErrorState, Loading } from "@/components/Page";
import { SearchInput } from "@/components/SearchInput";
import { BrowserRoleBadge, BrowserStatusBadge } from "@/components/StatusBadge";
import { ClipboardPopover } from "./ClipboardPopover";
import { FilesDrawer } from "./FilesDrawer";
import { StreamViewport } from "./stream/StreamViewport";
import type {
  CloseOverlayCode,
  DisplayMode,
  StreamPhase,
  StreamViewportHandle,
  TerminalCloseCode,
} from "./stream/types";
import { canInteractForCollabMode, useBrowserControl } from "./useBrowserControl";

export function BrowserWorkspacePage() {
  const { id } = useParams<{ id: string }>();
  const { t, errMsg } = useI18n();
  const { info, refresh: refreshSession } = useSession();
  const navigate = useNavigate();

  const browserState = useAsync(
    () => (id ? api.browsers.get(id) : Promise.reject(new Error("Missing browser id"))),
    [id],
  );
  const browser = browserState.data?.browser ?? null;

  useDocumentTitle(browser?.name ?? t("nav.browsers"), info.name);

  const [toolbarCollapsed, setToolbarCollapsed] = useState(false);
  const [displayMode, setDisplayMode] = useState<DisplayMode>("fit");
  const [dynamicResize, setDynamicResize] = useState(true);
  const [filesOpen, setFilesOpen] = useState(false);
  const [pendingDropFiles, setPendingDropFiles] = useState<File[] | null>(null);
  const [workspaceDragging, setWorkspaceDragging] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [remoteClipboard, setRemoteClipboard] = useState("");
  const [streamPhase, setStreamPhase] = useState<StreamPhase>("connecting");
  const [closeCode, setCloseCode] = useState<CloseOverlayCode | null>(null);
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<StreamViewportHandle>(null);
  const dragDepthRef = useRef(0);

  // Reset per-browser transient workspace state when navigating between browsers.
  useEffect(() => {
    setFilesOpen(false);
    setPendingDropFiles(null);
    setWorkspaceDragging(false);
    dragDepthRef.current = 0;
    setRemoteClipboard("");
    setStreamPhase("connecting");
    setCloseCode(null);
  }, [id]);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(document.fullscreenElement != null);
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  const handleTerminalClose = useCallback(
    (code: TerminalCloseCode) => {
      setStreamPhase("closed");
      setCloseCode((prev) => prev ?? code);
      if (code === 4001) {
        refreshSession().catch(() => undefined);
      }
    },
    [refreshSession],
  );

  const handleControlLost = useCallback(
    (nextController: Participant) => {
      toast.info(t("browsers.controller", { name: displayName(nextController.user) }));
    },
    [t],
  );

  const handleServerError = useCallback((message: string) => {
    toast.error(message);
  }, []);

  const browserId = browser?.id ?? null;
  const streamEnabled = Boolean(browserId && browser?.status === "running" && closeCode == null);

  const { controlState, sendControl } = useBrowserControl({
    browserId,
    enabled: streamEnabled,
    reconnectNonce,
    onTerminalClose: handleTerminalClose,
    onControlLost: handleControlLost,
    onServerError: handleServerError,
  });

  const effectiveRole: BrowserRole = controlState?.role ?? browser?.role ?? "viewer";
  const effectiveCollabMode = controlState?.collabMode ?? browser?.collab_mode ?? "exclusive";
  const participants = controlState?.participants ?? browserState.data?.participants ?? [];
  const isController = Boolean(
    controlState &&
      controlState.selfSessionId === controlState.controllerSessionId,
  );
  const canInteract = canInteractForCollabMode(effectiveCollabMode, effectiveRole, isController);
  const canInteractRef = useRef(canInteract);
  canInteractRef.current = canInteract;

  const allowDynamicResize = Boolean(browser?.config.allow_dynamic_resize);
  const canUseFiles = effectiveRole === "operator" && Boolean(browser?.files_enabled);

  const handleRemoteClipboard = useCallback((text: string) => {
    setRemoteClipboard(text);
    if (canInteractRef.current && text) {
      copyText(text).catch(() => undefined);
    }
  }, []);

  const handlePhaseChange = useCallback((phase: StreamPhase) => {
    setStreamPhase(phase);
    if (phase === "connected") {
      setCloseCode(null);
    }
  }, []);

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (rootRef.current) {
        await rootRef.current.requestFullscreen();
      }
    } catch {
      // Browser may reject fullscreen outside a trusted gesture.
    }
  };

  const takeControl = () => {
    if (sendControl({ type: "take_control" })) {
      toast.success(t("workspace.controlTaken"));
    }
  };

  const releaseControl = () => {
    if (sendControl({ type: "release_control" })) {
      toast.info(t("workspace.controlReleased"));
    }
  };

  const sendClipboard = (text: string) => {
    if (!canInteract) return;
    viewportRef.current?.sendClipboard(text);
  };

  const blurCanvas = useCallback((open: boolean) => {
    if (open) viewportRef.current?.blur();
  }, []);

  const handleStartBrowser = async () => {
    if (!browser) return;
    setStarting(true);
    try {
      const res = await api.browsers.start(browser.id);
      toast.success(t("browsers.started", { name: browser.name }));
      browserState.setData((prev) => (prev ? { ...prev, browser: res.browser } : prev));
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setStarting(false);
    }
  };

  const handleReloadState = () => {
    setCloseCode(null);
    browserState.reload();
    setReconnectNonce((n) => n + 1);
  };

  // Drag-and-drop files onto the workspace stage (active operators when files are enabled).
  const canDropToWorkspace = canUseFiles && !filesOpen && browser?.status === "running" && closeCode == null;

  const onWorkspaceDragEnter = (e: DragEvent) => {
    if (!canDropToWorkspace || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setWorkspaceDragging(true);
  };

  const onWorkspaceDragOver = (e: DragEvent) => {
    if (!canDropToWorkspace || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const onWorkspaceDragLeave = () => {
    if (!workspaceDragging) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setWorkspaceDragging(false);
  };

  const onWorkspaceDrop = (e: DragEvent) => {
    if (!canDropToWorkspace || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setWorkspaceDragging(false);
    const dropped = Array.from(e.dataTransfer.files).filter((f) => f.size > 0 || f.type !== "");
    if (dropped.length === 0) return;
    viewportRef.current?.blur();
    setPendingDropFiles(dropped);
    setFilesOpen(true);
  };

  const consumePendingDropFiles = useCallback(() => {
    setPendingDropFiles(null);
  }, []);

  const activeController = useMemo(
    () => participants.find((p) => p.is_controller) ?? null,
    [participants],
  );

  if (browserState.loading && !browser) {
    return (
      <div className="flex h-svh items-center justify-center bg-kumo-canvas">
        <Loading />
      </div>
    );
  }

  if (browserState.error != null && !browser) {
    return (
      <div className="mx-auto flex h-svh max-w-lg flex-col justify-center gap-4 p-6">
        <ErrorState error={browserState.error} onRetry={browserState.reload} />
        <div>
          <Button variant="secondary" icon={ArrowLeftIcon} onClick={() => navigate("/browsers")}>
            {t("workspace.back")}
          </Button>
        </div>
      </div>
    );
  }

  if (!browser) return null;

  return (
    <TooltipProvider>
      <div
        ref={rootRef}
        onDragEnter={onWorkspaceDragEnter}
        onDragOver={onWorkspaceDragOver}
        onDragLeave={onWorkspaceDragLeave}
        onDrop={onWorkspaceDrop}
        className="relative flex h-svh w-full flex-col overflow-hidden bg-kumo-canvas"
      >
        {/* Collapsible Kumo top toolbar */}
        {!toolbarCollapsed ? (
          <header className="flex h-12 shrink-0 items-center gap-2 border-b border-kumo-line bg-kumo-base px-2.5 md:px-3.5">
            <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={ArrowLeftIcon}
              aria-label={t("workspace.back")}
              onClick={() => navigate("/browsers")}
            />

            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-sm font-semibold text-kumo-default">{browser.name}</span>
              <BrowserStatusBadge status={browser.status} />
            </div>

            <div className="mx-0.5 hidden h-4 w-px shrink-0 bg-kumo-hairline sm:block" />

            {/* Live participants list & popover */}
            <ParticipantsPopover
              participants={participants}
              selfSessionId={controlState?.selfSessionId ?? null}
              activeController={activeController}
              onOpenChange={blurCanvas}
            />

            <div className="flex-1" />

            {/* Control handoff button (operator) or View-Only lock badge (viewer) */}
            <div className="flex shrink-0 items-center gap-2">
              {effectiveRole === "viewer" ? (
                <Tooltip content={t("workspace.viewOnlyTooltip")}>
                  <span className="inline-flex">
                    <Badge variant="neutral" icon={LockSimpleIcon}>
                      {t("workspace.viewOnly")}
                    </Badge>
                  </span>
                </Tooltip>
              ) : canInteract ? (
                <div className="flex items-center gap-2">
                  <Badge variant="success" appearance="dot" className="hidden whitespace-nowrap sm:inline-flex">
                    {t("workspace.inControl")}
                  </Badge>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={HandPalmIcon}
                    aria-label={t("workspace.releaseControl")}
                    className="shrink-0 whitespace-nowrap"
                    onClick={releaseControl}
                  >
                    <span className="hidden sm:inline">{t("workspace.releaseControl")}</span>
                  </Button>
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  icon={CursorClickIcon}
                  disabled={browser.status !== "running" || streamPhase === "closed"}
                  className="shrink-0 whitespace-nowrap"
                  onClick={takeControl}
                >
                  {t("workspace.takeControl")}
                </Button>
              )}

              <div className="hidden h-4 w-px shrink-0 bg-kumo-hairline sm:block" />

              <div className="flex items-center gap-1">
                {/* Clipboard popover */}
                <ClipboardPopover
                  canControl={canInteract}
                  remoteText={remoteClipboard}
                  onSend={sendClipboard}
                  onOpenChange={blurCanvas}
                />

                {/* Files drawer toggle (operator + files_enabled) */}
                {canUseFiles && (
                  <Button
                    variant={filesOpen ? "secondary" : "ghost"}
                    size="sm"
                    icon={FolderSimpleIcon}
                    aria-label={t("workspace.files")}
                    className="shrink-0 whitespace-nowrap"
                    onClick={() => {
                      const next = !filesOpen;
                      blurCanvas(next);
                      setFilesOpen(next);
                    }}
                  >
                    <span className="hidden md:inline">{t("workspace.files")}</span>
                  </Button>
                )}

                {/* Display scaling & dynamic resize menu */}
                <DropdownMenu onOpenChange={blurCanvas}>
                  <DropdownMenu.Trigger
                    render={
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={MonitorIcon}
                        aria-label={t("workspace.display")}
                        className="shrink-0 whitespace-nowrap"
                      >
                        <span className="hidden lg:inline">{t("workspace.display")}</span>
                      </Button>
                    }
                  />
                  <DropdownMenu.Content align="end">
                    <DropdownMenu.RadioGroup
                      value={displayMode}
                      onValueChange={(v) => setDisplayMode(v as DisplayMode)}
                    >
                      <DropdownMenu.RadioItem value="fit" closeOnClick>
                        {t("workspace.displayFit")}
                        <DropdownMenu.RadioItemIndicator />
                      </DropdownMenu.RadioItem>
                      <DropdownMenu.RadioItem value="actual" closeOnClick>
                        {t("workspace.displayActual")}
                        <DropdownMenu.RadioItemIndicator />
                      </DropdownMenu.RadioItem>
                    </DropdownMenu.RadioGroup>
                    {allowDynamicResize && effectiveRole === "operator" && (
                      <>
                        <DropdownMenu.Separator />
                        <DropdownMenu.CheckboxItem
                          checked={dynamicResize}
                          disabled={!canInteract}
                          onCheckedChange={(checked) => setDynamicResize(Boolean(checked))}
                        >
                          {t("workspace.displayDynamicResize")}
                        </DropdownMenu.CheckboxItem>
                      </>
                    )}
                  </DropdownMenu.Content>
                </DropdownMenu>

                {/* Fullscreen toggle */}
                <Button
                  variant="ghost"
                  size="sm"
                  shape="square"
                  icon={isFullscreen ? ArrowsInSimpleIcon : ArrowsOutSimpleIcon}
                  aria-label={isFullscreen ? t("workspace.exitFullscreen") : t("workspace.fullscreen")}
                  onClick={toggleFullscreen}
                />

                {/* Collapse toolbar button */}
                <Button
                  variant="ghost"
                  size="sm"
                  shape="square"
                  icon={CaretUpIcon}
                  aria-label={t("workspace.hideToolbar")}
                  onClick={() => setToolbarCollapsed(true)}
                />
              </div>
            </div>
          </header>
        ) : (
          <div className="pointer-events-none absolute top-2 left-1/2 z-30 -translate-x-1/2">
            <Button
              size="xs"
              variant="secondary"
              icon={CaretDownIcon}
              aria-label={t("workspace.showToolbar")}
              className="pointer-events-auto whitespace-nowrap shadow-md"
              onClick={() => setToolbarCollapsed(false)}
            >
              {browser.name}
            </Button>
          </div>
        )}

        {/* Main Protocol-Dispatched Viewport Stage */}
        <div className="relative min-h-0 flex-1 overflow-hidden bg-kumo-recessed">
          {browser.status !== "running" ? (
            <div className="flex h-full items-center justify-center p-6">
              <div className="w-full max-w-md rounded-xl bg-kumo-base p-6 ring ring-kumo-line">
                <Empty
                  size="sm"
                  icon={<MonitorIcon size={40} weight="duotone" />}
                  title={t("workspace.stoppedTitle")}
                  description={
                    browser.last_error ||
                    t("workspace.stoppedDesc", { status: t(`browserStatus.${browser.status}`) })
                  }
                  contents={
                    <div className="flex flex-wrap justify-center gap-2">
                      {browser.can_manage && (browser.status === "stopped" || browser.status === "error") && (
                        <Button
                          variant="primary"
                          icon={PlayIcon}
                          loading={starting}
                          onClick={handleStartBrowser}
                        >
                          {t("workspace.startBrowser")}
                        </Button>
                      )}
                      <Button variant="secondary" icon={ArrowLeftIcon} onClick={() => navigate("/browsers")}>
                        {t("workspace.back")}
                      </Button>
                    </div>
                  }
                />
              </div>
            </div>
          ) : (
            <>
              <StreamViewport
                ref={viewportRef}
                browserId={browser.id}
                protocol={browser.stream_protocol}
                enabled={streamEnabled}
                reconnectNonce={reconnectNonce}
                canInteract={canInteract}
                displayMode={displayMode}
                allowDynamicResize={allowDynamicResize}
                dynamicResize={dynamicResize}
                onPhaseChange={handlePhaseChange}
                onClipboard={handleRemoteClipboard}
                onTerminalClose={handleTerminalClose}
              />

              {/* Connecting / Reconnecting overlay */}
              {(streamPhase === "connecting" || streamPhase === "reconnecting") && closeCode == null && (
                <div className="absolute inset-0 z-20 flex items-center justify-center bg-kumo-canvas/80 backdrop-blur-xs">
                  <div className="flex flex-col items-center gap-3 rounded-xl bg-kumo-base px-6 py-5 shadow-md ring ring-kumo-line">
                    <Loader size={24} />
                    <span className="text-sm font-medium text-kumo-default">
                      {streamPhase === "reconnecting"
                        ? t("workspace.reconnecting")
                        : t("workspace.connecting")}
                    </span>
                    {streamPhase === "reconnecting" && (
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={ArrowClockwiseIcon}
                        onClick={() => setReconnectNonce((n) => n + 1)}
                      >
                        {t("workspace.reconnect")}
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {/* Workspace drag-and-drop file upload overlay */}
              {workspaceDragging && (
                <div className="pointer-events-none absolute inset-4 z-30 flex items-center justify-center rounded-xl border-2 border-dashed border-kumo-brand bg-kumo-base/85 p-6 backdrop-blur-xs">
                  <div className="flex flex-col items-center gap-2 text-center">
                    <CloudArrowUpIcon size={44} weight="duotone" className="text-kumo-link" />
                    <span className="text-base font-semibold text-kumo-default">
                      {t("workspace.filesDropHere")}
                    </span>
                    <span className="max-w-sm text-xs text-kumo-subtle">
                      {t("workspace.filesDropOverlayDesc")}
                    </span>
                  </div>
                </div>
              )}

              {/* Application close code overlay (4001 / 4003 / 4004 / 4008) */}
              {closeCode != null && (
                <CloseOverlay
                  code={closeCode}
                  browser={browser}
                  onReload={handleReloadState}
                  onReconnect={() => {
                    setCloseCode(null);
                    setReconnectNonce((n) => n + 1);
                  }}
                  onSignIn={() =>
                    navigate(`/login?redirect=${encodeURIComponent(`/browsers/${browser.id}`)}`, {
                      replace: true,
                    })
                  }
                  onBack={() => navigate("/browsers")}
                />
              )}
            </>
          )}
        </div>

        {canUseFiles && (
          <FilesDrawer
            browserId={browser.id}
            open={filesOpen}
            onClose={() => setFilesOpen(false)}
            pendingFiles={pendingDropFiles}
            onConsumePendingFiles={consumePendingDropFiles}
          />
        )}
      </div>
    </TooltipProvider>
  );
}

function ParticipantsPopover({
  participants,
  selfSessionId,
  activeController,
  onOpenChange,
}: {
  participants: Participant[];
  selfSessionId: string | null;
  activeController: Participant | null;
  onOpenChange?: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const [filter, setFilter] = useState("");

  const sorted = useMemo(() => {
    return [...participants].sort((a, b) => {
      if (a.is_controller !== b.is_controller) return a.is_controller ? -1 : 1;
      const aMe = a.session_id === selfSessionId;
      const bMe = b.session_id === selfSessionId;
      if (aMe !== bMe) return aMe ? -1 : 1;
      if (a.role !== b.role) return a.role === "operator" ? -1 : 1;
      return displayName(a.user).localeCompare(displayName(b.user));
    });
  }, [participants, selfSessionId]);

  const filtered = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return sorted;
    return sorted.filter(
      (p) =>
        p.user.username.toLowerCase().includes(needle) ||
        (p.user.display_name ?? "").toLowerCase().includes(needle),
    );
  }, [sorted, filter]);

  const visible = sorted.slice(0, 4);
  const extra = Math.max(0, sorted.length - visible.length);

  return (
    <Popover.Root
      onOpenChange={(open) => {
        if (!open) setFilter("");
        onOpenChange?.(open);
      }}
    >
      <Popover.Trigger
        render={
          <button
            type="button"
            className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs text-kumo-subtle hover:bg-kumo-fill-hover hover:text-kumo-default"
            aria-label={t("workspace.participants", { n: participants.length })}
          >
            <UsersIcon size={15} className="shrink-0" />
            <div className="flex items-center -space-x-1">
              {visible.map((p) => {
                const name = displayName(p.user);
                return (
                  <span
                    key={p.session_id}
                    title={name}
                    className={
                      p.is_controller
                        ? "flex size-5 items-center justify-center rounded-full bg-kumo-brand text-[10px] font-semibold text-kumo-inverse uppercase ring-2 ring-kumo-base"
                        : "flex size-5 items-center justify-center rounded-full bg-kumo-tint text-[10px] font-semibold text-kumo-default uppercase ring-2 ring-kumo-base"
                    }
                  >
                    {name.slice(0, 1)}
                  </span>
                );
              })}
              {extra > 0 && (
                <span className="flex size-5 items-center justify-center rounded-full bg-kumo-tint text-[10px] font-medium text-kumo-subtle ring-2 ring-kumo-base">
                  +{extra}
                </span>
              )}
            </div>
            <Badge variant="secondary" className="tabular-nums">
              {participants.length}
            </Badge>
            <span className="hidden max-w-40 truncate sm:inline">
              {activeController
                ? t("browsers.controller", { name: displayName(activeController.user) })
                : t("browsers.onlineCount", { n: participants.length })}
            </span>
          </button>
        }
      />
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={8}>
          <Popover.Popup className="w-80 max-w-[92vw] rounded-lg bg-kumo-base p-3.5 shadow-lg ring ring-kumo-line">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <Popover.Title className="m-0 text-xs font-semibold tracking-wide text-kumo-subtle uppercase">
                {t("workspace.participantsTitle")}
              </Popover.Title>
              <Badge variant="secondary" className="tabular-nums">
                {participants.length}
              </Badge>
            </div>

            {participants.length >= 8 && (
              <div className="mb-2.5">
                <SearchInput
                  value={filter}
                  onChange={setFilter}
                  placeholder={t("workspace.participantsSearch")}
                  className="max-w-full"
                />
              </div>
            )}

            {participants.length === 0 ? (
              <p className="m-0 text-xs text-kumo-subtle">{t("workspace.noParticipants")}</p>
            ) : filtered.length === 0 ? (
              <p className="m-0 py-3 text-center text-xs text-kumo-subtle">
                {t("workspace.participantsNoMatch")}
              </p>
            ) : (
              <ul className="m-0 flex max-h-72 list-none flex-col gap-2 overflow-y-auto overscroll-contain p-0 pr-0.5">
                {filtered.map((p) => {
                  const name = displayName(p.user);
                  const isMe = p.session_id === selfSessionId;
                  return (
                    <li key={p.session_id} className="flex items-center justify-between gap-2 text-sm">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={
                            p.is_controller
                              ? "flex size-6 shrink-0 items-center justify-center rounded-full bg-kumo-brand text-xs font-semibold text-kumo-inverse uppercase"
                              : "flex size-6 shrink-0 items-center justify-center rounded-full bg-kumo-tint text-xs font-semibold text-kumo-default uppercase"
                          }
                        >
                          {name.slice(0, 1)}
                        </span>
                        <div className="min-w-0">
                          <div className="truncate font-medium text-kumo-default">
                            {name}
                            {isMe && (
                              <span className="ml-1 font-normal text-kumo-subtle">({t("common.you")})</span>
                            )}
                          </div>
                          <div className="truncate text-xs text-kumo-subtle">@{p.user.username}</div>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {p.is_controller && <Badge variant="success">{t("workspace.controlling")}</Badge>}
                        <BrowserRoleBadge role={p.role} />
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function CloseOverlay({
  code,
  browser,
  onReload,
  onReconnect,
  onSignIn,
  onBack,
}: {
  code: CloseOverlayCode;
  browser: Browser;
  onReload: () => void;
  onReconnect: () => void;
  onSignIn: () => void;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const titleKey =
    code === 4001
      ? "workspace.close.4001.title"
      : code === 4003
        ? "workspace.close.4003.title"
        : code === 4004
          ? "workspace.close.4004.title"
          : code === 4008
            ? "workspace.close.4008.title"
            : "workspace.close.default.title";
  const descKey =
    code === 4001
      ? "workspace.close.4001.desc"
      : code === 4003
        ? "workspace.close.4003.desc"
        : code === 4004
          ? "workspace.close.4004.desc"
          : code === 4008
            ? "workspace.close.4008.desc"
            : "workspace.close.default.desc";

  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center bg-kumo-canvas/85 p-6 backdrop-blur-xs">
      <div className="w-full max-w-md rounded-xl bg-kumo-base p-6 shadow-lg ring ring-kumo-line">
        <Empty
          size="sm"
          icon={<WarningCircleIcon size={40} weight="duotone" className="text-kumo-danger" />}
          title={t(titleKey)}
          description={t(descKey)}
          contents={
            <div className="flex flex-wrap justify-center gap-2">
              {code === 4001 ? (
                <Button variant="primary" icon={SignInIcon} onClick={onSignIn}>
                  {t("workspace.signIn")}
                </Button>
              ) : code === 4003 || code === 4004 ? (
                <Button variant="primary" icon={ArrowClockwiseIcon} onClick={onReload}>
                  {t("workspace.reloadState")}
                </Button>
              ) : (
                <Button variant="primary" icon={ArrowClockwiseIcon} onClick={onReconnect}>
                  {t("workspace.reconnect")}
                </Button>
              )}
              <Button variant="secondary" icon={ArrowLeftIcon} onClick={onBack}>
                {t("workspace.back")}
              </Button>
            </div>
          }
        />
        <div className="mt-3 text-center font-mono text-xs text-kumo-subtle">
          {browser.name} · {code}
        </div>
      </div>
    </div>
  );
}
