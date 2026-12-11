import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Badge, Button, Checkbox, DropdownMenu, Empty, Input, LayerCard, Select, Switch, Table } from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  ArrowSquareOutIcon,
  DotsThreeIcon,
  GlobeIcon,
  PencilSimpleIcon,
  PlayIcon,
  PlusIcon,
  StopIcon,
  TrashIcon,
  UserPlusIcon,
  UsersThreeIcon,
} from "@phosphor-icons/react";
import {
  api,
  type Browser,
  type BrowserConfig,
  type BrowserKind,
  type BrowserRole,
  type BrowserStatus,
  type CollabMode,
  type DefaultBrowserSettings,
  type User,
} from "@/api";
import { useI18n } from "@/i18n";
import { useAsync } from "@/lib/hooks";
import { BROWSER_NAME_RE, displayName } from "@/lib/format";
import { BROWSER_KINDS, BROWSER_STATUSES, COLLAB_MODES } from "@/lib/catalog";
import { toast } from "@/lib/toast";
import { ErrorState, Loading, Page } from "@/components/Page";
import { DeleteResourceDialog, FormDialog } from "@/components/Dialogs";
import { MfaBanner } from "@/components/MfaBanner";
import { ImagePicker, LocalePicker, TimezonePicker, UserPicker } from "@/components/Pickers";
import { SearchInput } from "@/components/SearchInput";
import { BrowserStatusBadge } from "@/components/StatusBadge";

const FALLBACK_DEFAULTS: DefaultBrowserSettings = {
  image: "",
  width: 1440,
  height: 900,
  allow_dynamic_resize: true,
  memory_mb: 2048,
  cpu_cores: 2,
  shm_mb: 1024,
  start_url: "about:blank",
  timezone: "UTC",
  locale: "en-US",
  transfer_quota_mb: 2048,
};

type StatusFilter = "all" | BrowserStatus;

