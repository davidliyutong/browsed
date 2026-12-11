import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Badge, Button, DropdownMenu, Empty, Input, LayerCard, Select, Table } from "@cloudflare/kumo";
import {
  ArrowSquareOutIcon,
  CheckCircleIcon,
  CrownIcon,
  DotsThreeIcon,
  GlobeIcon,
  KeyIcon,
  PencilSimpleIcon,
  PlusIcon,
  ProhibitIcon,
  TrashIcon,
  UserIcon,
  UsersThreeIcon,
} from "@phosphor-icons/react";
import { api, isAbortError, type GlobalRole, type User } from "@/api";
import { useI18n } from "@/i18n";
import { useAsync, useDebounced } from "@/lib/hooks";
import { useUser } from "@/lib/session";
import { USERNAME_RE, displayName, formatRelative } from "@/lib/format";
import { toast } from "@/lib/toast";
import { ErrorState, Loading, Page } from "@/components/Page";
import { DeleteResourceDialog, FormDialog } from "@/components/Dialogs";
import { MfaBanner } from "@/components/MfaBanner";
import { SearchInput } from "@/components/SearchInput";
import { BrowserRoleBadge, GlobalRoleBadge } from "@/components/StatusBadge";

const PAGE_LIMIT = 50;
type RoleFilter = "all" | GlobalRole;
type StatusFilter = "all" | "active" | "disabled";

