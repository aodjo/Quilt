import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { messages } from './messages';
import { getPreferredLocale, LOCALE_STORAGE_KEY, type Locale } from './locale';

type Params = Record<string, string | number | undefined | null>;

interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: (key: string, params?: Params) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: 'ko',
  setLocale: () => {},
  t: (key) => key,
});

function format(template: string, params: Params = {}) {
  return template.replace(/\{(\w+)\}/g, (_, token) => {
    const value = params[token];
    if (value === null || value === undefined) return '';
    return String(value);
  });
}

function translate(locale: Locale, key: string, params?: Params) {
  const template = messages[locale][key] ?? messages.ko[key] ?? key;
  return format(template, params);
}

/**
 * Provides application locale and translator.
 *
 * @param props Provider props
 * @return I18n context provider
 */
export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => getPreferredLocale());

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const setLocale = useCallback((nextLocale: Locale) => {
    setLocaleState(nextLocale);
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, nextLocale);
    } catch {
      // ignore storage errors in private mode
    }
    if (typeof document !== 'undefined') {
      document.documentElement.lang = nextLocale;
    }
  }, []);

  const t = useCallback(
    (key: string, params?: Params) => {
      return translate(locale, key, params);
    },
    [locale],
  );

  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/**
 * Returns i18n context.
 *
 * @return Locale and translation helpers
 */
export function useI18n() {
  return useContext(I18nContext);
}
