import { useEffect, useState, type FormEvent } from "react";
import { useLocation } from "react-router";
import QRCode from "qrcode";
import { Badge, Button, ClipboardText, Input, LayerCard, Select, Table } from "@cloudflare/kumo";
import { ShieldCheckIcon, ShieldSlashIcon } from "@phosphor-icons/react";
import { api } from "@/api";
import { useI18n, type Lang } from "@/i18n";
import { useAsync } from "@/lib/hooks";
import { useSession, useUser } from "@/lib/session";
import { useTheme, type ThemePref } from "@/lib/theme";
import { formatDate, formatRelative } from "@/lib/format";
import { toast } from "@/lib/toast";
import { digits, formValues } from "@/lib/form";
import { Detail, ErrorState, Loading, Page, Section } from "@/components/Page";
import { FormDialog } from "@/components/Dialogs";
import { LANGS } from "@/components/Preferences";
import { GlobalRoleBadge } from "@/components/StatusBadge";

export function AccountPage() {
  const { t, lang, setLang } = useI18n();
  const { info } = useSession();
  const user = useUser();
  const { pref, setPref } = useTheme();
  const { hash } = useLocation();

  useEffect(() => {
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView({ behavior: "smooth" });
  }, [hash]);

  return (
    <Page title={t("account.title")} description={t("account.subtitle")} wide={false}>
      <Section title={t("account.profile")}>
        <div className="flex flex-col gap-3">
          <Detail label={t("common.username")}>{user.username}</Detail>
          <Detail label={t("common.displayName")}>{user.display_name ?? "—"}</Detail>
          <Detail label={t("common.email")}>{user.email ?? "—"}</Detail>
          <Detail label={t("account.role")}>
            <span className="flex flex-wrap gap-1.5">
              <GlobalRoleBadge role={user.role} />
              {user.oidc_linked && <Badge variant="blue">{t("account.sso")}</Badge>}
            </span>
          </Detail>
          <Detail label={t("account.memberSince")}>{formatDate(user.created_at, lang)}</Detail>
        </div>
      </Section>

      <Section title={t("account.preferences")}>
        <div className="grid items-start gap-4 sm:grid-cols-2">
          <Select
            label={t("nav.language")}
            className="w-full"
            value={lang}
            onValueChange={(v) => setLang(v as Lang)}
            items={Object.fromEntries(LANGS.map((l) => [l.value, l.label]))}
          />
          <Select
            label={t("nav.theme")}
            className="w-full"
            value={pref}
            onValueChange={(v) => setPref(v as ThemePref)}
            items={{
              light: t("nav.theme.light"),
              dark: t("nav.theme.dark"),
              system: t("nav.theme.system"),
            }}
          />
        </div>
      </Section>

      <TotpSection />
      {(user.has_password || info.password_login_enabled) && <PasswordSection />}
      <SessionsSection />
    </Page>
  );
}

function TotpSection() {
  const { t, errMsg } = useI18n();
  const user = useUser();
  const { refresh } = useSession();
  const [setup, setSetup] = useState<{ secret: string; qr: string } | null>(null);
  const [disabling, setDisabling] = useState(false);
  const [starting, setStarting] = useState(false);

  const start = async () => {
    setStarting(true);
    try {
      const r = await api.auth.totpSetup();
      const qr = await QRCode.toDataURL(r.otpauth_url, { margin: 2, width: 192 });
      setSetup({ secret: r.secret, qr });
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setStarting(false);
    }
  };

  const codeInput = (
    <Input
      label={t("login.mfaCode")}
      name="code"
      required
      inputMode="numeric"
      autoComplete="one-time-code"
      placeholder="123456"
      className="font-mono tracking-[0.3em]"
      autoFocus
    />
  );

  return (
    <div id="security">
      <Section title={t("account.security")}>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex max-w-lg items-start gap-3">
            {user.totp_enabled ? (
              <ShieldCheckIcon size={24} weight="duotone" className="shrink-0 text-kumo-success" />
            ) : (
              <ShieldSlashIcon size={24} weight="duotone" className="shrink-0 text-kumo-subtle" />
            )}
            <p className="m-0 text-sm text-kumo-subtle">
              {user.totp_enabled ? t("account.totpOn") : t("account.totpOff")}
            </p>
          </div>
          {user.totp_enabled ? (
            <Button
              variant="secondary-destructive"
              className="shrink-0 whitespace-nowrap"
              onClick={() => setDisabling(true)}
            >
              {t("account.totpDisable")}
            </Button>
          ) : (
            <Button
              variant="primary"
              loading={starting}
              className="shrink-0 whitespace-nowrap"
              onClick={start}
            >
              {t("account.totpEnable")}
            </Button>
          )}
        </div>
      </Section>

      <FormDialog
        open={setup != null}
        onOpenChange={(o) => !o && setSetup(null)}
        title={t("account.totpEnable")}
        submitLabel={t("login.verify")}
        onSubmit={async (v) => {
          await api.auth.totpEnable(digits(v.code));
          setSetup(null);
          await refresh();
          toast.success(t("account.totpEnabled"));
        }}
      >
        <p className="m-0 text-sm text-kumo-subtle">{t("account.totpScan")}</p>
        {setup && (
          <div className="flex flex-col items-center gap-3">
            <img src={setup.qr} alt="TOTP QR" width={192} height={192} className="rounded-lg ring ring-kumo-line" />
            <span className="text-xs text-kumo-subtle">{t("account.totpSecret")}</span>
            <ClipboardText text={setup.secret} size="sm" />
          </div>
        )}
        {codeInput}
      </FormDialog>

      <FormDialog
        open={disabling}
        onOpenChange={setDisabling}
        title={t("account.totpDisable")}
        description={t("account.totpDisablePrompt")}
        submitLabel={t("account.totpDisable")}
        submitVariant="destructive"
        size="base"
        onSubmit={async (v) => {
          await api.auth.totpDisable(digits(v.code));
          setDisabling(false);
          await refresh();
          toast.success(t("account.totpDisabled"));
        }}
      >
        {codeInput}
      </FormDialog>
    </div>
  );
}

