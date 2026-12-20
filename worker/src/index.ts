/**
 * Quilt Worker entry point.
 *
 * The Hono equivalent of server/index.js: security headers, request locale,
 * the auth router, the authentication gate, then the API and AI routers, a JSON
 * 404 for unmatched /api paths and a single error handler.
 *
 * What is deliberately absent:
 *  - CORS. The SPA is served from the same origin by the ASSETS binding
 *    (see wrangler.jsonc), so there is no cross-origin request to allow, no
 *    preflight to answer and no third-party origin to trust. The Express app
 *    needed it only because Vite's dev server lived on another port.
 *  - A static file handler. The assets binding serves client/dist directly and
 *    `run_worker_first: ["/api/*"]` keeps it from ever shadowing the API.
 *  - Process-level shutdown handling. There is no process and no WAL to
 *    checkpoint; D1 is the durable boundary.
 */
import { CONTENT_SECURITY_POLICY } from './lib/content-security-policy';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Context } from 'hono';
import type { AppEnv, Locale } from './types';
import { i18nMiddleware, resolveLocale, translatorFor } from './middleware/i18n';
import { requireAuth, resolveAdminEmail } from './middleware/auth';
import { joinRoom, refreshRoom } from './lib/live-routing';
import { authRouter } from './routes/auth';
import { registerPublications } from './routes/publications';
import { apiRouter } from './routes/api';
import { aiRouter } from './routes/ai';
import { serveAuthorizedUpload } from './lib/upload-access';
import { linkPagesRouter } from './routes/link-pages';
import { publicDatabaseFormRouter } from './routes/databases';
import { searchPlaces } from './lib/place-search';
import { runScheduledMaintenance } from './lib/scheduled-maintenance';

/**
 * Placeholder secret that used to ship as the Express fallback.
 *
 * Treated exactly like a missing secret: it is published in this repository, so
 * a cookie signed with it is forgeable by anyone who has read it.
 */
const DEFAULT_SESSION_SECRET = 'notes-app-secret-change-me';

/** Headers applied to every response this Worker produces. */
const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const app = new Hono<AppEnv>();

/**
 * Copies the security headers onto a response.
 *
 * Applied after the handler rather than before, so it also covers responses
 * that handlers build themselves instead of through c.json().
 *
 * @param response Response to decorate.
 * @return The same response.
 */
function withSecurityHeaders(response: Response): Response {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    response.headers.set(name, value);
  }
  return response;
}

/**
 * Applies the security headers to whatever response the chain produced.
 *
 * A handler that returns an upstream fetch() Response verbatim — the obvious
 * way to proxy an AI stream — hands us immutable headers. Rebuilding the
 * response in that case is the difference between the policy applying and the
 * policy being silently dropped on exactly the responses that stream
 * third-party content.
 *
 * @param c Request context.
 * @return Nothing.
 */
function applySecurityHeaders(c: Context<AppEnv>): void {
  try {
    withSecurityHeaders(c.res);
  } catch {
    c.res = new Response(c.res.body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers: new Headers(c.res.headers),
    });
    withSecurityHeaders(c.res);
  }
}

/**
 * Returns a translator for a context whose i18n middleware may not have run.
 *
 * The error handler can fire before any middleware, so it cannot assume `t`
 * is on the context.
 *
 * @param c Request context.
 * @return Translator function.
 */
function translatorOf(
  c: Context<AppEnv>,
): (key: string, params?: Record<string, string | number>) => string {
  const existing = c.get('t') as AppEnv['Variables']['t'] | undefined;
  if (existing) return existing;
  const locale: Locale = resolveLocale(c.req.raw);
  return translatorFor(locale);
}

/**
 * Builds the JSON error body Express produced, as a Response.
 *
 * Built by hand rather than with c.json() so a computed status is not fighting
 * Hono's literal status-code types, and so the security headers are attached
 * even on paths that bypass the middleware chain.
 *
 * @param status HTTP status.
 * @param message Message already resolved for the caller's locale.
 * @return JSON response with the security headers applied.
 */
function jsonError(status: number, message: string): Response {
  return withSecurityHeaders(
    new Response(JSON.stringify({ error: message }), {
      status,
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    }),
  );
}

app.use('*', async (c, next) => {
  await next();
  if (c.res.status !== 101) applySecurityHeaders(c);
});

app.use('*', i18nMiddleware);

