'use strict';
// web/server/lib/auth.js - login + permission middleware.
//
// Dual-Check, part 1 (Express): every /api route except the auth
// entry points requires a valid session cookie, and every action
// route requires the permission for that action. This is the UX
// check and an early 403 — it is NEVER the enforcement: the agent
// re-checks the same permission authoritatively (see agentClient.js
// and docs/AGENT.md). Hiding a button in the UI is not security;
// this middleware is the server-side check the UI hiding mirrors.
//
// Sessions are verified against the revocation list on every
// request (see lib/revocations.js): a logged-out token, or a token
// issued before the user's last password change/reset, is rejected.
const { verifySession, parseCookies } = require('./session');
const { loadRevocations } = require('./revocations');
// The role matrix is the agent's own: one source of truth, no
// second copy in Express to drift.
const { hasPermission, rolePermissions } = require('../../../agent/lib/permissions');

// requireLogin: valid session cookie -> req.user. Otherwise 401.
function requireLogin(sessionSecret, config) {
  return (req, res, next) => {
    const cookies = parseCookies(req);
    const user = verifySession(sessionSecret, cookies.wg_session, config ? loadRevocations(config) : null);
    if (!user) {
      return res.status(401).json({ error: 'unauthorized', message: 'Login required.' });
    }
    req.user = user;
    return next();
  };
}

// requirePermission(permission): the session role must have the
// permission (read from the shared role matrix). Otherwise 403.
// The agent re-checks the same permission from users.db.
function requirePermission(permission) {
  return (req, res, next) => {
    const permissions = rolePermissions(req.user.role);
    if (!hasPermission(permissions, permission)) {
      return res.status(403).json({ error: 'forbidden', message: `Missing permission: ${permission}` });
    }
    return next();
  };
}

// requirePasswordChanged: first-login gate. A first-login change
// is pending while the initial password has not been changed OR
// the e-mail is still the placeholder superadmin@local — unless
// the user already confirmed the skip (first_login_skipped=1:
// the prompt comes exactly once, Alex 2026-12-09). While pending
// every API route except the change-password, e-mail and
// skip-first-login routes answers 403 password_change_required
// — same as the agent does. Those three routes do NOT use this
// middleware (change-password and skip live in routes/auth.js,
// the e-mail route in routes/account.js), so they stay reachable.
const { INITIAL_SUPERADMIN_EMAIL } = require('../../../agent/lib/users');

function requirePasswordChanged(req, res, next) {
  if (req.user && !req.user.first_login_skipped
    && (req.user.must_change_password || req.user.email === INITIAL_SUPERADMIN_EMAIL)) {
    return res.status(403).json({ error: 'password_change_required', message: 'Change your password first.' });
  }
  return next();
}

module.exports = { requireLogin, requirePermission, requirePasswordChanged };
