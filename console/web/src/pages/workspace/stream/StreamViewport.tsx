import { forwardRef } from "react";
import { Empty } from "@cloudflare/kumo";
import { WarningCircleIcon } from "@phosphor-icons/react";
import { useI18n } from "@/i18n";
import { RfbCanvas } from "./RfbCanvas";
import type { StreamViewportHandle, StreamViewportProps } from "./types";

/**
 * Protocol-dispatched remote browser viewport.
 * Add future protocol adapters (`kasmvnc`, `webrtc`) here without coupling `BrowserWorkspace`.
 */
export const StreamViewport = forwardRef<StreamViewportHandle, StreamViewportProps>(
  function StreamViewport({ protocol, ...rest }, ref) {
    const { t } = useI18n();

    switch (protocol) {
      case "rfb-novnc":
        return <RfbCanvas ref={ref} {...rest} />;
      default: {
        const unsupported: string = protocol;
        return (
          <div className="flex h-full items-center justify-center p-6">
            <Empty
              size="sm"
              icon={<WarningCircleIcon size={40} weight="duotone" className="text-kumo-danger" />}
              title={t("workspace.unsupportedProtocol", { protocol: unsupported })}
            />
          </div>
        );
      }
    }
  },
);
