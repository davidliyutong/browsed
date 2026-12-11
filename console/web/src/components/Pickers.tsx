import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Badge, Combobox, Loader, cn } from "@cloudflare/kumo";
import { PlusIcon } from "@phosphor-icons/react";
import { api, isAbortError, type User } from "@/api";
import { useI18n } from "@/i18n";
import { useDebounced } from "@/lib/hooks";
import { displayName } from "@/lib/format";
import { CURATED_IMAGE_PRESETS, CURATED_LOCALES, getTimezoneOptions } from "@/lib/catalog";

export interface PickerOption {
  value: string;
  label: string;
  secondary?: string;
  badge?: string;
  keywords?: string;
  isCustom?: boolean;
  /** True only for the ephemeral "Use custom value" action item while typing. */
  isCreateCustom?: boolean;
}

const DEFAULT_MAX_VISIBLE = 80;

export function SearchableCombobox({
  label,
  description,
  error,
  required,
  disabled,
  value,
  onChange,
  options,
  placeholder,
  searchPlaceholder,
  emptyText,
  allowCustom = false,
  mono = false,
  maxVisible = DEFAULT_MAX_VISIBLE,
  className,
  renderTriggerValue,
}: {
  label?: ReactNode;
  description?: ReactNode;
  error?: string;
  required?: boolean;
  disabled?: boolean;
  value: string;
  onChange: (value: string) => void;
  options: readonly PickerOption[];
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  allowCustom?: boolean;
  mono?: boolean;
  maxVisible?: number;
  className?: string;
  renderTriggerValue?: (option: PickerOption) => ReactNode;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");

  const selectedOption = useMemo<PickerOption | null>(() => {
    const exact = options.find((o) => o.value === value);
    if (exact) return exact;
    if (value) {
      return { value, label: value, isCustom: true };
    }
    return null;
  }, [options, value]);

  const { visibleOptions, totalMatches } = useMemo(() => {
    const trimmed = query.trim();
    const needle = trimmed.toLowerCase();

    const pool: PickerOption[] = selectedOption?.isCustom
      ? [selectedOption, ...options]
      : [...options];

    const matched = needle
      ? pool.filter((o) => {
          const hay = `${o.value} ${o.label} ${o.secondary ?? ""} ${o.keywords ?? ""}`.toLowerCase();
          return hay.includes(needle);
        })
      : pool;

    const total = matched.length;
    const sliced = matched.slice(0, maxVisible);

    if (
      allowCustom &&
      trimmed !== "" &&
      !pool.some((o) => o.value.toLowerCase() === needle)
    ) {
      sliced.push({
        value: trimmed,
        label: trimmed,
        isCustom: true,
        isCreateCustom: true,
      });
    }

    return { visibleOptions: sliced, totalMatches: total };
  }, [options, selectedOption, query, allowCustom, maxVisible]);

  const resolvedPlaceholder = placeholder ?? t("pickers.searchPlaceholder");
  const resolvedSearchPlaceholder = searchPlaceholder ?? t("pickers.searchPlaceholder");
  const resolvedEmpty = emptyText ?? t("pickers.noMatches");

  return (
    <div className="min-w-0 w-full [&>*]:min-w-0">
      <Combobox<PickerOption>
        label={label}
        description={description}
        error={error}
        required={required}
        disabled={disabled}
        value={selectedOption}
        onValueChange={(next) => {
          if (!next) return;
          onChange(next.value);
        }}
        items={visibleOptions}
        filter={null}
        inputValue={query}
        onInputValueChange={(next) => setQuery(next)}
        onOpenChange={(open) => {
          if (!open) setQuery("");
        }}
        isItemEqualToValue={(a, b) => a.value === b.value}
        itemToStringLabel={(item) => item.label}
        autoHighlight
      >
        <Combobox.TriggerValue
          className={cn(
            "w-full min-w-0 max-w-full justify-start overflow-hidden text-left",
            mono && "font-mono",
            className,
          )}
          placeholder={resolvedPlaceholder}
        >
          {(selected: PickerOption | null) =>
            selected ? (
              <span
                className="min-w-0 flex-1 truncate text-left"
                title={selected.secondary || selected.value || selected.label}
              >
                {renderTriggerValue ? renderTriggerValue(selected) : selected.label}
              </span>
            ) : (
              <span className="min-w-0 flex-1 truncate text-left text-kumo-placeholder">
                {resolvedPlaceholder}
              </span>
            )
          }
        </Combobox.TriggerValue>
        <Combobox.Content
          positionMethod="fixed"
          collisionPadding={12}
          className="z-50 w-[max(var(--anchor-width),16rem)] max-w-[min(28rem,calc(100vw-2rem))] overflow-hidden"
        >
          <Combobox.Input placeholder={resolvedSearchPlaceholder} />
          <Combobox.Empty>{resolvedEmpty}</Combobox.Empty>
          <Combobox.List className="max-h-60">
            {(item: PickerOption) => (
              <Combobox.Item
                key={item.isCreateCustom ? `__custom__:${item.value}` : item.value || "__empty__"}
                value={item}
                className="[&>div]:min-w-0"
              >
                {item.isCreateCustom ? (
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5 truncate text-sm">
                      <PlusIcon size={14} className="shrink-0 text-kumo-link" />
                      <span className={cn("truncate", mono && "font-mono")}>
                        {t("pickers.useCustom", { value: item.value })}
                      </span>
                    </span>
                    <Badge variant="outline" className="shrink-0">
                      {t("pickers.customTag")}
                    </Badge>
                  </div>
                ) : (
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div
                        className={cn("truncate text-sm text-kumo-default", mono && item.value !== "" && "font-mono text-xs")}
                        title={item.value || item.label}
                      >
                        {item.label}
                      </div>
                      {item.secondary && (
                        <div
                          className={cn("truncate text-xs text-kumo-subtle", mono && "font-mono")}
                          title={item.secondary}
                        >
                          {item.secondary}
                        </div>
                      )}
                    </div>
                    {item.badge && (
                      <Badge variant="outline" className="shrink-0">
                        {item.badge}
                      </Badge>
                    )}
                  </div>
                )}
              </Combobox.Item>
            )}
          </Combobox.List>
          {totalMatches > maxVisible && (
            <div className="border-t border-kumo-hairline px-3 pt-1.5 pb-0.5 text-xs text-kumo-subtle">
              {t("pickers.moreResultsHint", { shown: maxVisible, total: totalMatches })}
            </div>
          )}
        </Combobox.Content>
      </Combobox>
    </div>
  );
}

export function TimezonePicker({
  label,
  description,
  error,
  required,
  disabled,
  value,
  onChange,
}: {
  label?: ReactNode;
  description?: ReactNode;
  error?: string;
  required?: boolean;
  disabled?: boolean;
  value: string;
  onChange: (tz: string) => void;
}) {
  const { t } = useI18n();
  const options = useMemo<PickerOption[]>(
    () =>
      getTimezoneOptions().map((tz) => ({
        value: tz.id,
        label: tz.id,
        badge: tz.offset || undefined,
        keywords: tz.searchText,
      })),
    [],
  );

  return (
    <SearchableCombobox
      label={label}
      description={description}
      error={error}
      required={required}
      disabled={disabled}
      value={value}
      onChange={onChange}
      options={options}
      placeholder={t("pickers.timezonePlaceholder")}
      searchPlaceholder={t("pickers.timezoneSearch")}
      allowCustom
      renderTriggerValue={(opt) =>
        opt.badge ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate">{opt.label}</span>
            <span className="shrink-0 font-mono text-xs text-kumo-subtle">{opt.badge}</span>
          </span>
        ) : (
          opt.label
        )
      }
    />
  );
}

