import { useState, type FormEvent } from "react";
import { Navigate, useNavigate } from "react-router";
import { Banner, Button, Input, SensitiveInput } from "@cloudflare/kumo";
import { RocketLaunchIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { api } from "@/api";
import { useI18n } from "@/i18n";
import { useSession } from "@/lib/session";
import { formValues } from "@/lib/form";
import { USERNAME_RE } from "@/lib/format";
import { toast } from "@/lib/toast";
import { Card, CardHeader, CenteredLayout } from "@/components/CenteredLayout";

export function SetupPage() {
  const { t, errMsg } = useI18n();
  const { info, setUser, refresh } = useSession();
  const navigate = useNavigate();
  const [invalid, setInvalid] = useState<"username" | "short" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  if (!info.setup_required) return <Navigate to="/browsers" replace />;

  const badUsername = invalid === "username";
  const short = invalid === "short";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const { secret = "", username = "", email = "", password = "" } = formValues(e);
    const uname = username.trim();
    const problem = !USERNAME_RE.test(uname) ? "username" : password.length < 8 ? "short" : null;
    setInvalid(problem);
    if (problem) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.setup({
        secret: secret.trim(),
        username: uname,
        password,
        email: email.trim() || undefined,
      });
      setUser(res.user);
      await refresh();
      toast.success(t("setup.doneTitle"));
      navigate("/browsers", { replace: true });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <CenteredLayout width="max-w-[480px]" title={t("setup.title", { name: info.name })}>
      <Card>
        <CardHeader
          icon={<RocketLaunchIcon size={32} weight="duotone" />}
          title={t("setup.title", { name: info.name })}
          subtitle={t("setup.subtitle")}
        />
        <form method="post" className="flex flex-col gap-4" onSubmit={submit}>
          {error != null && <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={errMsg(error)} />}
          <SensitiveInput
            label={t("setup.secret")}
            description={t("setup.secretHint")}
            name="secret"
            required
            autoFocus
          />
          <Input
            label={t("common.username")}
            name="username"
            defaultValue="admin"
            onChange={() => badUsername && setInvalid(null)}
            required
            autoComplete="username"
            error={badUsername ? t("setup.usernameInvalid") : undefined}
          />
          <Input
            label={t("common.password")}
            type="password"
            name="password"
            onChange={() => short && setInvalid(null)}
            required
            autoComplete="new-password"
            error={short ? t("setup.passwordShort") : undefined}
          />
          <Input label={t("common.email")} type="email" name="email" autoComplete="email" required={false} />
          <Button type="submit" variant="primary" loading={busy} className="mt-2 w-full justify-center">
            {t("setup.submit")}
          </Button>
        </form>
      </Card>
    </CenteredLayout>
  );
}
