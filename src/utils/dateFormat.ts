import type { AppLanguage } from '../i18n/translations';

export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
export const RECENTLY_ACTIVE_WINDOW_MS = 5 * 60 * 1000;

export function parseUtcDate(timestamp?: string | null): Date | null {
  if (!timestamp) return null;
  const trimmed = String(timestamp).trim();
  if (!trimmed) return null;

  // Already has timezone info ('Z', 'z', or '+HH:MM'/'-HH:MM' offset at end)
  const hasTimezone = /(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(trimmed);
  let normalized = trimmed;

  // SQLite CURRENT_TIMESTAMP format: "YYYY-MM-DD HH:MM:SS" (optionally with fractional seconds)
  if (!hasTimezone && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmed)) {
    normalized = `${trimmed.replace(' ', 'T')}Z`;
  }

  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    const fallback = new Date(trimmed);
    return Number.isNaN(fallback.getTime()) ? null : fallback;
  }
  return parsed;
}

export function formatUtcDate(
  timestamp?: string | null,
  locales?: string | string[],
  options?: Intl.DateTimeFormatOptions
): string {
  const date = parseUtcDate(timestamp);
  if (!date) return '';
  return options ? date.toLocaleDateString(locales, options) : date.toLocaleDateString(locales);
}

export function formatUtcDateTime(
  timestamp?: string | null,
  locales?: string | string[],
  options?: Intl.DateTimeFormatOptions
): string {
  const date = parseUtcDate(timestamp);
  if (!date) return '';
  return options ? date.toLocaleString(locales, options) : date.toLocaleString(locales);
}

export function isExcludedTestAccount(name?: string | null, email?: string | null): boolean {
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim();
  const emailLocal = cleanEmail.includes('@') ? cleanEmail.split('@')[0] : cleanEmail;
  return /^(?:e2e|probe)/i.test(cleanName) || /^(?:e2e|probe)/i.test(emailLocal);
}

