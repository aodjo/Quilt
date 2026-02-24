export type Locale = 'ko' | 'en';

export const DEFAULT_LOCALE: Locale = 'ko';
export const LOCALE_STORAGE_KEY = 'quilt.locale';
const SUPPORTED_LOCALES = new Set<Locale>(['ko', 'en']);

/**
 * Normalizes a locale string into a supported locale.
 *
 * @param value Raw locale value
 * @return Supported locale
 */
export function normalizeLocale(value: unknown): Locale {
  if (typeof value !== 'string') return DEFAULT_LOCALE;
  const lower = value.toLowerCase();
  if (SUPPORTED_LOCALES.has(lower as Locale)) return lower as Locale;
  const base = lower.split('-')[0];
  if (SUPPORTED_LOCALES.has(base as Locale)) return base as Locale;
  return DEFAULT_LOCALE;
}

/**
 * Gets a stored locale from localStorage.
 *
 * @return Stored locale or null
 */
export function getStoredLocale(): Locale | null {
  try {
    const stored = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (!stored) return null;
    return normalizeLocale(stored);
  } catch {
    return null;
  }
}

/**
 * Gets the preferred locale from storage or browser language.
 *
 * @return Preferred locale
 */
export function getPreferredLocale(): Locale {
  const stored = getStoredLocale();
  if (stored) return stored;
  if (typeof navigator !== 'undefined') {
    return normalizeLocale(navigator.language);
  }
  return DEFAULT_LOCALE;
}
