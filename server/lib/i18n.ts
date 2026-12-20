/**
 * Lightweight i18n helper for API responses.
 */

const ko = require('../i18n/ko.json');
const en = require('../i18n/en.json');

const DEFAULT_LOCALE = 'ko';
const SUPPORTED_LOCALES = new Set(['ko', 'en']);
const DICT = { ko, en };

/**
 * Normalizes locale to a supported one.
 *
 * @param {string|undefined|null} locale
 * @return {'ko'|'en'}
 */
function normalizeLocale(locale: string | null | undefined): 'ko' | 'en' {
  if (!locale) return DEFAULT_LOCALE;
  const lower = String(locale).toLowerCase();
  if (lower === 'ko' || lower === 'en') return lower;
  const base = lower.split('-')[0];
  if (base === 'ko' || base === 'en') return base;
  return DEFAULT_LOCALE;
}

/**
 * Resolves locale from request.
 *
 * Priority: query.lang -> x-app-locale -> accept-language -> session.locale
 *
 * @param {import('express').Request} req
 * @return {'ko'|'en'}
 */
function resolveLocale(req: import('express').Request) {
  const fromQuery = typeof req.query?.lang === 'string' ? req.query.lang : null;
  const fromHeader = req.headers['x-app-locale'] || req.headers['accept-language'];
  const fromSession = req.session?.locale;
  const headerLocale = Array.isArray(fromHeader) ? fromHeader[0] : fromHeader;
  return normalizeLocale(fromQuery || headerLocale || fromSession);
}

/**
 * Returns translated message for a key.
 *
 * @param {'ko'|'en'} locale
 * @param {string} key
 * @param {Record<string,string|number>} [params]
 * @return {string}
 */
function t(locale: 'ko' | 'en', key: string, params: Record<string, any> = {}) {
  const dict = DICT[locale] || DICT[DEFAULT_LOCALE];
  const fallbackDict = DICT[DEFAULT_LOCALE];

  const pick = (obj) =>
    key.split('.').reduce((acc, k) => (acc && acc[k] !== undefined ? acc[k] : null), obj);
  let value = pick(dict);
  if (value === null || value === undefined) value = pick(fallbackDict);
  if (typeof value !== 'string') return key;

  return value.replace(/\{(\w+)\}/g, (_, token) => {
    const v = params[token];
    return v === undefined || v === null ? '' : String(v);
  });
}

/**
 * Express middleware that injects locale translator.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} _res
 * @param {import('express').NextFunction} next
 * @return {void}
 */
function i18nMiddleware(
  req: import('express').Request,
  _res: import('express').Response,
  next: import('express').NextFunction,
) {
  const locale = resolveLocale(req);
  req.locale = locale;
  if (req.session) req.session.locale = locale;
  req.t = (key, params) => t(locale, key, params);
  next();
}

const publicApi = {
  normalizeLocale,
  resolveLocale,
  t,
  i18nMiddleware,
};
module.exports = publicApi;
export type Module = typeof publicApi;
