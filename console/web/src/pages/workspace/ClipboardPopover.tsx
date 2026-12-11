import { useState } from "react";
import { Banner, Button, Popover, Textarea } from "@cloudflare/kumo";
import {
  ClipboardTextIcon,
  CopyIcon,
  LockSimpleIcon,
  PaperPlaneRightIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import { useI18n } from "@/i18n";
import { copyText, toast } from "@/lib/toast";

export function ClipboardPopover({
  canControl,
  remoteText,
  onSend,
  onOpenChange,
}: {
  canControl: boolean;
  remoteText: string;
  onSend: (text: string) => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [denied, setDenied] = useState(false);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) setDenied(false);
    onOpenChange?.(next);
  };

  const sendDraft = () => {
    if (!canControl || !draft) return;
    onSend(draft);
    toast.success(t("workspace.clipboardSent"));
  };

  const pasteFromLocal = async () => {
    if (!canControl) return;
    setDenied(false);
    try {
      const text = await navigator.clipboard.readText();
      setDraft(text);
      if (text) {
        onSend(text);
        toast.success(t("workspace.clipboardSent"));
      }
    } catch {
      setDenied(true);
    }
  };

  const copyRemoteToLocal = async () => {
    if (!remoteText) return;
    setDenied(false);
    try {
      await copyText(remoteText);
      toast.success(t("common.copied"));
    } catch {
      setDenied(true);
    }
  };

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Popover.Trigger
        render={
          <Button variant="ghost" size="sm" icon={ClipboardTextIcon} aria-label={t("workspace.clipboard")}>
            <span className="hidden md:inline">{t("workspace.clipboard")}</span>
          </Button>
        }
      />
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={8}>
          <Popover.Popup className="w-[380px] max-w-[92vw] rounded-lg bg-kumo-base p-4 shadow-lg ring ring-kumo-line">
            <div className="flex flex-col gap-3">
              <div>
                <Popover.Title className="m-0 text-sm font-semibold text-kumo-default">
                  {t("workspace.clipboardTitle")}
                </Popover.Title>
                <Popover.Description className="m-0 mt-0.5 text-xs text-kumo-subtle">
                  {t("workspace.clipboardDesc")}
                </Popover.Description>
              </div>

              {!canControl ? (
                <div className="flex items-start gap-2 rounded-md bg-kumo-tint p-3 text-xs text-kumo-subtle">
                  <LockSimpleIcon size={16} className="mt-0.5 shrink-0" />
                  <span>{t("workspace.clipboardViewOnly")}</span>
                </div>
              ) : (
                <>
                  {denied && (
                    <Banner
                      variant="alert"
                      icon={<WarningCircleIcon weight="fill" />}
                      title={t("workspace.clipboardDenied")}
                    />
                  )}
                  <Textarea
                    aria-label={t("workspace.clipboardTitle")}
                    placeholder={t("workspace.clipboardPlaceholder")}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    rows={3}
                    className="w-full font-mono text-xs"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={ClipboardTextIcon}
                      className="shrink-0 whitespace-nowrap"
                      onClick={pasteFromLocal}
                    >
                      {t("workspace.clipboardPasteLocal")}
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      icon={PaperPlaneRightIcon}
                      disabled={!draft}
                      className="shrink-0 whitespace-nowrap"
                      onClick={sendDraft}
                    >
                      {t("workspace.clipboardSend")}
                    </Button>
                  </div>

                  {remoteText && (
                    <div className="flex flex-col gap-1.5 border-t border-kumo-hairline pt-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-kumo-subtle">
                          {t("workspace.clipboardLastReceived")}
                        </span>
                        <Button size="xs" variant="ghost" icon={CopyIcon} onClick={copyRemoteToLocal}>
                          {t("workspace.clipboardCopyLocal")}
                        </Button>
                      </div>
                      <pre className="m-0 max-h-24 overflow-auto rounded-md bg-kumo-tint p-2 font-mono text-xs whitespace-pre-wrap break-all text-kumo-default">
                        {remoteText}
                      </pre>
                    </div>
                  )}
                </>
              )}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