function PasswordSection() {
  const { t, errMsg } = useI18n();
  const user = useUser();
  const { refresh } = useSession();
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const { current_password = "", new_password = "" } = formValues(e);
    if (new_password.length < 8) {
      toast.error(t("setup.passwordShort"));
      return;
    }
    setBusy(true);
    try {
      await api.auth.password({
        ...(user.has_password ? { current_password } : {}),
        new_password,
      });
      form.reset();
      await refresh();
      toast.success(t("account.passwordChanged"));
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title={t("account.password")}
      description={user.has_password ? t("account.passwordDesc") : t("account.passwordSetDesc")}
    >
      <form method="post" className="grid max-w-xl items-start gap-4 sm:grid-cols-2" onSubmit={submit}>
        {user.has_password && (
          <Input
            label={t("account.currentPassword")}
            type="password"
            name="current_password"
            autoComplete="current-password"
            required
          />
        )}
        <Input
          label={t("account.newPassword")}
          type="password"
          name="new_password"
          autoComplete="new-password"
          description={t("setup.passwordShort")}
          required
        />
        <div className="sm:col-span-2">
          <Button type="submit" variant="primary" loading={busy} className="shrink-0 whitespace-nowrap">
            {t("common.save")}
          </Button>
        </div>
      </form>
    </Section>
  );
}

function SessionsSection() {
  const { t, lang, errMsg } = useI18n();
  const sessions = useAsync(() => api.auth.sessions().then((r) => r.sessions), []);

  return (
    <Section title={t("account.sessions")} description={t("account.sessionsDesc")} bodyClassName="p-0">
      {sessions.error != null && (
        <div className="p-5">
          <ErrorState error={sessions.error} onRetry={sessions.reload} />
        </div>
      )}
      {sessions.loading && !sessions.data ? (
        <Loading />
      ) : (sessions.data ?? []).length === 0 ? (
        <div className="p-5 text-sm text-kumo-subtle">{t("account.noSessions")}</div>
      ) : (
        <LayerCard className="rounded-none p-0 ring-0">
          <div className="overflow-x-auto">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>{t("account.device")}</Table.Head>
                  <Table.Head>{t("account.peerIp")}</Table.Head>
                  <Table.Head>{t("account.lastUsed")}</Table.Head>
                  <Table.Head className="hidden md:table-cell">{t("account.expires")}</Table.Head>
                  <Table.Head className="w-24" />
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {(sessions.data ?? []).map((s) => (
                  <Table.Row key={s.id}>
                    <Table.Cell>
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium">{s.name ?? "—"}</span>
                        {s.current && <Badge variant="green">{t("account.sessionCurrent")}</Badge>}
                      </div>
                    </Table.Cell>
                    <Table.Cell className="font-mono text-xs text-kumo-subtle">{s.peer_ip ?? "—"}</Table.Cell>
                    <Table.Cell className="text-kumo-subtle">{formatRelative(s.last_used_at, lang)}</Table.Cell>
                    <Table.Cell className="hidden text-kumo-subtle md:table-cell">
                      {s.expires_at ? formatDate(s.expires_at, lang) : t("common.never")}
                    </Table.Cell>
                    <Table.Cell className="text-right">
                      {!s.current && (
                        <Button
                          size="sm"
                          variant="secondary-destructive"
                          className="shrink-0 whitespace-nowrap"
                          onClick={async () => {
                            try {
                              await api.auth.revokeSession(s.id);
                              toast.success(t("account.revoked"));
                              sessions.reload();
                            } catch (e) {
                              toast.error(errMsg(e));
                            }
                          }}
                        >
                          {t("account.revoke")}
                        </Button>
                      )}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </div>
        </LayerCard>
      )}
    </Section>
  );
}
