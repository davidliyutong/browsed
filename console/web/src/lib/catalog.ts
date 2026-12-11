import type { BrowserKind, BrowserStatus, CollabMode } from "@/api";

/** Registry of supported browser engine kinds (extend as new browser-* images ship). */
export const BROWSER_KINDS: readonly BrowserKind[] = ["chromium"] as const;

/** Registry of supported collaboration modes (extend for concurrent / partitioned policies). */
export const COLLAB_MODES: readonly CollabMode[] = ["exclusive"] as const;

/** Finite browser lifecycle statuses for filter controls. */
export const BROWSER_STATUSES: readonly BrowserStatus[] = [
  "running",
  "stopped",
  "error",
  "creating",
  "deleting",
] as const;

/** Official curated Chromium browser container image reference. */
export const DEFAULT_CHROMIUM_IMAGE = "ghcr.io/davidliyutong/browsed-browser-chromium:latest";

export interface ImagePreset {
  image: string;
  kind?: BrowserKind;
}

export const CURATED_IMAGE_PRESETS: readonly ImagePreset[] = [
  { image: DEFAULT_CHROMIUM_IMAGE, kind: "chromium" },
];

export interface LocalePreset {
  code: string;
  label: string;
  keywords: string;
}

/** Curated common BCP-47 locales with native labels and bilingual search keywords. */
export const CURATED_LOCALES: readonly LocalePreset[] = [
  { code: "en-US", label: "English (United States)", keywords: "english us usa america 英语 美国" },
  { code: "en-GB", label: "English (United Kingdom)", keywords: "english uk britain 英语 英国" },
  { code: "zh-CN", label: "简体中文（中国）", keywords: "chinese simplified china mandarin 中文 简体 中国" },
  { code: "zh-TW", label: "繁體中文（台灣）", keywords: "chinese traditional taiwan 中文 繁体 台湾" },
  { code: "zh-HK", label: "繁體中文（香港）", keywords: "chinese traditional hong kong cantonese 中文 繁体 香港" },
  { code: "ja-JP", label: "日本語（日本）", keywords: "japanese japan 日语 日本" },
  { code: "ko-KR", label: "한국어 (대한민국)", keywords: "korean korea 韩语 韩国" },
  { code: "de-DE", label: "Deutsch (Deutschland)", keywords: "german germany 德语 德国" },
  { code: "fr-FR", label: "Français (France)", keywords: "french france 法语 法国" },
  { code: "es-ES", label: "Español (España)", keywords: "spanish spain 西班牙语 西班牙" },
  { code: "es-MX", label: "Español (México)", keywords: "spanish mexico 西班牙语 墨西哥" },
  { code: "pt-BR", label: "Português (Brasil)", keywords: "portuguese brazil 葡萄牙语 巴西" },
  { code: "pt-PT", label: "Português (Portugal)", keywords: "portuguese portugal 葡萄牙语 葡萄牙" },
  { code: "it-IT", label: "Italiano (Italia)", keywords: "italian italy 意大利语 意大利" },
  { code: "nl-NL", label: "Nederlands (Nederland)", keywords: "dutch netherlands 荷兰语 荷兰" },
  { code: "ru-RU", label: "Русский (Россия)", keywords: "russian russia 俄语 俄罗斯" },
  { code: "pl-PL", label: "Polski (Polska)", keywords: "polish poland 波兰语 波兰" },
  { code: "tr-TR", label: "Türkçe (Türkiye)", keywords: "turkish turkey 土耳其语 土耳其" },
  { code: "ar-SA", label: "العربية (السعودية)", keywords: "arabic saudi arabia 阿拉伯语" },
  { code: "hi-IN", label: "हिन्दी (भारत)", keywords: "hindi india 印地语 印度" },
  { code: "th-TH", label: "ไทย (ประเทศไทย)", keywords: "thai thailand 泰语 泰国" },
  { code: "vi-VN", label: "Tiếng Việt (Việt Nam)", keywords: "vietnamese vietnam 越南语 越南" },
  { code: "id-ID", label: "Bahasa Indonesia", keywords: "indonesian indonesia 印尼语 印度尼西亚" },
  { code: "sv-SE", label: "Svenska (Sverige)", keywords: "swedish sweden 瑞典语 瑞典" },
  { code: "nb-NO", label: "Norsk Bokmål (Norge)", keywords: "norwegian norway 挪威语 挪威" },
  { code: "da-DK", label: "Dansk (Danmark)", keywords: "danish denmark 丹麦语 丹麦" },
  { code: "fi-FI", label: "Suomi (Suomi)", keywords: "finnish finland 芬兰语 芬兰" },
  { code: "uk-UA", label: "Українська (Україна)", keywords: "ukrainian ukraine 乌克兰语 乌克兰" },
  { code: "he-IL", label: "עברית (ישראל)", keywords: "hebrew israel 希伯来语 以色列" },
  { code: "en-AU", label: "English (Australia)", keywords: "english australia 英语 澳大利亚" },
  { code: "en-CA", label: "English (Canada)", keywords: "english canada 英语 加拿大" },
  { code: "en-SG", label: "English (Singapore)", keywords: "english singapore 英语 新加坡" },
  { code: "fr-CA", label: "Français (Canada)", keywords: "french canada 法语 加拿大" },
  { code: "de-CH", label: "Deutsch (Schweiz)", keywords: "german switzerland 德语 瑞士" },
];

export interface TimezoneOption {
  id: string;
  offset: string;
  searchText: string;
}

const FALLBACK_TIMEZONES = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Toronto",
  "America/Sao_Paulo",
  "Europe/London",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Amsterdam",
  "Europe/Moscow",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Bangkok",
  "Asia/Singapore",
  "Asia/Shanghai",
  "Asia/Hong_Kong",
  "Asia/Taipei",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Australia/Sydney",
  "Pacific/Auckland",
];

let cachedTimezones: readonly TimezoneOption[] | null = null;

function formatUtcOffset(tz: string, refDate: Date): string {
  if (tz === "UTC") return "UTC+0";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      timeZoneName: "shortOffset",
    }).formatToParts(refDate);
    const raw = parts.find((p) => p.type === "timeZoneName")?.value ?? "";
    if (!raw || raw === "GMT") return "UTC+0";
    return raw.replace(/^GMT/, "UTC");
  } catch {
    return "";
  }
}

/**
 * Lazily computes and caches IANA timezones via `Intl.supportedValuesOf('timeZone')`
 * with guaranteed `UTC` entry and fallback list for older runtimes.
 */
export function getTimezoneOptions(): readonly TimezoneOption[] {
  if (cachedTimezones) return cachedTimezones;

  let rawIds: string[];
  try {
    const supported = (Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    rawIds = typeof supported === "function" ? supported("timeZone") : FALLBACK_TIMEZONES;
  } catch {
    rawIds = FALLBACK_TIMEZONES;
  }

  const seen = new Set<string>(["UTC"]);
  const ordered: string[] = ["UTC"];

  try {
    const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (localTz && !seen.has(localTz)) {
      seen.add(localTz);
      ordered.push(localTz);
    }
  } catch {
    // ignore
  }

  for (const id of rawIds) {
    if (id && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }

  const refDate = new Date();
  cachedTimezones = ordered.map((id) => {
    const offset = formatUtcOffset(id, refDate);
    const normalized = id.replaceAll("_", " ").replaceAll("/", " ");
    return {
      id,
      offset,
      searchText: `${id} ${normalized} ${offset}`.toLowerCase(),
    };
  });
  return cachedTimezones;
}
