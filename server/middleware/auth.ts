/**
 * Authentication middleware for protecting API routes.
 *
 * Checks for valid session and attaches userId to request.
 */
const { readNamespace } = require('../lib/db.ts') as import('../lib/db.ts').Module;

/**
 * Express middleware that requires authenticated session.
 *
 * Allows requests to /auth/* routes without authentication.
 * For all other routes, validates session and extracts user ID.
 *
 * Accounts flagged with mustChangePassword are blocked with 403 until the
 * password is actually changed, so non-browser clients cannot skip it.
 *
 * @param {import('express').Request} req - Express request object
 * @param {import('express').Response} res - Express response object
 * @param {import('express').NextFunction} next - Next middleware function
 * @returns {void}
 */
function requireAuth(
  req: import('express').Request,
  res: import('express').Response,
  next: import('express').NextFunction,
) {
  if (req.path.startsWith('/auth/')) return next();
  if (!req.session || !req.session.user) {
    const t = req.t || ((key) => key);
    return res.status(401).json({ error: t('errors.unauthorized') });
  }

  const userId = req.session.user.id;
  const users = readNamespace('users', {});
  if (!users[userId]) {
    req.session.destroy(() => {});
    const t = req.t || ((key) => key);
    return res.status(401).json({ error: t('errors.unauthorized') });
  }

  req.userId = userId;

  if (users[userId].mustChangePassword) {
    const t = req.t || ((key) => key);
    return res.status(403).json({
      error: t('auth.passwordChangeRequired'),
      mustChangePassword: true,
    });
  }

  next();
}

const publicApi = { requireAuth };
module.exports = publicApi;
export type Module = typeof publicApi;