export function UsersPage() {
  const { t, lang, errMsg } = useI18n();
  const me = useUser();
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");

  const [users, setUsers] = useState<User[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const reqGenRef = useRef(0);

  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<User | null>(null);
  const [resetting, setResetting] = useState<User | null>(null);
  const [grantsFor, setGrantsFor] = useState<User | null>(null);
  const [deleting, setDeleting] = useState<User | null>(null);

  const reload = useCallback(() => setReloadTick((n) => n + 1), []);

  useEffect(() => {
    const gen = ++reqGenRef.current;
    const ac = new AbortController();
    setLoading(true);
    api.admin
      .users({ q: dq || undefined, limit: PAGE_LIMIT }, { signal: ac.signal })
      .then((res) => {
        if (ac.signal.aborted || gen !== reqGenRef.current) return;
        setUsers(res.users);
        setNextCursor(res.next_cursor);
        setError(null);
      })
      .catch((e) => {
        if (isAbortError(e) || gen !== reqGenRef.current) return;
        setError(e);
      })
      .finally(() => {
        if (!ac.signal.aborted && gen === reqGenRef.current) setLoading(false);
      });
    return () => {
      ac.abort();
    };
  }, [dq, reloadTick]);

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    const gen = reqGenRef.current;
    setLoadingMore(true);
    try {
      const res = await api.admin.users({ q: dq || undefined, limit: PAGE_LIMIT, cursor: nextCursor });
      if (gen !== reqGenRef.current) return;
      setUsers((prev) => {
        const seen = new Set(prev.map((u) => u.id));
        return [...prev, ...res.users.filter((u) => !seen.has(u.id))];
      });
      setNextCursor(res.next_cursor);
    } catch (e) {
      if (gen === reqGenRef.current) toast.error(errMsg(e));
    } finally {
      if (gen === reqGenRef.current) setLoadingMore(false);
    }
  };

  const hasFilters = q.trim() !== "" || roleFilter !== "all" || statusFilter !== "all";
  const resetFilters = () => {
    setQ("");
    setRoleFilter("all");
    setStatusFilter("all");
  };

  const filteredUsers = useMemo(
    () =>
      users.filter((u) => {
        if (roleFilter !== "all" && u.role !== roleFilter) return false;
        if (statusFilter !== "all" && u.status !== statusFilter) return false;
        return true;
      }),
    [users, roleFilter, statusFilter],
  );

  const roleFilterItems = useMemo<Record<RoleFilter, string>>(
    () => ({
      all: t("users.roleAll"),
      admin: t("role.admin"),
      user: t("role.user"),
    }),
    [t],
  );

  const statusFilterItems = useMemo<Record<StatusFilter, string>>(
    () => ({
      all: t("users.statusAll"),
      active: t("users.statusActive"),
      disabled: t("users.statusDisabled"),
    }),
    [t],
  );

  const update = async (u: User, body: Parameters<typeof api.admin.updateUser>[1]) => {
    try {
      await api.admin.updateUser(u.id, body);
      toast.success(t("users.updated"));
      reload();
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  return (
    <Page
      title={t("users.title")}
      description={t("users.subtitle")}
      actions={
        <Button
          variant="primary"
          icon={PlusIcon}
          className="shrink-0 whitespace-nowrap"
          onClick={() => setCreating(true)}
        >
          {t("users.create")}
        </Button>
      }
    >
      <MfaBanner />
      <div className="flex flex-wrap items-center gap-2.5">
        <SearchInput value={q} onChange={setQ} placeholder={t("users.search")} />
        <Select
          aria-label={t("users.roleFilter")}
          className="w-36"
          value={roleFilter}
          onValueChange={(v) => setRoleFilter((v ?? "all") as RoleFilter)}
          items={roleFilterItems}
        />
        <Select
          aria-label={t("users.statusFilter")}
          className="w-40"
          value={statusFilter}
          onValueChange={(v) => setStatusFilter((v ?? "all") as StatusFilter)}
          items={statusFilterItems}
        />
        {hasFilters && (
          <Button variant="ghost" size="sm" onClick={resetFilters}>
            {t("common.resetFilters")}
          </Button>
        )}
      </div>
      {error != null && <ErrorState error={error} onRetry={reload} />}
      {loading && users.length === 0 ? (
        <Loading />
      ) : filteredUsers.length === 0 ? (
        <>
          <Empty
            icon={<UsersThreeIcon size={40} weight="duotone" />}
            title={t("users.noMatchesTitle")}
            description={t("users.noMatchesDesc")}
            contents={
              hasFilters && (
                <Button variant="secondary" onClick={resetFilters}>
                  {t("common.resetFilters")}
                </Button>
              )
            }
          />
          {nextCursor && (
            <div className="flex justify-center">
              <Button variant="secondary" loading={loadingMore} onClick={loadMore}>
                {t("common.loadMore")}
              </Button>
            </div>
          )}
        </>
      ) : (
        <>
          <LayerCard className="p-0">
            <div className="overflow-x-auto">
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>{t("nav.users")}</Table.Head>
                    <Table.Head>{t("common.role")}</Table.Head>
                    <Table.Head className="hidden md:table-cell">{t("users.lastLogin")}</Table.Head>
                    <Table.Head className="w-12" />
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {filteredUsers.map((u) => (
                    <Table.Row key={u.id}>
                      <Table.Cell>
                        <div className="flex items-center gap-2 font-medium text-kumo-default">
                          {displayName(u)}
                          {u.id === me.id && <span className="text-kumo-subtle">({t("common.you")})</span>}
                        </div>
                        <div className="text-xs text-kumo-subtle">
                          @{u.username}
                          {u.email ? ` · ${u.email}` : ""}
                        </div>
                      </Table.Cell>
                      <Table.Cell>
                        <div className="flex flex-wrap gap-1">
                          <GlobalRoleBadge role={u.role} />
                          {u.status === "disabled" && <Badge variant="red">{t("users.disabledBadge")}</Badge>}
                          {u.totp_enabled && <Badge variant="green">2FA</Badge>}
                          {u.oidc_linked && <Badge variant="blue">SSO</Badge>}
                        </div>
                      </Table.Cell>
                      <Table.Cell className="hidden text-kumo-subtle md:table-cell">
                        {formatRelative(u.last_login_at, lang)}
                      </Table.Cell>
                      <Table.Cell className="text-right">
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
                            <DropdownMenu.Item icon={GlobeIcon} onClick={() => setGrantsFor(u)}>
                              {t("users.viewGrants")}
                            </DropdownMenu.Item>
                            <DropdownMenu.Item icon={PencilSimpleIcon} onClick={() => setEditing(u)}>
                              {t("users.editProfile")}
                            </DropdownMenu.Item>
                            <DropdownMenu.Item icon={KeyIcon} onClick={() => setResetting(u)}>
                              {t("users.resetPassword")}
                            </DropdownMenu.Item>
                            {u.id !== me.id && (
                              <>
                                <DropdownMenu.Separator />
                                <DropdownMenu.Item
                                  icon={u.role === "admin" ? UserIcon : CrownIcon}
                                  onClick={() => update(u, { role: u.role === "admin" ? "user" : "admin" })}
                                >
                                  {u.role === "admin" ? t("users.makeUser") : t("users.makeAdmin")}
                                </DropdownMenu.Item>
                                <DropdownMenu.Item
                                  icon={u.status === "active" ? ProhibitIcon : CheckCircleIcon}
                                  onClick={() =>
                                    update(u, { status: u.status === "active" ? "disabled" : "active" })
                                  }
                                >
                                  {u.status === "active" ? t("users.disable") : t("users.enable")}
                                </DropdownMenu.Item>
                                <DropdownMenu.Separator />
                                <DropdownMenu.Item icon={TrashIcon} variant="danger" onClick={() => setDeleting(u)}>
                                  {t("common.delete")}
                                </DropdownMenu.Item>
                              </>
                            )}
                          </DropdownMenu.Content>
                        </DropdownMenu>
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </div>
          </LayerCard>
          {nextCursor && (
            <div className="flex justify-center">
              <Button variant="secondary" loading={loadingMore} onClick={loadMore}>
                {t("common.loadMore")}
              </Button>
            </div>
          )}
        </>
      )}

      <CreateUserDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(username) => {
          toast.success(t("users.created", { username }));
          reload();
        }}
      />

      <EditUserDialog
        user={editing}
        onClose={() => setEditing(null)}
        onSaved={() => {
          toast.success(t("users.updated"));
          reload();
        }}
      />

      <ResetPasswordDialog
        user={resetting}
        onClose={() => setResetting(null)}
        onSaved={() => {
          toast.success(t("users.passwordResetDone"));
          reload();
        }}
      />

      <UserGrantsDialog user={grantsFor} onClose={() => setGrantsFor(null)} />

      <DeleteResourceDialog
        open={deleting != null}
        onOpenChange={(o) => !o && setDeleting(null)}
        resourceName={deleting?.username ?? ""}
        resourceType={t("deleteResource.type.user")}
        description={t("users.deleteDesc")}
        onDelete={async () => {
          if (!deleting) return;
          await api.admin.deleteUser(deleting.id);
          toast.success(t("users.deleted"));
          reload();
        }}
      />
    </Page>
  );
}

function CreateUserDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onCreated: (username: string) => void;
}) {
  const { t } = useI18n();
  const [username, setUsername] = useState("");
  const [displayNameVal, setDisplayNameVal] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<GlobalRole>("user");

  useEffect(() => {
    if (!open) return;
    setUsername("");
    setDisplayNameVal("");
    setEmail("");
    setPassword("");
    setRole("user");
  }, [open]);

  const validUsername = USERNAME_RE.test(username.trim());
  const validPassword = password === "" || password.length >= 8;

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("users.createTitle")}
      submitLabel={t("common.create")}
      submitDisabled={!validUsername || !validPassword}
      onSubmit={async () => {
        const u = username.trim();
        await api.admin.createUser({
          username: u,
          display_name: displayNameVal.trim() || undefined,
          email: email.trim() || undefined,
          password: password || undefined,
          role,
        });
        onOpenChange(false);
        onCreated(u);
      }}
    >
      <Input
        label={t("common.username")}
        description={t("setup.usernameInvalid")}
        value={username}
        onChange={(e) => setUsername(e.target.value)}
        required
        autoFocus
        error={username && !validUsername ? t("setup.usernameInvalid") : undefined}
      />
      <div className="grid items-start gap-4 sm:grid-cols-2">
        <Input
          label={t("common.displayName")}
          value={displayNameVal}
          onChange={(e) => setDisplayNameVal(e.target.value)}
          required={false}
        />
        <Input
          label={t("common.email")}
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required={false}
        />
      </div>
      <div className="grid items-start gap-4 sm:grid-cols-2">
        <Input
          label={t("common.password")}
          description={t("users.passwordHint")}
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="new-password"
          required={false}
          error={!validPassword ? t("setup.passwordShort") : undefined}
        />
        <Select
          label={t("common.role")}
          className="w-full"
          value={role}
          onValueChange={(v) => v && setRole(v as GlobalRole)}
          items={{
            user: t("role.user"),
            admin: t("role.admin"),
          }}
        />
      </div>
    </FormDialog>
  );
}

