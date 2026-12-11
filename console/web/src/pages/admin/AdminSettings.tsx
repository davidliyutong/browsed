import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Banner, Button, ClipboardText, Input, SensitiveInput, Switch } from "@cloudflare/kumo";
import { CheckCircleIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { api, type AdminSettings, type AdminSettingsPatch } from "@/api";
import { useI18n } from "@/i18n";
import { useAsync } from "@/lib/hooks";
import { useSession } from "@/lib/session";
import { toast } from "@/lib/toast";
import { ErrorState, Loading, Page, Section } from "@/components/Page";
import { MfaBanner } from "@/components/MfaBanner";
import { ImagePicker, LocalePicker, TimezonePicker } from "@/components/Pickers";

export function AdminSettingsPage() {
  const { t } = useI18n();
  const settings = useAsync(() => api.admin.settings(), []);
  const browsers = useAsync(() => api.browsers.list().then((r) => r.browsers).catch(() => []), []);

  const existingImages = useMemo(
    () => Array.from(new Set((browsers.data ?? []).map((b) => b.image).filter(Boolean))),
    [browsers.data],
  );

  return (
    <Page title={t("settings.title")} description={t("settings.subtitle")} wide={false}>
      <MfaBanner />
      {settings.error != null && <ErrorState error={settings.error} onRetry={settings.reload} />}
      {!settings.data ? (
        settings.loading && <Loading />
      ) : (
        <>
          <GeneralSection s={settings.data} onSaved={(s) => settings.setData(() => s)} />
          <OidcSection s={settings.data} onSaved={(s) => settings.setData(() => s)} />
          <DefaultsSection
            s={settings.data}
            existingImages={existingImages}
            onSaved={(s) => settings.setData(() => s)}
          />
        </>
      )}
    </Page>
  );
}

function useSave(onSaved: (s: AdminSettings) => void) {
  const { t, errMsg } = useI18n();
  const { refresh } = useSession();
  const [busy, setBusy] = useState(false);

  const save = async (patch: AdminSettingsPatch) => {
    setBusy(true);
    try {
      const updated = await api.admin.saveSettings(patch);
      onSaved(updated);
      toast.success(t("settings.saved"));
      refresh().catch(() => undefined);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, save };
}

function SaveRow({ busy, disabled, children }: { busy: boolean; disabled?: boolean; children?: ReactNode }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-kumo-hairline pt-4">
      <Button
        type="submit"
        variant="primary"
        loading={busy}
        disabled={disabled}
        className="shrink-0 whitespace-nowrap"
      >
        {t("common.save")}
      </Button>
      {children}
    </div>
  );
}

function GeneralSection({ s, onSaved }: { s: AdminSettings; onSaved: (s: AdminSettings) => void }) {
  const { t } = useI18n();
  const { busy, save } = useSave(onSaved);
  const [siteName, setSiteName] = useState(s.site_name);
  const [passwordLogin, setPasswordLogin] = useState(s.password_login_enabled);

  useEffect(() => {
    setSiteName(s.site_name);
    setPasswordLogin(s.password_login_enabled);
  }, [s.site_name, s.password_login_enabled]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    save({ site_name: siteName.trim(), password_login_enabled: passwordLogin });
  };

  return (
    <Section title={t("settings.general")}>
      <form className="flex flex-col gap-4" onSubmit={submit}>
        <Input
          label={t("settings.siteName")}
          value={siteName}
          onChange={(e) => setSiteName(e.target.value)}
          required
          className="max-w-md"
        />
        <div className="flex flex-col gap-1">
          <Switch
            label={t("settings.passwordLogin")}
            checked={passwordLogin}
            onCheckedChange={setPasswordLogin}
          />
          <span className="text-xs text-kumo-subtle">{t("settings.passwordLoginHint")}</span>
        </div>
        <SaveRow busy={busy} disabled={!siteName.trim()} />
      </form>
    </Section>
  );
}

function OidcSection({ s, onSaved }: { s: AdminSettings; onSaved: (s: AdminSettings) => void }) {
  const { t, errMsg } = useI18n();
  const { info } = useSession();
  const { busy, save } = useSave(onSaved);

  const [o, setO] = useState({ ...s.oidc, client_secret: "" });
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; text: string; detail?: string } | null>(null);

  useEffect(() => setO({ ...s.oidc, client_secret: "" }), [s.oidc]);

  const set = <K extends keyof typeof o>(k: K, v: (typeof o)[K]) => setO((x) => ({ ...x, [k]: v }));

  const origin = (info.public_url || window.location.origin).replace(/\/+$/, "");
  const redirectUri = `${origin}/api/auth/oidc/callback`;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    save({
      oidc: {
        enabled: o.enabled,
        issuer: o.issuer.trim(),
        client_id: o.client_id.trim(),
        scopes: o.scopes.trim(),
        button_label: o.button_label.trim(),
        admin_group: o.admin_group.trim(),
        auto_register: o.auto_register,
        ...(o.client_secret ? { client_secret: o.client_secret } : {}),
      },
    });
  };

  const runTest = async () => {
    setTesting(true);
    setTest(null);
    try {
      const r = await api.admin.testOidc(o.issuer.trim());
      setTest({
        ok: true,
        text: t("settings.discoveryOk"),
        detail: `${r.authorization_endpoint} · ${r.jwks_uri}`,
      });
    } catch (e) {
      setTest({ ok: false, text: errMsg(e) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <Section title={t("settings.oidc")} description={t("settings.oidcDesc")}>
      <form className="flex flex-col gap-4" onSubmit={submit}>
        <Switch label={t("settings.oidcEnabled")} checked={o.enabled} onCheckedChange={(v) => set("enabled", v)} />
        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium">{t("settings.redirectUri")}</span>
          <ClipboardText text={redirectUri} size="base" />
          <span className="text-xs text-kumo-subtle">{t("settings.redirectUriHint")}</span>
        </div>
        <Input
          label={t("settings.issuer")}
          description={t("settings.issuerHint")}
          value={o.issuer}
          onChange={(e) => set("issuer", e.target.value)}
          placeholder="https://auth.example.com/application/o/browsed/"
          className="font-mono"
          required={o.enabled}
        />
        <div className="grid items-start gap-4 sm:grid-cols-2">
          <Input
            label={t("settings.clientId")}
            value={o.client_id}
            onChange={(e) => set("client_id", e.target.value)}
            className="font-mono"
            required={o.enabled}
          />
          <SensitiveInput
            label={t("settings.clientSecret")}
            description={s.oidc.has_client_secret ? t("settings.clientSecretSet") : undefined}
            value={o.client_secret}
            onValueChange={(v) => set("client_secret", v)}
            autoComplete="off"
          />
          <Input
            label={t("settings.scopes")}
            value={o.scopes}
            onChange={(e) => set("scopes", e.target.value)}
            placeholder="openid profile email groups"
            className="font-mono"
          />
          <Input
            label={t("settings.buttonLabel")}
            value={o.button_label}
            onChange={(e) => set("button_label", e.target.value)}
            placeholder={t("settings.buttonLabelPlaceholder")}
          />
        </div>
        <Input
          label={t("settings.adminGroup")}
          description={t("settings.adminGroupHint")}
          value={o.admin_group}
          onChange={(e) => set("admin_group", e.target.value)}
          placeholder="browsed-admins"
          required={false}
        />
        <div className="flex flex-col gap-1">
          <Switch
            label={t("settings.autoRegister")}
            checked={o.auto_register}
            onCheckedChange={(v) => set("auto_register", v)}
          />
          <span className="text-xs text-kumo-subtle">{t("settings.autoRegisterHint")}</span>
        </div>
        {test && (
          <Banner
            variant={test.ok ? "default" : "error"}
            icon={test.ok ? <CheckCircleIcon weight="fill" /> : <WarningCircleIcon weight="fill" />}
            title={test.text}
            description={test.detail}
          />
        )}
        <SaveRow busy={busy}>
          <Button
            type="button"
            variant="secondary"
            loading={testing}
            disabled={!o.issuer.trim()}
            className="shrink-0 whitespace-nowrap"
            onClick={runTest}
          >
            {t("settings.testDiscovery")}
          </Button>
        </SaveRow>
      </form>
    </Section>
  );
}

function DefaultsSection({
  s,
  existingImages,
  onSaved,
}: {
  s: AdminSettings;
  existingImages: readonly string[];
  onSaved: (s: AdminSettings) => void;
}) {
  const { t } = useI18n();
  const { busy, save } = useSave(onSaved);

  const [image, setImage] = useState(s.defaults.image);
  const [width, setWidth] = useState(String(s.defaults.width));
  const [height, setHeight] = useState(String(s.defaults.height));
  const [memoryMb, setMemoryMb] = useState(String(s.defaults.memory_mb));
  const [cpuCores, setCpuCores] = useState(String(s.defaults.cpu_cores));
  const [shmMb, setShmMb] = useState(String(s.defaults.shm_mb));
  const [quotaMb, setQuotaMb] = useState(String(s.defaults.transfer_quota_mb));
  const [startUrl, setStartUrl] = useState(s.defaults.start_url);
  const [timezone, setTimezone] = useState(s.defaults.timezone);
  const [locale, setLocale] = useState(s.defaults.locale);
  const [allowResize, setAllowResize] = useState(s.defaults.allow_dynamic_resize);

  useEffect(() => {
    setImage(s.defaults.image);
    setWidth(String(s.defaults.width));
    setHeight(String(s.defaults.height));
    setMemoryMb(String(s.defaults.memory_mb));
    setCpuCores(String(s.defaults.cpu_cores));
    setShmMb(String(s.defaults.shm_mb));
    setQuotaMb(String(s.defaults.transfer_quota_mb));
    setStartUrl(s.defaults.start_url);
    setTimezone(s.defaults.timezone);
    setLocale(s.defaults.locale);
    setAllowResize(s.defaults.allow_dynamic_resize);
  }, [s.defaults]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    save({
      defaults: {
        image: image.trim(),
        width: Number(width) || s.defaults.width,
        height: Number(height) || s.defaults.height,
        memory_mb: Number(memoryMb) || s.defaults.memory_mb,
        cpu_cores: Number(cpuCores) || s.defaults.cpu_cores,
        shm_mb: Number(shmMb) || s.defaults.shm_mb,
        transfer_quota_mb: Number(quotaMb) || s.defaults.transfer_quota_mb,
        start_url: startUrl.trim() || "about:blank",
        timezone: timezone.trim() || "UTC",
        locale: locale.trim() || "en-US",
        allow_dynamic_resize: allowResize,
      },
    });
  };

  return (
    <Section title={t("settings.defaults")} description={t("settings.defaultsDesc")}>
      <form className="flex flex-col gap-4" onSubmit={submit}>
        <ImagePicker
          label={t("settings.defaultImage")}
          value={image}
          onChange={setImage}
          defaultImage={s.defaults.image}
          existingImages={existingImages}
          required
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
        <div className="flex flex-col gap-1">
          <Switch
            label={t("adminBrowsers.dynamicResize")}
            checked={allowResize}
            onCheckedChange={setAllowResize}
          />
          <span className="text-xs text-kumo-subtle">{t("adminBrowsers.dynamicResizeHint")}</span>
        </div>
        <SaveRow busy={busy} disabled={!image.trim()} />
      </form>
    </Section>
  );
}
