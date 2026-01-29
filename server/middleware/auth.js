function requireAuth(req, res, next) {
  if (req.path.startsWith('/auth/')) return next();
  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  req.userId = req.session.user.id;
  next();
}

module.exports = { requireAuth };