// Fail closed. Without a real signing secret every session cookie in the
// deployment is forgeable, so the Worker refuses to serve anything at all
// rather than serving something that only looks authenticated. A Worker cannot
// abort at boot the way the Express process did, so the check runs per request.
app.use('*', async (c, next) => {
  const secret = (c.env.SESSION_SECRET ?? '').trim();
  if (!secret || secret === DEFAULT_SESSION_SECRET) {
    console.error(
      '[FATAL] SESSION_SECRET is missing, empty, or still the shipped default. ' +
        'Set it with: npx wrangler secret put SESSION_SECRET',
    );
    return jsonError(500, translatorOf(c)('errors.internal'));
  }
  return next();
});

// ── API routes ──
//
// Ordering mirrors server/index.js and matters: /api/auth is mounted BEFORE the
// authentication gate, because the Google sign-in round trip and the branding
// shown on the signed-out screen both have to be reachable without a session.
// Everything mounted after the gate is unreachable without one.
app.get('/api/auth/host-capabilities', (c) =>
  c.json({ selfHosted: false, collaboration: !!c.env.DOCUMENT_ROOMS, publishing: true }),
);
app.use('*', resolveAdminEmail);
app.get('/api/collaboration/:id', joinRoom);
app.use('/api/*', async (c, next) => {
  await next();
  if (!c.env.DOCUMENT_ROOMS || !c.res.ok || c.req.method === 'GET') return;
  const match = /^\/api\/(?:pages|history)\/([^/]+)(?:\/(?:sharing|content|database-block|database|version)(?:\/.*)?)?$/.exec(c.req.path);
  if (match?.[1]) await refreshRoom(c.env, decodeURIComponent(match[1]));
});
app.route('/api/auth', authRouter);
app.route('/api/link-pages', linkPagesRouter);
app.route('/api/form-responses', publicDatabaseFormRouter);
registerPublications(app);

app.use('/api/*', async (c, next) => {
  // Unmatched /api/auth/* paths fall through to here; they must reach the 404
  // below rather than be answered with 401, which is what the Express
  // requireAuth did with its `req.path.startsWith('/auth/')` escape hatch.
  if (c.req.path === '/api/auth' || c.req.path.startsWith('/api/auth/')) return next();
  return requireAuth(c, next);
});

app.route('/api/ai', aiRouter);
app.get('/api/places', searchPlaces);
app.route('/api', apiRouter);

// An unmatched /api path must not fall through to the SPA, which would answer
// 200 + index.html and surface in the client as a JSON parse error.
app.all('/api/*', (c) => jsonError(404, translatorOf(c)('errors.notFound')));

// Uploaded images, streamed from R2. Deliberately OUTSIDE the /api gate: the
// login screen renders the branding logo from here before anyone has signed
// in. What makes that safe is not an auth check but the nosniff and attachment
// headers serveUpload sets, plus the server-chosen file extension.
// wrangler.jsonc must list /uploads/* in run_worker_first, or the static asset
// handler answers first and this never runs.
app.get('/uploads/:key', (c) => serveAuthorizedUpload(c, c.req.param('key')));

app.notFound((c) => jsonError(404, translatorOf(c)('errors.notFound')));

/**
 * Works out the status an error is asking for.
 *
 * Mirrors the Express handler's `err.status || err.statusCode || 500`, so a
 * route that tags an error with a status keeps getting that status, and adds
 * Hono's HTTPException on top. Anything outside 4xx/5xx is treated as 500
 * rather than trusted into the response.
 *
 * @param err Thrown value.
 * @return HTTP status to answer with.
 */
function resolveErrorStatus(err: unknown): number {
  if (err instanceof HTTPException) return err.status;
  const tagged = err as { status?: unknown; statusCode?: unknown } | null;
  const raw =
    typeof tagged?.status === 'number'
      ? tagged.status
      : typeof tagged?.statusCode === 'number'
        ? tagged.statusCode
        : 500;
  return Number.isInteger(raw) && raw >= 400 && raw <= 599 ? raw : 500;
}

app.onError((err, c) => {
  const t = translatorOf(c);
  const status = resolveErrorStatus(err);

  if (status >= 500) {
    console.error('[ERROR]', err instanceof Error ? (err.stack ?? err.message) : err);
  } else {
    console.error('[ERROR]', err instanceof Error ? err.message : err);
  }

  // 4xx messages are written for users; 5xx details stay in the server log.
  const message = status >= 500 ? t('errors.internal') : err.message || t('errors.internal');
  return jsonError(status, message);
});

export default Object.assign(app, {
  async scheduled(controller: ScheduledController, env: AppEnv['Bindings']): Promise<void> {
    await runScheduledMaintenance(env, Math.max(controller.scheduledTime, Date.now()));
  },
});
