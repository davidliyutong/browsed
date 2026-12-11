import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { Button, LayerCard } from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  BrowsersIcon,
  CpuIcon,
  GearSixIcon,
  GlobeIcon,
  KeyIcon,
  PlayCircleIcon,
  UsersThreeIcon,
} from "@phosphor-icons/react";
import { api } from "@/api";
import { useI18n } from "@/i18n";
import { useAsync } from "@/lib/hooks";
import { formatNumber } from "@/lib/format";
import { ErrorState, Loading, Page, Section } from "@/components/Page";
import { MfaBanner } from "@/components/MfaBanner";

export function OverviewPage() {
  const { t, lang } = useI18n();
  const navigate = useNavigate();
  const overview = useAsync(() => api.admin.overview(), []);
  const d = overview.data;

  return (
    <Page
      title={t("overview.title")}
      description={t("overview.subtitle")}
      actions={
        <Button
          variant="secondary"
          icon={ArrowClockwiseIcon}
          loading={overview.loading && d != null}
          onClick={overview.reload}
        >
          {t("common.refresh")}
        </Button>
      }
    >
      <MfaBanner />
      {overview.error != null && <ErrorState error={overview.error} onRetry={overview.reload} />}
      {!d ? (
        overview.loading && <Loading />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
            <MetricTile
              icon={<UsersThreeIcon size={18} weight="duotone" />}
              label={t("overview.users")}
              value={formatNumber(d.users_total, lang)}
            />
            <MetricTile
              icon={<GlobeIcon size={18} weight="duotone" />}
              label={t("overview.browsersTotal")}
              value={formatNumber(d.browsers_total, lang)}
            />
            <MetricTile
              icon={<PlayCircleIcon size={18} weight="duotone" className="text-kumo-success" />}
              label={t("overview.browsersRunning")}
              value={formatNumber(d.browsers_running, lang)}
            />
            <MetricTile
              icon={<KeyIcon size={18} weight="duotone" />}
              label={t("overview.activeSessions")}
              value={formatNumber(d.active_sessions, lang)}
            />
            <MetricTile
              icon={<CpuIcon size={18} weight="duotone" />}
              label={t("overview.runtime")}
              value={d.runtime_type}
              mono
            />
          </div>

          <Section title={t("overview.quickLinks")}>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                icon={BrowsersIcon}
                className="shrink-0 whitespace-nowrap"
                onClick={() => navigate("/admin/browsers")}
              >
                {t("overview.manageBrowsers")}
              </Button>
              <Button
                variant="secondary"
                icon={UsersThreeIcon}
                className="shrink-0 whitespace-nowrap"
                onClick={() => navigate("/admin/users")}
              >
                {t("overview.manageUsers")}
              </Button>
              <Button
                variant="secondary"
                icon={GearSixIcon}
                className="shrink-0 whitespace-nowrap"
                onClick={() => navigate("/admin/settings")}
              >
                {t("overview.configureSettings")}
              </Button>
            </div>
          </Section>
        </>
      )}
    </Page>
  );
}

function MetricTile({
  icon,
  label,
  value,
  mono,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <LayerCard>
      <LayerCard.Primary className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2 text-kumo-subtle">
          <span className="text-sm">{label}</span>
          {icon}
        </div>
        <span className={mono ? "font-mono text-2xl font-semibold text-kumo-default" : "text-2xl font-semibold tabular-nums text-kumo-default"}>
          {value}
        </span>
      </LayerCard.Primary>
    </LayerCard>
  );
}
