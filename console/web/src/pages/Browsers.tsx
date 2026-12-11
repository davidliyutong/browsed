import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { Badge, Banner, Button, Empty, LayerCard, Select, Table, Tabs } from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  ArrowSquareOutIcon,
  BrowsersIcon,
  FolderSimpleIcon,
  GlobeIcon,
  PlayIcon,
  RowsIcon,
  SquaresFourIcon,
  StopIcon,
  UserIcon,
  UsersIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import { api, type Browser, type BrowserStatus } from "@/api";
import { useI18n } from "@/i18n";
import { useAsync } from "@/lib/hooks";
import { useUser } from "@/lib/session";
import { displayName } from "@/lib/format";
import { BROWSER_STATUSES } from "@/lib/catalog";
import { toast } from "@/lib/toast";
import { ErrorState, Loading, Page } from "@/components/Page";
import { SearchInput } from "@/components/SearchInput";
import { BrowserRoleBadge, BrowserStatusBadge } from "@/components/StatusBadge";

type ViewMode = "grid" | "list";
type StatusFilter = "all" | BrowserStatus;
const VIEW_KEY = "browsed.browsers.view";

function loadViewMode(): ViewMode {
  try {
    return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

export function BrowsersPage() {
  const { t, errMsg } = useI18n();
  const user = useUser();
  const navigate = useNavigate();
  const browsers = useAsync(() => api.browsers.list().then((r) => r.browsers), []);
  const [q, setQ] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [view, setView] = useState<ViewMode>(loadViewMode);

  const setViewMode = (v: string) => {
    const mode: ViewMode = v === "list" ? "list" : "grid";
    try {
      localStorage.setItem(VIEW_KEY, mode);
    } catch {
      // storage unavailable
    }
    setView(mode);
  };

  const hasFilters = q.trim() !== "" || statusFilter !== "all";
  const resetFilters = () => {
    setQ("");
    setStatusFilter("all");
  };

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = browsers.data ?? [];
    return list.filter((b) => {
      if (statusFilter !== "all" && b.status !== statusFilter) return false;
      if (
        needle &&
        !b.name.toLowerCase().includes(needle) &&
        !b.description.toLowerCase().includes(needle)
      ) {
        return false;
      }
      return true;
    });
  }, [browsers.data, q, statusFilter]);

  const statusItems = useMemo<Record<StatusFilter, string>>(
    () => ({
      all: t("browsers.statusAll"),
      ...(Object.fromEntries(BROWSER_STATUSES.map((s) => [s, t(`browserStatus.${s}`)])) as Record<
        BrowserStatus,
        string
      >),
    }),
    [t],
  );

  const lifecycle = async (b: Browser, action: "start" | "stop") => {
    setBusyId(b.id);
    try {
      const res = action === "start" ? await api.browsers.start(b.id) : await api.browsers.stop(b.id);
      toast.success(t(action === "start" ? "browsers.started" : "browsers.stopped", { name: b.name }));
      browsers.setData((prev) => prev?.map((item) => (item.id === b.id ? res.browser : item)));
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Page
      title={t("browsers.title")}
      description={t("browsers.subtitle")}
      actions={
        <>
          <Button
            variant="secondary"
            icon={ArrowClockwiseIcon}
            loading={browsers.loading && browsers.data != null}
            className="shrink-0 whitespace-nowrap"
            onClick={browsers.reload}
          >
            {t("common.refresh")}
          </Button>
          {user.role === "admin" && (
            <Button
              variant="primary"
              icon={BrowsersIcon}
              className="shrink-0 whitespace-nowrap"
              onClick={() => navigate("/admin/browsers")}
            >
              {t("browsers.manageAdmin")}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
          <SearchInput value={q} onChange={setQ} placeholder={t("browsers.searchPlaceholder")} />
          <Select
            aria-label={t("browsers.statusFilter")}
            className="w-40"
            value={statusFilter}
            onValueChange={(v) => setStatusFilter((v ?? "all") as StatusFilter)}
            items={statusItems}
          />
          {hasFilters && (
            <Button variant="ghost" size="sm" onClick={resetFilters}>
              {t("common.resetFilters")}
            </Button>
          )}
        </div>
        <Tabs
          variant="segmented"
          size="sm"
          value={view}
          onValueChange={setViewMode}
          tabs={[
            {
              value: "grid",
              label: (
                <span className="flex items-center gap-1.5">
                  <SquaresFourIcon size={14} />
                  {t("browsers.viewGrid")}
                </span>
              ),
            },
            {
              value: "list",
              label: (
                <span className="flex items-center gap-1.5">
                  <RowsIcon size={14} />
                  {t("browsers.viewList")}
                </span>
              ),
            },
          ]}
        />
      </div>

      {browsers.error != null && <ErrorState error={browsers.error} onRetry={browsers.reload} />}
      {browsers.loading && !browsers.data ? (
        <Loading />
      ) : browsers.data && browsers.data.length === 0 ? (
        <Empty
          icon={<GlobeIcon size={48} weight="duotone" />}
          title={t("browsers.emptyTitle")}
          description={user.role === "admin" ? t("browsers.emptyAdminDesc") : t("browsers.emptyDesc")}
          contents={
            user.role === "admin" && (
              <Button variant="primary" icon={BrowsersIcon} onClick={() => navigate("/admin/browsers")}>
                {t("browsers.manageAdmin")}
              </Button>
            )
          }
        />
      ) : filtered.length === 0 ? (
        <Empty
          icon={<GlobeIcon size={40} weight="duotone" />}
          title={t("browsers.noMatchesTitle")}
          description={t("browsers.noMatchesDesc")}
          contents={
            <Button variant="secondary" onClick={resetFilters}>
              {t("common.resetFilters")}
            </Button>
          }
        />
      ) : view === "grid" ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {filtered.map((b) => (
            <BrowserCard
              key={b.id}
              browser={b}
              busy={busyId === b.id}
              onOpen={() => navigate(`/browsers/${b.id}`)}
              onStart={() => lifecycle(b, "start")}
              onStop={() => lifecycle(b, "stop")}
            />
          ))}
        </div>
      ) : (
        <LayerCard className="p-0">
          <div className="overflow-x-auto">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>{t("common.name")}</Table.Head>
                  <Table.Head>{t("common.status")}</Table.Head>
                  <Table.Head>{t("adminBrowsers.kind")}</Table.Head>
                  <Table.Head>{t("common.role")}</Table.Head>
                  <Table.Head>{t("adminBrowsers.online")}</Table.Head>
                  <Table.Head className="w-48 text-right">{t("common.actions")}</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {filtered.map((b) => {
                  const isBusy = busyId === b.id;
                  const canStart = b.can_manage && (b.status === "stopped" || b.status === "error");
                  const canStop = b.can_manage && b.status === "running";
                  return (
                    <Table.Row key={b.id}>
                      <Table.Cell>
                        <div className="flex items-center gap-2 font-medium text-kumo-default">
                          <GlobeIcon size={18} weight="duotone" className="shrink-0 text-kumo-subtle" />
                          <span className="truncate">{b.name}</span>
                        </div>
                        {b.description && (
                          <div className="mt-0.5 max-w-md truncate pl-6 text-xs text-kumo-subtle">{b.description}</div>
                        )}
                      </Table.Cell>
                      <Table.Cell>
                        <BrowserStatusBadge status={b.status} />
                      </Table.Cell>
                      <Table.Cell>
                        <Badge variant="outline">{t(`browserKind.${b.kind}`)}</Badge>
                      </Table.Cell>
                      <Table.Cell>
                        <BrowserRoleBadge role={b.role} />
                      </Table.Cell>
                      <Table.Cell>
                        <div className="flex flex-col gap-0.5 text-xs">
                          <span className="text-kumo-default tabular-nums">
                            {t("browsers.onlineCount", { n: b.online_count })}
                          </span>
                          <span className="text-kumo-subtle">
                            {b.controller
                              ? t("browsers.controller", { name: displayName(b.controller) })
                              : t("browsers.controllerIdle")}
                          </span>
                        </div>
                      </Table.Cell>
                      <Table.Cell className="text-right">
                        <div className="flex items-center justify-end gap-2">
                          {canStart && (
                            <Button
                              size="sm"
                              variant="secondary"
                              icon={PlayIcon}
                              loading={isBusy}
                              className="shrink-0 whitespace-nowrap"
                              onClick={() => lifecycle(b, "start")}
                            >
                              {t("browsers.start")}
                            </Button>
                          )}
                          {canStop && (
                            <Button
                              size="sm"
                              variant="secondary"
                              icon={StopIcon}
                              loading={isBusy}
                              className="shrink-0 whitespace-nowrap"
                              onClick={() => lifecycle(b, "stop")}
                            >
                              {t("browsers.stop")}
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="primary"
                            icon={ArrowSquareOutIcon}
                            disabled={b.status !== "running"}
                            className="shrink-0 whitespace-nowrap"
                            onClick={() => navigate(`/browsers/${b.id}`)}
                          >
                            {t("common.open")}
                          </Button>
                        </div>
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </div>
        </LayerCard>
      )}
    </Page>
  );
}

function BrowserCard({
  browser: b,
  busy,
  onOpen,
  onStart,
  onStop,
}: {
  browser: Browser;
  busy: boolean;
  onOpen: () => void;
  onStart: () => void;
  onStop: () => void;
}) {
  const { t } = useI18n();
  const canStart = b.can_manage && (b.status === "stopped" || b.status === "error");
  const canStop = b.can_manage && b.status === "running";

  return (
    <LayerCard className="flex flex-col p-0">
      <LayerCard.Primary className="flex flex-1 flex-col gap-3 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-kumo-tint text-kumo-brand">
              <GlobeIcon size={20} weight="duotone" />
            </div>
            <div className="min-w-0">
              <h2 className="m-0 truncate text-base font-semibold text-kumo-default">{b.name}</h2>
              <p className="m-0 truncate text-xs text-kumo-subtle">
                {b.config.width}×{b.config.height} · {t(`browserKind.${b.kind}`)}
              </p>
            </div>
          </div>
          <BrowserStatusBadge status={b.status} />
        </div>

        {b.description && <p className="m-0 line-clamp-2 text-sm text-kumo-subtle">{b.description}</p>}

        <div className="flex flex-wrap items-center gap-1.5">
          <BrowserRoleBadge role={b.role} />
          <Badge variant="outline">{t(`browserKind.${b.kind}`)}</Badge>
          {b.files_enabled && (
            <Badge variant="secondary" icon={FolderSimpleIcon}>
              {t("browsers.filesEnabled")}
            </Badge>
          )}
        </div>

        {b.status === "error" && b.last_error && (
          <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={b.last_error} />
        )}

        <div className="mt-auto flex flex-wrap items-center gap-x-4 gap-y-1 pt-2 text-xs text-kumo-subtle">
          <span className="flex items-center gap-1.5 tabular-nums">
            <UsersIcon size={14} />
            {t("browsers.onlineCount", { n: b.online_count })}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            <UserIcon size={14} className="shrink-0" />
            <span className="truncate">
              {b.controller
                ? t("browsers.controller", { name: displayName(b.controller) })
                : t("browsers.controllerIdle")}
            </span>
          </span>
        </div>
      </LayerCard.Primary>

      <LayerCard.Secondary className="flex items-center justify-between gap-2 px-5 py-3">
        <div className="flex items-center gap-2">
          {canStart && (
            <Button
              size="sm"
              variant="secondary"
              icon={PlayIcon}
              loading={busy}
              className="shrink-0 whitespace-nowrap"
              onClick={onStart}
            >
              {t("browsers.start")}
            </Button>
          )}
          {canStop && (
            <Button
              size="sm"
              variant="secondary"
              icon={StopIcon}
              loading={busy}
              className="shrink-0 whitespace-nowrap"
              onClick={onStop}
            >
              {t("browsers.stop")}
            </Button>
          )}
        </div>
        <Button
          size="sm"
          variant="primary"
          icon={ArrowSquareOutIcon}
          disabled={b.status !== "running"}
          className="shrink-0 whitespace-nowrap"
          onClick={onOpen}
        >
          {t("common.open")}
        </Button>
      </LayerCard.Secondary>
    </LayerCard>
  );
}