export function AdminBrowsersPage() {
  const { t, errMsg } = useI18n();
  const navigate = useNavigate();
  const browsers = useAsync(() => api.browsers.list().then((r) => r.browsers), []);
  const settings = useAsync(() => api.admin.settings(), []);

  const [q, setQ] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Browser | null>(null);
  const [membersFor, setMembersFor] = useState<Browser | null>(null);
  const [deleting, setDeleting] = useState<Browser | null>(null);
  const [deleteData, setDeleteData] = useState(true);

  const hasFilters = q.trim() !== "" || statusFilter !== "all";
  const resetFilters = () => {
    setQ("");
    setStatusFilter("all");
  };

  const existingImages = useMemo(
    () => Array.from(new Set((browsers.data ?? []).map((b) => b.image).filter(Boolean))),
    [browsers.data],
  );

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

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = browsers.data ?? [];
    return list.filter((b) => {
      if (statusFilter !== "all" && b.status !== statusFilter) return false;
      if (
        needle &&
        !b.name.toLowerCase().includes(needle) &&
        !b.description.toLowerCase().includes(needle) &&
        !b.image.toLowerCase().includes(needle)
      ) {
        return false;
      }
      return true;
    });
  }, [browsers.data, q, statusFilter]);

  const runLifecycle = async (b: Browser, action: "start" | "stop" | "restart") => {
    setBusyId(b.id);
    try {
      const res =
        action === "start"
          ? await api.browsers.start(b.id)
          : action === "stop"
            ? await api.browsers.stop(b.id)
            : await api.browsers.restart(b.id);
      toast.success(
        t(
          action === "start" ? "browsers.started" : action === "stop" ? "browsers.stopped" : "browsers.restarted",
          { name: b.name },
        ),
      );
      browsers.setData((prev) => prev?.map((item) => (item.id === b.id ? res.browser : item)));
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Page
      title={t("adminBrowsers.title")}
      description={t("adminBrowsers.subtitle")}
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
          <Button
            variant="primary"
            icon={PlusIcon}
            className="shrink-0 whitespace-nowrap"
            onClick={() => setCreating(true)}
          >
            {t("adminBrowsers.create")}
          </Button>
        </>
      }
    >
      <MfaBanner />
      <div className="flex flex-wrap items-center gap-2.5">
        <SearchInput value={q} onChange={setQ} placeholder={t("adminBrowsers.search")} />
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
      {browsers.error != null && <ErrorState error={browsers.error} onRetry={browsers.reload} />}
      {browsers.loading && !browsers.data ? (
        <Loading />
      ) : browsers.data && browsers.data.length === 0 ? (
        <Empty
          icon={<GlobeIcon size={48} weight="duotone" />}
          title={t("adminBrowsers.emptyTitle")}
          description={t("adminBrowsers.emptyDesc")}
          contents={
            <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>
              {t("adminBrowsers.create")}
            </Button>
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
      ) : (
        <LayerCard className="p-0">
          <div className="overflow-x-auto">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>{t("common.name")}</Table.Head>
                  <Table.Head>{t("common.status")}</Table.Head>
                  <Table.Head className="hidden md:table-cell">{t("adminBrowsers.viewport")}</Table.Head>
                  <Table.Head className="hidden lg:table-cell">{t("adminBrowsers.resources")}</Table.Head>
                  <Table.Head>{t("adminBrowsers.online")}</Table.Head>
                  <Table.Head className="w-52 text-right">{t("common.actions")}</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {filtered.map((b) => {
                  const busy = busyId === b.id;
                  const canStart = b.status === "stopped" || b.status === "error";
                  const canStop = b.status === "running";
                  return (
                    <Table.Row key={b.id}>
                      <Table.Cell>
                        <div className="flex items-center gap-2 font-medium text-kumo-default">
                          <span className="truncate">{b.name}</span>
                          <Badge variant="outline">{t(`browserKind.${b.kind}`)}</Badge>
                        </div>
                        <div className="mt-0.5 max-w-md truncate text-xs text-kumo-subtle">
                          {b.description || b.image}
                        </div>
                        {b.status === "error" && b.last_error && (
                          <div className="mt-1 max-w-md truncate text-xs text-kumo-danger">{b.last_error}</div>
                        )}
                      </Table.Cell>
                      <Table.Cell>
                        <BrowserStatusBadge status={b.status} />
                      </Table.Cell>
                      <Table.Cell className="hidden font-mono text-xs text-kumo-subtle tabular-nums md:table-cell">
                        {b.config.width}×{b.config.height}
                      </Table.Cell>
                      <Table.Cell className="hidden text-xs text-kumo-subtle tabular-nums lg:table-cell">
                        {b.config.cpu_cores} vCPU · {b.config.memory_mb} MB
                      </Table.Cell>
                      <Table.Cell className="text-xs text-kumo-subtle">
                        <div className="text-kumo-default tabular-nums">
                          {t("browsers.onlineCount", { n: b.online_count })}
                        </div>
                        {b.controller && <div className="truncate">{displayName(b.controller)}</div>}
                      </Table.Cell>
                      <Table.Cell className="text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          {canStart && (
                            <Button
                              size="sm"
                              variant="secondary"
                              icon={PlayIcon}
                              loading={busy}
                              className="shrink-0 whitespace-nowrap"
                              onClick={() => runLifecycle(b, "start")}
                            >
                              {t("browsers.start")}
                            </Button>
                          )}
                          {canStop && (
                            <Button
                              size="sm"
                              variant="secondary"
                              icon={ArrowSquareOutIcon}
                              className="shrink-0 whitespace-nowrap"
                              onClick={() => navigate(`/browsers/${b.id}`)}
                            >
                              {t("common.open")}
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            shape="square"
                            icon={UsersThreeIcon}
                            aria-label={t("adminBrowsers.members")}
                            onClick={() => setMembersFor(b)}
                          />
                          <DropdownMenu>
                            <DropdownMenu.Trigger
                              render={
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  shape="square"
                                  icon={DotsThreeIcon}
                                  aria-label={t("common.actions")}
                                />
                              }
                            />
                            <DropdownMenu.Content align="end">
                              <DropdownMenu.Item icon={PencilSimpleIcon} onClick={() => setEditing(b)}>
                                {t("common.edit")}
                              </DropdownMenu.Item>
                              <DropdownMenu.Item icon={UsersThreeIcon} onClick={() => setMembersFor(b)}>
                                {t("adminBrowsers.members")}
                              </DropdownMenu.Item>
                              <DropdownMenu.Separator />
                              {canStart && (
                                <DropdownMenu.Item icon={PlayIcon} onClick={() => runLifecycle(b, "start")}>
                                  {t("browsers.start")}
                                </DropdownMenu.Item>
                              )}
                              {canStop && (
                                <>
                                  <DropdownMenu.Item icon={ArrowClockwiseIcon} onClick={() => runLifecycle(b, "restart")}>
                                    {t("browsers.restart")}
                                  </DropdownMenu.Item>
                                  <DropdownMenu.Item icon={StopIcon} onClick={() => runLifecycle(b, "stop")}>
                                    {t("browsers.stop")}
                                  </DropdownMenu.Item>
                                </>
                              )}
                              <DropdownMenu.Separator />
                              <DropdownMenu.Item
                                icon={TrashIcon}
                                variant="danger"
                                onClick={() => {
                                  setDeleteData(true);
                                  setDeleting(b);
                                }}
                              >
                                {t("common.delete")}
                              </DropdownMenu.Item>
                            </DropdownMenu.Content>
                          </DropdownMenu>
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

      <BrowserFormDialog
        open={creating || editing != null}
        browser={editing}
        defaults={settings.data?.defaults ?? FALLBACK_DEFAULTS}
        existingImages={existingImages}
        onOpenChange={(o) => {
          if (!o) {
            setCreating(false);
            setEditing(null);
          }
        }}
        onSaved={() => browsers.reload()}
      />

      <BrowserMembersDialog
        browser={membersFor}
        onClose={() => setMembersFor(null)}
      />

      <DeleteResourceDialog
        open={deleting != null}
        onOpenChange={(o) => !o && setDeleting(null)}
        resourceName={deleting?.name ?? ""}
        resourceType={t("deleteResource.type.browser")}
        description={t("adminBrowsers.deleteDesc")}
        onDelete={async () => {
          if (!deleting) return;
          await api.browsers.remove(deleting.id, deleteData);
          toast.success(t("adminBrowsers.deleted", { name: deleting.name }));
          browsers.reload();
        }}
      >
        <Checkbox
          label={t("adminBrowsers.deleteData")}
          checked={deleteData}
          onCheckedChange={(v) => setDeleteData(v === true)}
        />
      </DeleteResourceDialog>
    </Page>
  );
}

function BrowserFormDialog({
  open,
  browser,
  defaults,
  existingImages,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  browser: Browser | null;
  defaults: DefaultBrowserSettings;
  existingImages: readonly string[];
  onOpenChange: (o: boolean) => void;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const isEdit = browser != null;
  const defaultsRef = useRef(defaults);
  defaultsRef.current = defaults;

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [kind, setKind] = useState<BrowserKind>("chromium");
  const [collabMode, setCollabMode] = useState<CollabMode>("exclusive");
  const [image, setImage] = useState("");
  const [filesEnabled, setFilesEnabled] = useState(true);
  const [autoStart, setAutoStart] = useState(true);
  const [allowResize, setAllowResize] = useState(true);
  const [width, setWidth] = useState("1440");
  const [height, setHeight] = useState("900");
  const [memoryMb, setMemoryMb] = useState("2048");
  const [cpuCores, setCpuCores] = useState("2");
  const [shmMb, setShmMb] = useState("1024");
  const [quotaMb, setQuotaMb] = useState("2048");
  const [startUrl, setStartUrl] = useState("about:blank");
  const [timezone, setTimezone] = useState("UTC");
  const [locale, setLocale] = useState("en-US");

  useEffect(() => {
    if (!open) return;
    if (browser) {
      setName(browser.name);
      setDescription(browser.description);
      setKind(browser.kind);
      setCollabMode(browser.collab_mode);
      setImage(browser.image);
      setFilesEnabled(browser.files_enabled);
      setAllowResize(browser.config.allow_dynamic_resize);
      setWidth(String(browser.config.width));
      setHeight(String(browser.config.height));
      setMemoryMb(String(browser.config.memory_mb));
      setCpuCores(String(browser.config.cpu_cores));
      setShmMb(String(browser.config.shm_mb));
      setQuotaMb(String(browser.config.transfer_quota_mb));
      setStartUrl(browser.config.start_url);
      setTimezone(browser.config.timezone);
      setLocale(browser.config.locale);
    } else {
      const d = defaultsRef.current;
      setName("");
      setDescription("");
      setKind("chromium");
      setCollabMode("exclusive");
      setImage("");
      setFilesEnabled(true);
      setAutoStart(true);
      setAllowResize(d.allow_dynamic_resize);
      setWidth(String(d.width));
      setHeight(String(d.height));
      setMemoryMb(String(d.memory_mb));
      setCpuCores(String(d.cpu_cores));
      setShmMb(String(d.shm_mb));
      setQuotaMb(String(d.transfer_quota_mb));
      setStartUrl(d.start_url);
      setTimezone(d.timezone);
      setLocale(d.locale);
    }
  }, [open, browser]);

  const kindItems = useMemo(
    () =>
      Object.fromEntries(BROWSER_KINDS.map((k) => [k, t(`browserKind.${k}`)])) as Record<BrowserKind, string>,
    [t],
  );
  const collabItems = useMemo(
    () =>
      Object.fromEntries(COLLAB_MODES.map((m) => [m, t(`collabMode.${m}`)])) as Record<CollabMode, string>,
    [t],
  );

  const validName = BROWSER_NAME_RE.test(name.trim());

  const buildConfig = (): Partial<BrowserConfig> => ({
    width: Number(width) || defaults.width,
    height: Number(height) || defaults.height,
    allow_dynamic_resize: allowResize,
    memory_mb: Number(memoryMb) || defaults.memory_mb,
    cpu_cores: Number(cpuCores) || defaults.cpu_cores,
    shm_mb: Number(shmMb) || defaults.shm_mb,
    transfer_quota_mb: Number(quotaMb) || defaults.transfer_quota_mb,
    start_url: startUrl.trim() || "about:blank",
    timezone: timezone.trim() || "UTC",
    locale: locale.trim() || "en-US",
  });

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={isEdit ? t("adminBrowsers.edit") : t("adminBrowsers.create")}
      submitLabel={isEdit ? t("common.save") : t("common.create")}
      submitDisabled={!validName}
      size="xl"
      onSubmit={async () => {
        const trimmedName = name.trim();
        if (isEdit && browser) {
          await api.browsers.update(browser.id, {
            name: trimmedName,
            description: description.trim(),
            image: image.trim() || undefined,
            collab_mode: collabMode,
            files_enabled: filesEnabled,
            config: buildConfig(),
          });
          toast.success(t("adminBrowsers.updated", { name: trimmedName }));
        } else {
          await api.browsers.create({
            name: trimmedName,
            description: description.trim() || undefined,
            kind,
            collab_mode: collabMode,
            image: image.trim() || undefined,
            files_enabled: filesEnabled,
            auto_start: autoStart,
            config: buildConfig(),
          });
          toast.success(t("adminBrowsers.created", { name: trimmedName }));
        }
        onOpenChange(false);
        onSaved();
      }}
    >
      <div className="grid items-start gap-4 sm:grid-cols-2 [&>*]:min-w-0">
        <Input
          label={t("common.name")}
          description={t("adminBrowsers.nameHint")}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="team-chromium"
          required
          autoFocus
          error={name && !validName ? t("adminBrowsers.nameHint") : undefined}
        />
        <ImagePicker
          label={t("adminBrowsers.image")}
          description={t("adminBrowsers.imageHint")}
          value={image}
          onChange={setImage}
          defaultImage={defaults.image}
          existingImages={existingImages}
          allowEmpty={!isEdit}
          required={false}
        />
      </div>

      <div className="grid items-start gap-4 sm:grid-cols-2 [&>*]:min-w-0">
        <Select
          label={t("adminBrowsers.kind")}
          className="w-full"
          value={kind}
          disabled={isEdit}
          onValueChange={(v) => v && setKind(v as BrowserKind)}
          items={kindItems}
        />
        <Select
          label={t("adminBrowsers.collabMode")}
          className="w-full"
          value={collabMode}
          onValueChange={(v) => v && setCollabMode(v as CollabMode)}
          items={collabItems}
        />
      </div>

      <Input
        label={t("common.description")}
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        required={false}
      />

      <div className="grid items-start gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Input
          label={t("adminBrowsers.width")}
          type="number"
          min={640}
          max={3840}
          value={width}
          onChange={(e) => setWidth(e.target.value)}
        />
        <Input
          label={t("adminBrowsers.height")}
          type="number"
          min={480}
          max={2160}
          value={height}
          onChange={(e) => setHeight(e.target.value)}
        />
        <Input
          label={t("adminBrowsers.memoryMb")}
          type="number"
          min={512}
          value={memoryMb}
          onChange={(e) => setMemoryMb(e.target.value)}
        />
        <Input
          label={t("adminBrowsers.cpuCores")}
          type="number"
          min={0.5}
          step="0.5"
          value={cpuCores}
          onChange={(e) => setCpuCores(e.target.value)}
        />
        <Input
          label={t("adminBrowsers.shmMb")}
          type="number"
          min={128}
          value={shmMb}
          onChange={(e) => setShmMb(e.target.value)}
        />
        <Input
          label={t("adminBrowsers.transferQuotaMb")}
          type="number"
          min={64}
          value={quotaMb}
          onChange={(e) => setQuotaMb(e.target.value)}
        />
      </div>

      <div className="grid items-start gap-4 sm:grid-cols-3 [&>*]:min-w-0">
        <Input
          label={t("adminBrowsers.startUrl")}
          value={startUrl}
          onChange={(e) => setStartUrl(e.target.value)}
          placeholder="about:blank"
        />
        <TimezonePicker
          label={t("adminBrowsers.timezone")}
          value={timezone}
          onChange={setTimezone}
        />
        <LocalePicker
          label={t("adminBrowsers.locale")}
          value={locale}
          onChange={setLocale}
        />
      </div>

      <div className="flex flex-col gap-3 border-t border-kumo-hairline pt-3">
        <div className="flex flex-col gap-1">
          <Switch label={t("adminBrowsers.filesEnabled")} checked={filesEnabled} onCheckedChange={setFilesEnabled} />
          <span className="text-xs text-kumo-subtle">{t("adminBrowsers.filesEnabledHint")}</span>
        </div>
        <div className="flex flex-col gap-1">
          <Switch label={t("adminBrowsers.dynamicResize")} checked={allowResize} onCheckedChange={setAllowResize} />
          <span className="text-xs text-kumo-subtle">{t("adminBrowsers.dynamicResizeHint")}</span>
        </div>
        {!isEdit && (
          <Switch
            label={t("adminBrowsers.autoStart")}
            checked={autoStart}
            onCheckedChange={setAutoStart}
          />
        )}
      </div>
    </FormDialog>
  );
}

function BrowserMembersDialog({
  browser,
  onClose,
}: {
  browser: Browser | null;
  onClose: () => void;
}) {
  const { t, errMsg } = useI18n();
  const open = browser != null;
  const members = useAsync(
    () => (browser ? api.browsers.members(browser.id).then((r) => r.members) : Promise.resolve([])),
    [browser?.id],
  );

  const [selectedUser, setSelectedUser] = useState<User | null>(null);
  const [selectedRole, setSelectedRole] = useState<BrowserRole>("viewer");
  const [memberFilter, setMemberFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  useEffect(() => {
    setSelectedUser(null);
    setSelectedRole("viewer");
    setMemberFilter("");
  }, [browser?.id, open]);

  const memberIds = useMemo(() => new Set((members.data ?? []).map((m) => m.user.id)), [members.data]);

  const filteredMembers = useMemo(() => {
    const list = members.data ?? [];
    const needle = memberFilter.trim().toLowerCase();
    if (!needle) return list;
    return list.filter(
      (m) =>
        m.user.username.toLowerCase().includes(needle) ||
        (m.user.display_name ?? "").toLowerCase().includes(needle),
    );
  }, [members.data, memberFilter]);

  const addMember = async () => {
    if (!browser || !selectedUser) return;
    setBusy(true);
    try {
      await api.browsers.setMember(browser.id, selectedUser.id, selectedRole);
      toast.success(t("adminBrowsers.memberSaved"));
      setSelectedUser(null);
      members.reload();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const changeRole = async (userId: string, role: BrowserRole) => {
    if (!browser) return;
    setBusyUserId(userId);
    try {
      await api.browsers.setMember(browser.id, userId, role);
      toast.success(t("adminBrowsers.memberSaved"));
      members.reload();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusyUserId(null);
    }
  };

  const removeMember = async (userId: string) => {
    if (!browser) return;
    setBusyUserId(userId);
    try {
      await api.browsers.removeMember(browser.id, userId);
      toast.success(t("adminBrowsers.memberRemoved"));
      members.reload();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusyUserId(null);
    }
  };

  const roleItems: Record<BrowserRole, string> = {
    viewer: t("browserRole.viewer"),
    operator: t("browserRole.operator"),
  };

  return (
    <FormDialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={t("adminBrowsers.membersTitle", { name: browser?.name ?? "" })}
      description={t("adminBrowsers.membersDesc")}
      size="xl"
      footer={
        <Button variant="secondary" className="shrink-0 whitespace-nowrap" onClick={onClose}>
          {t("common.done")}
        </Button>
      }
    >
      {/* Searchable user picker backed by /api/admin/users?q=... */}
      <div className="flex flex-col gap-2.5 rounded-lg bg-kumo-tint p-3.5 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1">
          <UserPicker
            label={t("adminBrowsers.selectUser")}
            value={selectedUser}
            onChange={setSelectedUser}
            excludeUserIds={memberIds}
            refreshKey={browser?.id ?? "closed"}
          />
        </div>
        <div className="w-full shrink-0 sm:w-36">
          <Select
            label={t("common.role")}
            className="w-full"
            value={selectedRole}
            onValueChange={(v) => v && setSelectedRole(v as BrowserRole)}
            items={roleItems}
          />
        </div>
        <Button
          type="button"
          variant="primary"
          icon={UserPlusIcon}
          loading={busy}
          disabled={!selectedUser}
          className="shrink-0 whitespace-nowrap"
          onClick={addMember}
        >
          {t("adminBrowsers.addMember")}
        </Button>
      </div>

      {members.error != null && <ErrorState error={members.error} onRetry={members.reload} />}
      {members.loading && !members.data ? (
        <Loading className="py-8" />
      ) : (members.data ?? []).length === 0 ? (
        <Empty
          size="sm"
          icon={<UsersThreeIcon size={32} weight="duotone" />}
          title={t("adminBrowsers.noMembers")}
          description={t("adminBrowsers.noMembersDesc")}
        />
      ) : (
        <div className="flex flex-col gap-2.5">
          {(members.data ?? []).length >= 6 && (
            <SearchInput
              value={memberFilter}
              onChange={setMemberFilter}
              placeholder={t("adminBrowsers.filterMembers")}
              className="max-w-full"
            />
          )}
          {filteredMembers.length === 0 ? (
            <p className="m-0 py-4 text-center text-xs text-kumo-subtle">{t("pickers.noMatches")}</p>
          ) : (
            <LayerCard className="p-0">
              <div className="max-h-72 overflow-y-auto">
                <Table>
                  <Table.Header>
                    <Table.Row>
                      <Table.Head>{t("nav.users")}</Table.Head>
                      <Table.Head className="w-40">{t("common.role")}</Table.Head>
                      <Table.Head className="w-16" />
                    </Table.Row>
                  </Table.Header>
                  <Table.Body>
                    {filteredMembers.map((m) => {
                      const rowBusy = busyUserId === m.user.id;
                      return (
                        <Table.Row key={m.user.id}>
                          <Table.Cell>
                            <div className="font-medium text-kumo-default">{displayName(m.user)}</div>
                            <div className="text-xs text-kumo-subtle">@{m.user.username}</div>
                          </Table.Cell>
                          <Table.Cell>
                            <Select
                              size="sm"
                              aria-label={t("common.role")}
                              className="w-full"
                              value={m.role}
                              disabled={rowBusy}
                              onValueChange={(v) => v && changeRole(m.user.id, v as BrowserRole)}
                              items={roleItems}
                            />
                          </Table.Cell>
                          <Table.Cell className="text-right">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              shape="square"
                              icon={TrashIcon}
                              disabled={rowBusy}
                              aria-label={t("common.remove")}
                              onClick={() => removeMember(m.user.id)}
                            />
                          </Table.Cell>
                        </Table.Row>
                      );
                    })}
                  </Table.Body>
                </Table>
              </div>
            </LayerCard>
          )}
        </div>
      )}
    </FormDialog>
  );
}