export function parseActivityTimestampMs(timestamp?: string | number | null): number {
  if (typeof timestamp === 'number') {
    return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0;
  }
  if (!timestamp) return 0;
  const trimmed = String(timestamp).trim();
  if (!trimmed) return 0;
  if (/^\d{10}$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  if (/^\d{13}$/.test(trimmed)) {
    return Number(trimmed);
  }
  const date = parseUtcDate(trimmed);
  return date ? date.getTime() : 0;
}

export function resolveMostRecentActivityMs(
  ...timestamps: Array<string | number | null | undefined>
): number {
  let latest = 0;
  for (const ts of timestamps) {
    const ms = parseActivityTimestampMs(ts);
    if (ms > latest) latest = ms;
  }
  return latest;
}

export function pickMostRecentTimestampString(
  ...timestamps: Array<string | null | undefined>
): string {
  let bestStr = '';
  let bestMs = 0;
  for (const ts of timestamps) {
    if (!ts || !ts.trim()) continue;
    const ms = parseActivityTimestampMs(ts);
    if (ms > bestMs || (!bestStr && ms === 0)) {
      bestMs = ms;
      bestStr = ts.trim();
    }
  }
  return bestStr;
}

const EASTERN_ARABIC_DIGITS = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'] as const;

export function toLocalizedDigits(value: number, lang: AppLanguage): string {
  const str = String(Math.max(0, Math.floor(value)));
  if (lang === 'en') return str;
  return str.replace(/\d/g, (d) => EASTERN_ARABIC_DIGITS[Number(d)] ?? d);
}

export interface RelativeLastActiveResult {
  text: string;
  isRecentlyActive: boolean;
  timestampMs: number;
  ageMs: number;
}

function formatArabicUnit(
  count: number,
  forms: { singular: string; dual: string; plural3to10: string; singular11plus: string }
): string {
  if (count === 1) return `منذ ${forms.singular}`;
  if (count === 2) return `منذ ${forms.dual}`;
  const digits = toLocalizedDigits(count, 'ar');
  if (count >= 3 && count <= 10) return `منذ ${digits} ${forms.plural3to10}`;
  return `منذ ${digits} ${forms.singular11plus}`;
}

export function formatRelativeLastActive(
  timestampOrMs: string | number | null | undefined,
  lang: AppLanguage,
  options?: { nowMs?: number; isOnline?: boolean }
): RelativeLastActiveResult {
  const nowMs = options?.nowMs ?? Date.now();
  const isOnline = Boolean(options?.isOnline);
  const timestampMs = parseActivityTimestampMs(timestampOrMs);

  const justNowText = lang === 'ku' ? 'ئێستا' : lang === 'ar' ? 'الآن' : 'Just now';

  if (timestampMs <= 0) {
    if (isOnline) {
      return {
        text: justNowText,
        isRecentlyActive: true,
        timestampMs: nowMs,
        ageMs: 0,
      };
    }
    return {
      text: '',
      isRecentlyActive: false,
      timestampMs: 0,
      ageMs: Number.POSITIVE_INFINITY,
    };
  }

  const ageMs = Math.max(0, nowMs - timestampMs);
  const isRecentlyActive = isOnline || ageMs <= RECENTLY_ACTIVE_WINDOW_MS;

  if (ageMs < 60_000) {
    return {
      text: justNowText,
      isRecentlyActive,
      timestampMs,
      ageMs,
    };
  }

  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 60) {
    const text =
      lang === 'ku'
        ? `${toLocalizedDigits(minutes, 'ku')} خولەک پێش ئێستا`
        : lang === 'ar'
        ? formatArabicUnit(minutes, {
            singular: 'دقيقة واحدة',
            dual: 'دقيقتين',
            plural3to10: 'دقائق',
            singular11plus: 'دقيقة',
          })
        : minutes === 1
        ? '1 minute ago'
        : `${minutes} minutes ago`;
    return { text, isRecentlyActive, timestampMs, ageMs };
  }

  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const text =
      lang === 'ku'
        ? `${toLocalizedDigits(hours, 'ku')} کاتژمێر پێش ئێستا`
        : lang === 'ar'
        ? formatArabicUnit(hours, {
            singular: 'ساعة واحدة',
            dual: 'ساعتين',
            plural3to10: 'ساعات',
            singular11plus: 'ساعة',
          })
        : hours === 1
        ? '1 hour ago'
        : `${hours} hours ago`;
    return { text, isRecentlyActive, timestampMs, ageMs };
  }

  const days = Math.floor(hours / 24);
  if (days < 30) {
    const text =
      lang === 'ku'
        ? `${toLocalizedDigits(days, 'ku')} ڕۆژ پێش ئێستا`
        : lang === 'ar'
        ? formatArabicUnit(days, {
            singular: 'يوم واحد',
            dual: 'يومين',
            plural3to10: 'أيام',
            singular11plus: 'يوماً',
          })
        : days === 1
        ? '1 day ago'
        : `${days} days ago`;
    return { text, isRecentlyActive, timestampMs, ageMs };
  }

  const months = Math.max(1, Math.floor(days / 30));
  if (months < 12) {
    const text =
      lang === 'ku'
        ? `${toLocalizedDigits(months, 'ku')} مانگ پێش ئێستا`
        : lang === 'ar'
        ? formatArabicUnit(months, {
            singular: 'شهر واحد',
            dual: 'شهرين',
            plural3to10: 'أشهر',
            singular11plus: 'شهراً',
          })
        : months === 1
        ? '1 month ago'
        : `${months} months ago`;
    return { text, isRecentlyActive, timestampMs, ageMs };
  }

  const years = Math.max(1, Math.floor(days / 365));
  const text =
    lang === 'ku'
      ? `${toLocalizedDigits(years, 'ku')} ساڵ پێش ئێستا`
      : lang === 'ar'
      ? formatArabicUnit(years, {
          singular: 'سنة واحدة',
          dual: 'سنتين',
          plural3to10: 'سنوات',
          singular11plus: 'سنة',
        })
      : years === 1
      ? '1 year ago'
      : `${years} years ago`;
  return { text, isRecentlyActive, timestampMs, ageMs };
}
