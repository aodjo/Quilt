/**
 * Request locale resolution and message translation.
 *
 * Ported from server/lib/i18n.js, including its quirks: normalizeLocale falls
 * back to everything before the first hyphen, which is what makes a raw
 * `accept-language: en-US,en;q=0.9` header resolve to 'en'. Reproduced rather
 * than "fixed" so the same request keeps getting the same language it did on
 * the Express deployment.
 */
import type { MiddlewareHandler } from 'hono';
import type { AppEnv, Locale } from '../types';
import en from '../i18n/en.json';
import ko from '../i18n/ko.json';

/** Language used when nothing usable is offered. */
const DEFAULT_LOCALE: Locale = 'ko';

/** Locales with a dictionary. */
const SUPPORTED_LOCALES = new Set<string>(['ko', 'en']);

/** The dictionaries themselves, read as plain nested JSON. */
const DICT: Record<Locale, unknown> = { ko, en };

/**
 * Narrows an arbitrary language tag to a supported locale.
 *
 * @param locale Raw tag from a header or query parameter.
 * @return 'ko' or 'en'.
 */
export function normalizeLocale(locale: string | null | undefined): Locale {
  if (!locale) return DEFAULT_LOCALE;
  const lower = String(locale).toLowerCase();
  if (SUPPORTED_LOCALES.has(lower)) return lower as Locale;
  const base = lower.split('-')[0];
  if (base && SUPPORTED_LOCALES.has(base)) return base as Locale;
  return DEFAULT_LOCALE;
}

/**
 * Looks up a dotted key in one dictionary.
 *
 * @param dict Dictionary to search.
 * @param key Dotted key, for example 'errors.notFound'.
 * @return The string, or null when the key is absent or not a string.
 */
function pick(dict: unknown, key: string): string | null {
  let cursor: unknown = dict;
  for (const part of key.split('.')) {
    if (!cursor || typeof cursor !== 'object') return null;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return typeof cursor === 'string' ? cursor : null;
}

/**
 * Translates a key, interpolating `{token}` placeholders.
 *
 * Falls back to the default locale, then to the key itself — a missing
 * translation must never turn into an empty error message.
 *
 * @param locale Resolved locale.
 * @param key Dotted message key.
 * @param params Interpolation values.
 * @return Translated message.
 */
export function translate(
  locale: Locale,
  key: string,
  params: Record<string, string | number> = {},
): string {
  const value = pick(DICT[locale], key) ?? pick(DICT[DEFAULT_LOCALE], key);
  if (value === null) return key;

  return value.replace(/\{(\w+)\}/g, (_match, token: string) => {
    const replacement = params[token];
    return replacement === undefined || replacement === null ? '' : String(replacement);
  });
}

/**
 * Builds a translator bound to one locale.
 *
 * Exported so error handlers that run outside the middleware chain (a failure
 * before i18n ran, for instance) can still produce a localized message.
 *
 * @param locale Resolved locale.
 * @return Translator function.
 */
export function translatorFor(
  locale: Locale,
): (key: string, params?: Record<string, string | number>) => string {
  return (key, params) => translate(locale, key, params);
}

/**
 * Resolves the locale for one request.
 *
 * Priority: ?lang=, then x-app-locale (what the client actually sends), then
 * accept-language. The Express version had one more fallback — the locale
 * stashed on the session — which is dropped on purpose: reading it would mean
 * loading the session before authentication, and writing it would mean a D1
 * write on every single request.
 *
 * @param request Incoming request.
 * @return Resolved locale.
 */
export function resolveLocale(request: Request): Locale {
  const url = new URL(request.url);
  const fromQuery = url.searchParams.get('lang');
  const fromHeader = request.headers.get('x-app-locale') || request.headers.get('accept-language');
  return normalizeLocale(fromQuery || fromHeader);
}

/**
 * Hono middleware that attaches `locale` and `t` to the context.
 *
 * @return Middleware handler.
 */
export function i18n(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const locale = resolveLocale(c.req.raw);
    c.set('locale', locale);
    c.set('t', translatorFor(locale));
    await next();
  };
}

/** Ready-made instance, so callers can `app.use('*', i18nMiddleware)`. */
export const i18nMiddleware: MiddlewareHandler<AppEnv> = i18n();
