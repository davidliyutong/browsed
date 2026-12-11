import { Badge } from "@cloudflare/kumo";
import type { BrowserRole, BrowserStatus, GlobalRole } from "@/api";
import { useT } from "@/i18n";

export function BrowserStatusBadge({ status }: { status: BrowserStatus }) {
  const t = useT();
  const variant =
    status === "running"
      ? "success"
      : status === "error"
        ? "error"
        : status === "creating" || status === "deleting"
          ? "warning"
          : "neutral";
  return (
    <Badge variant={variant} appearance="dot">
      {t(`browserStatus.${status}`)}
    </Badge>
  );
}

export function BrowserRoleBadge({ role }: { role: BrowserRole }) {
  const t = useT();
  return <Badge variant={role === "operator" ? "blue" : "neutral"}>{t(`browserRole.${role}`)}</Badge>;
}

export function GlobalRoleBadge({ role }: { role: GlobalRole }) {
  const t = useT();
  return <Badge variant={role === "admin" ? "orange" : "neutral"}>{t(`role.${role}`)}</Badge>;
}
