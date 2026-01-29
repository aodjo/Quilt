/**
 * 인증 미들웨어
 * - Google OAuth 로그인 필수
 * - /api/auth/* 경로는 인증 없이 접근 가능
 */
function requireAuth(req, res, next) {
  // Auth routes are public
  if (req.path.startsWith('/auth/')) return next();

  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

module.exports = { requireAuth };