export function LocalePicker({
  label,
  description,
  error,
  required,
  disabled,
  value,
  onChange,
}: {
  label?: ReactNode;
  description?: ReactNode;
  error?: string;
  required?: boolean;
  disabled?: boolean;
  value: string;
  onChange: (locale: string) => void;
}) {
  const { t } = useI18n();
  const options = useMemo<PickerOption[]>(
    () =>
      CURATED_LOCALES.map((loc) => ({
        value: loc.code,
        label: loc.label,
        badge: loc.code,
        keywords: `${loc.code} ${loc.keywords}`,
      })),
    [],
  );

  return (
    <SearchableCombobox
      label={label}
      description={description}
      error={error}
      required={required}
      disabled={disabled}
      value={value}
      onChange={onChange}
      options={options}
      placeholder={t("pickers.localePlaceholder")}
      searchPlaceholder={t("pickers.localeSearch")}
      allowCustom
      renderTriggerValue={(opt) => (opt.badge ? `${opt.value} — ${opt.label}` : opt.label)}
    />
  );
}

export function ImagePicker({
  label,
  description,
  error,
  required,
  disabled,
  value,
  onChange,
  defaultImage,
  existingImages = [],
  allowEmpty = false,
}: {
  label?: ReactNode;
  description?: ReactNode;
  error?: string;
  required?: boolean;
  disabled?: boolean;
  value: string;
  onChange: (image: string) => void;
  defaultImage?: string;
  existingImages?: readonly string[];
  allowEmpty?: boolean;
}) {
  const { t } = useI18n();

  const options = useMemo<PickerOption[]>(() => {
    const items: PickerOption[] = [];
    const seen = new Set<string>();
    const trimmedDefault = defaultImage?.trim() ?? "";

    if (allowEmpty) {
      items.push({
        value: "",
        label: t("pickers.imageUseDefault"),
        secondary: trimmedDefault || undefined,
        badge: t("pickers.imageDefaultBadge"),
        keywords: `default ${trimmedDefault}`,
      });
    }

    const add = (img: string, badge?: string) => {
      const clean = img.trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      items.push({ value: clean, label: clean, badge });
    };

    if (!allowEmpty && trimmedDefault) {
      add(trimmedDefault, t("pickers.imageDefaultBadge"));
    }
    for (const preset of CURATED_IMAGE_PRESETS) {
      add(preset.image, t("pickers.imagePresetBadge"));
    }
    if (allowEmpty && trimmedDefault) {
      add(trimmedDefault);
    }
    for (const img of existingImages) {
      add(img, t("pickers.imageInUseBadge"));
    }
    return items;
  }, [allowEmpty, defaultImage, existingImages, t]);

  return (
    <SearchableCombobox
      label={label}
      description={description}
      error={error}
      required={required}
      disabled={disabled}
      value={value}
      onChange={onChange}
      options={options}
      placeholder={t("pickers.imagePlaceholder")}
      searchPlaceholder={t("pickers.imageSearch")}
      allowCustom
      mono
      renderTriggerValue={(opt) =>
        opt.value === "" ? (
          <span className="font-sans text-kumo-subtle">{opt.label}</span>
        ) : (
          opt.value
        )
      }
    />
  );
}

