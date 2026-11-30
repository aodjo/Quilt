/**
 * Dependency-free in-memory fixed-window rate limiter.
 *
 * Buckets are kept in a plain Map and expired buckets are pruned on every
 * request, so the map cannot grow without bound.
 */

const DEFAULT_WINDOW_MS = 60 * 1000;
const DEFAULT_MAX = 60;
const DEFAULT_MESSAGE = 'Too many requests.';

/**
 * Resolves the bucket key for a request.
 *
 * @param {import('express').Request} req
 * @param {((req: import('express').Request) => string)} [keyFn]
 * @return {string}
 */
function resolveKey(
  req: import('express').Request,
  keyFn?: (req: import('express').Request) => string,
) {
  if (typeof keyFn === 'function') {
    const key = keyFn(req);
    if (key) return String(key);
  }
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

/**
 * Resolves the 429 body message for a request.
 *
 * Accepts a plain string or a per-request resolver so callers can return
 * a localized message via req.t.
 *
 * @param {import('express').Request} req
 * @param {string|((req: import('express').Request) => string)} [message]
 * @return {string}
 */
function resolveMessage(
  req: import('express').Request,
  message?: string | ((req: import('express').Request) => string),
) {
  const value = typeof message === 'function' ? message(req) : message;
  return value ? String(value) : DEFAULT_MESSAGE;
}

/**
 * Creates a fixed-window rate limiting middleware.
 *
 * @param {Object} [options]
 * @param {number} [options.windowMs] - Window length in milliseconds
 * @param {number} [options.max] - Allowed requests per window per key
 * @param {(req: import('express').Request) => string} [options.keyFn] - Key resolver, defaults to req.ip
 * @param {string|((req: import('express').Request) => string)} [options.message] - 429 error message
 * @return {(req: import('express').Request, res: import('express').Response, next: import('express').NextFunction) => void}
 */
function rateLimit(options: Record<string, any> = {}) {
  const windowMs = Number(options.windowMs) > 0 ? Number(options.windowMs) : DEFAULT_WINDOW_MS;
  const max = Number(options.max) > 0 ? Number(options.max) : DEFAULT_MAX;
  const keyFn = options.keyFn;
  const message = options.message;
  const buckets = new Map();

  /**
   * Drops every bucket whose window has already elapsed.
   *
   * @param {number} now
   * @return {void}
   */
  function prune(now: number) {
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key);
    }
  }

  return function rateLimitMiddleware(req, res, next) {
    const now = Date.now();
    prune(now);

    const key = resolveKey(req, keyFn);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count++;

    if (bucket.count > max) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({ error: resolveMessage(req, message) });
    }

    return next();
  };
}

const publicApi = { rateLimit };
module.exports = publicApi;
export type Module = typeof publicApi;