function EditUserDialog({
  user,
  onClose,
  onSaved,
}: {
  user: User | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const [displayNameVal, setDisplayNameVal] = useState("");
  const [email, setEmail] = useState("");

  useEffect(() => {
    if (!user) return;
    setDisplayNameVal(user.display_name ?? "");
    setEmail(user.email ?? "");
  }, [user]);

  return (
    <FormDialog
      open={user != null}
      onOpenChange={(o) => !o && onClose()}
      title={t("users.editTitle", { name: user ? displayName(user) : "" })}
      size="base"
      onSubmit={async () => {
        if (!user) return;
        await api.admin.updateUser(user.id, {
          display_name: displayNameVal.trim() || null,
          email: email.trim() || null,
        });
        onClose();
        onSaved();
      }}
    >
      <Input
        label={t("common.displayName")}
        value={displayNameVal}
        onChange={(e) => setDisplayNameVal(e.target.value)}
        required={false}
        autoFocus
      />
      <Input
        label={t("common.email")}
        type="email"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        required={false}
      />
    </FormDialog>
  );
}

function ResetPasswordDialog({
  user,
  onClose,
  onSaved,
}: {
  user: User | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const [password, setPassword] = useState("");

  useEffect(() => {
    if (user) setPassword("");
  }, [user]);

  const valid = password.length >= 8;

  return (
    <FormDialog
      open={user != null}
      onOpenChange={(o) => !o && onClose()}
      title={t("users.resetPasswordTitle", { name: user ? displayName(user) : "" })}
      description={t("users.resetPasswordDesc")}
      submitLabel={t("common.save")}
      submitDisabled={!valid}
      size="base"
      onSubmit={async () => {
        if (!user) return;
        await api.admin.updateUser(user.id, { password });
        onClose();
        onSaved();
      }}
    >
      <Input
        label={t("account.newPassword")}
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        autoComplete="new-password"
        autoFocus
        required
        error={password && !valid ? t("setup.passwordShort") : undefined}
      />
    </FormDialog>
  );
}

function UserGrantsDialog({
  user,
  onClose,
}: {
  user: User | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const grants = useAsync(
    () => (user ? api.admin.userBrowsers(user.id).then((r) => r.grants) : Promise.resolve([])),
    [user?.id],
  );

  return (
    <FormDialog
      open={user != null}
      onOpenChange={(o) => !o && onClose()}
      title={t("users.grantsTitle", { name: user ? displayName(user) : "" })}
      description={user?.role === "admin" ? t("users.grantsAdminNote") : undefined}
      size="base"
      footer={
        <Button variant="secondary" className="shrink-0 whitespace-nowrap" onClick={onClose}>
          {t("common.done")}
        </Button>
      }
    >
      {grants.error != null && <ErrorState error={grants.error} onRetry={grants.reload} />}
      {grants.loading && !grants.data ? (
        <Loading className="py-8" />
      ) : (grants.data ?? []).length === 0 ? (
        <Empty size="sm" icon={<GlobeIcon size={32} weight="duotone" />} title={t("users.noGrants")} />
      ) : (
        <LayerCard className="p-0">
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.Head>{t("nav.browsers")}</Table.Head>
                <Table.Head>{t("common.role")}</Table.Head>
                <Table.Head className="w-16" />
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {(grants.data ?? []).map((g) => (
                <Table.Row key={g.browser_id}>
                  <Table.Cell className="font-medium text-kumo-default">{g.browser_name}</Table.Cell>
                  <Table.Cell>
                    <BrowserRoleBadge role={g.role} />
                  </Table.Cell>
                  <Table.Cell className="text-right">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      shape="square"
                      icon={ArrowSquareOutIcon}
                      aria-label={t("common.open")}
                      onClick={() => {
                        onClose();
                        navigate(`/browsers/${g.browser_id}`);
                      }}
                    />
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        </LayerCard>
      )}
    </FormDialog>
  );
}