const USER_PICKER_LIMIT = 30;

export function UserPicker({
  label,
  description,
  disabled,
  value,
  onChange,
  excludeUserIds,
  excludeAdmins = true,
  activeOnly = true,
  refreshKey,
}: {
  label?: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  value: User | null;
  onChange: (user: User | null) => void;
  excludeUserIds?: ReadonlySet<string>;
  excludeAdmins?: boolean;
  activeOnly?: boolean;
  refreshKey?: string | number;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebounced(query.trim(), 200);

  const [results, setResults] = useState<User[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setQuery("");
    setResults([]);
    setHasMore(false);
  }, [refreshKey]);

  useEffect(() => {
    if (!open) return;
    const ac = new AbortController();
    setLoading(true);
    api.admin
      .users({ q: debouncedQuery || undefined, limit: USER_PICKER_LIMIT }, { signal: ac.signal })
      .then((res) => {
        if (ac.signal.aborted) return;
        setResults(res.users);
        setHasMore(res.next_cursor != null);
      })
      .catch((err) => {
        if (isAbortError(err)) return;
        setResults([]);
        setHasMore(false);
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [debouncedQuery, open, refreshKey]);

  const candidates = useMemo(
    () =>
      results.filter(
        (u) =>
          (!excludeAdmins || u.role !== "admin") &&
          (!activeOnly || u.status === "active") &&
          !excludeUserIds?.has(u.id),
      ),
    [results, excludeAdmins, activeOnly, excludeUserIds],
  );

  // Keep selected value valid if it becomes excluded (e.g. just added as member).
  useEffect(() => {
    if (value && excludeUserIds?.has(value.id)) {
      onChange(null);
    }
  }, [value, excludeUserIds, onChange]);

  const placeholder = t("pickers.userPlaceholder");

  return (
    <div className="min-w-0 w-full [&>*]:min-w-0">
      <Combobox<User>
        label={label}
        description={description}
        disabled={disabled}
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) setQuery("");
        }}
        value={value}
        onValueChange={(next) => {
          if (next === undefined) return;
          onChange(next ?? null);
        }}
        items={candidates}
        filter={null}
        inputValue={query}
        onInputValueChange={(next) => setQuery(next)}
        isItemEqualToValue={(a, b) => a.id === b.id}
        itemToStringLabel={(u) => `${displayName(u)} (@${u.username})`}
        autoHighlight
      >
        <Combobox.TriggerValue
          className="w-full min-w-0 max-w-full justify-start overflow-hidden text-left"
          placeholder={placeholder}
        >
          {(selected: User | null) =>
            selected ? (
              <span className="min-w-0 flex-1 truncate text-left">
                {displayName(selected)}{" "}
                <span className="text-kumo-subtle">(@{selected.username})</span>
              </span>
            ) : (
              <span className="min-w-0 flex-1 truncate text-left text-kumo-placeholder">{placeholder}</span>
            )
          }
        </Combobox.TriggerValue>
        <Combobox.Content
          positionMethod="fixed"
          collisionPadding={12}
          className="z-50 w-(--anchor-width) max-w-[min(28rem,calc(100vw-2rem))] overflow-hidden"
        >
          <Combobox.Input placeholder={t("pickers.userSearch")} />
          {loading ? (
            <div className="flex items-center gap-2 px-3 py-2.5 text-xs text-kumo-subtle">
              <Loader size={14} />
              <span>{t("pickers.searching")}</span>
            </div>
          ) : (
            <Combobox.Empty>
              {query.trim()
                ? t("pickers.userNoMatches", { query: query.trim() })
                : t("pickers.userEmpty")}
            </Combobox.Empty>
          )}
          <Combobox.List className="max-h-60">
            {(u: User) => (
              <Combobox.Item key={u.id} value={u} className="[&>div]:min-w-0">
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-kumo-default">{displayName(u)}</div>
                  <div className="truncate text-xs text-kumo-subtle">
                    @{u.username}
                    {u.email ? ` · ${u.email}` : ""}
                  </div>
                </div>
              </Combobox.Item>
            )}
          </Combobox.List>
          {hasMore && !loading && (
            <div className="border-t border-kumo-hairline px-3 pt-1.5 pb-0.5 text-xs text-kumo-subtle">
              {t("pickers.userNarrowHint")}
            </div>
          )}
        </Combobox.Content>
      </Combobox>
    </div>
  );
}
