'use strict';
// web/server/routes/auth.js - login, logout, me, change-password,
// forgot-password. These are the entry points: login and
// forgot-password need the agent token only (no session yet);
// change-password needs a session + a fresh signed identity, and
// is the only route allowed while must_change_password=1.
const express = require('express');
const { callAgent, AgentError } = require('../lib/agentClient');
const { signSession, setSessionCookie, clearSessionCookie, parseCookies, verifySession } = require('../lib/session');
const { loadRevocations, revokeSessionToken, revokeUserSessions } = require('../lib/revocations');
const { recordSession, touchSession, reissueSession, removeSession, removeUserSessions, revokeOtherUserSessions, tokenPayload } = require('../lib/sessions');
const { requireLogin, requirePermission } = require('../lib/auth');
const { isNonEmptyString } = require('../lib/validate');

function authRouter(config, agentToken, sessionSecret) {
  const router = express.Router();

  // POST /api/auth/login {username, password} -> user info +
  // session cookie. The agent verifies the password; Express
  // never sees a hash. Wrong credentials -> 401 (from the agent,
  // passed through). Too many failures -> 429 (agent rate limit).
  // Two-factor authentication (0.2.13): when the agent answers
  // { twofa_required: true, pending_token } or
  // { twofa_setup_required: true, pending_token }, NO cookie is
  // set — the login is not complete. The frontend completes it
  // with POST /api/auth/login/2fa (code) or with the forced
  // setup (POST /api/auth/2fa/setup/start-pending +
  // confirm-pending). The pending token is passed through
  // untouched; it is useless without the second factor.
  router.post('/login', async (req, res) => {
    const { username, password } = req.body || {};
    if (!isNonEmptyString(username) || !isNonEmptyString(password)) {
      return res.status(400).json({ error: 'invalid_request', message: 'username and password are required.' });
    }
    try {
      const user = await callAgent(config, agentToken, null, 'POST', '/api/v1/auth/login', { username, password });
      if (user.twofa_required || user.twofa_setup_required) {
        return res.json({ twofa_required: Boolean(user.twofa_required), twofa_setup_required: Boolean(user.twofa_setup_required), pending_token: user.pending_token, username: user.username });
      }
      const token = signSession(sessionSecret, user);
      setSessionCookie(res, token);
      // A login is a session (0.2.10): record who logged in from
      // where, so /users and /account can show it. Recording never
      // blocks the login — the cookie is already set.
      recordSession(config, {
        username: user.username, userId: user.user_id, token,
        ip: req.ip, userAgent: req.headers['user-agent'],
      });
      return res.json({ user_id: user.user_id, username: user.username, role: user.role, email: user.email || null, must_change_password: user.must_change_password, first_login_skipped: Boolean(user.first_login_skipped), twofa_enabled: Boolean(user.twofa_enabled), twofa_required: Boolean(user.twofa_required) });
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  // POST /api/auth/login/2fa {pending_token, code}: the second
  // login step (0.2.13). The agent verifies the TOTP code (or a
  // backup code, consumed on use) against the pending login and
  // returns the full user record — then this route signs the
  // session cookie and records the session, exactly like a
  // password-only login. A wrong code -> 401, too many failed
  // codes -> 429 (both from the agent, passed through).
  router.post('/login/2fa', async (req, res) => {
    const { pending_token, code } = req.body || {};
    if (!isNonEmptyString(pending_token) || !isNonEmptyString(code)) {
      return res.status(400).json({ error: 'invalid_request', message: 'pending_token and code are required.' });
    }
    try {
      const user = await callAgent(config, agentToken, null, 'POST', '/api/v1/auth/login/2fa', { pending_token, code });
      const token = signSession(sessionSecret, user);
      setSessionCookie(res, token);
      recordSession(config, {
        username: user.username, userId: user.user_id, token,
        ip: req.ip, userAgent: req.headers['user-agent'],
      });
      return res.json({ user_id: user.user_id, username: user.username, role: user.role, email: user.email || null, must_change_password: user.must_change_password, first_login_skipped: Boolean(user.first_login_skipped), twofa_enabled: Boolean(user.twofa_enabled), twofa_required: Boolean(user.twofa_required) });
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  // Two-factor setup (0.2.13). The logged-in pair
  // (start/confirm) needs a session + two-factor:update; the
  // pending pair (start-pending/confirm-pending) is the forced
  // setup at login — no session yet, the pending token (from
  // /login, after the password was verified) is the credential.
  // confirm-pending completes the login: it returns the full
  // user record plus the backup codes, and this route signs the
  // session cookie and records the session like a login.
  router.post('/2fa/setup/start', requireLogin(sessionSecret, config), requirePermission('two-factor:update'), async (req, res) => {
    // Step 1 of the stepped setup modal (0.2.14): the current
    // password travels with the start call and is verified by
    // the agent before any secret is generated.
    const { password } = req.body || {};
    if (!isNonEmptyString(password)) {
      return res.status(400).json({ error: 'invalid_request', message: 'password is required.' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'POST', '/api/v1/auth/2fa/setup/start', { password });
      return res.json(data);
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  router.post('/2fa/setup/confirm', requireLogin(sessionSecret, config), requirePermission('two-factor:update'), async (req, res) => {
    const { code } = req.body || {};
    if (!isNonEmptyString(code)) {
      return res.status(400).json({ error: 'invalid_request', message: 'code is required.' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'POST', '/api/v1/auth/2fa/setup/confirm', { code });
      // Enabling 2FA revokes the user's OTHER sessions: they
      // must log in again with the new second factor. The
      // current session (this browser) keeps working.
      const payload = tokenPayload(parseCookies(req).wg_session);
      revokeOtherUserSessions(config, req.user.username, payload && payload.sid);
      return res.json(data);
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  router.post('/2fa/setup/start-pending', async (req, res) => {
    const { pending_token } = req.body || {};
    if (!isNonEmptyString(pending_token)) {
      return res.status(400).json({ error: 'invalid_request', message: 'pending_token is required.' });
    }
    try {
      const data = await callAgent(config, agentToken, null, 'POST', '/api/v1/auth/2fa/setup/start-pending', { pending_token });
      return res.json(data);
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  router.post('/2fa/setup/confirm-pending', async (req, res) => {
    const { pending_token, code } = req.body || {};
    if (!isNonEmptyString(pending_token) || !isNonEmptyString(code)) {
      return res.status(400).json({ error: 'invalid_request', message: 'pending_token and code are required.' });
    }
    try {
      const user = await callAgent(config, agentToken, null, 'POST', '/api/v1/auth/2fa/setup/confirm-pending', { pending_token, code });
      const token = signSession(sessionSecret, user);
      setSessionCookie(res, token);
      recordSession(config, {
        username: user.username, userId: user.user_id, token,
        ip: req.ip, userAgent: req.headers['user-agent'],
      });
      return res.json({ user_id: user.user_id, username: user.username, role: user.role, email: user.email || null, must_change_password: user.must_change_password, first_login_skipped: Boolean(user.first_login_skipped), twofa_enabled: Boolean(user.twofa_enabled), twofa_required: Boolean(user.twofa_required), backup_codes: user.backup_codes || [] });
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  // POST /api/auth/2fa/disable {password, code}: disable 2FA —
  // needs the current password AND a valid code (both factors,
  // because disabling removes a security control). The user's
  // other sessions are revoked afterwards (same as on enable).
  router.post('/2fa/disable', requireLogin(sessionSecret, config), requirePermission('two-factor:update'), async (req, res) => {
    const { password, code } = req.body || {};
    if (!isNonEmptyString(password) || !isNonEmptyString(code)) {
      return res.status(400).json({ error: 'invalid_request', message: 'password and code are required.' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'POST', '/api/v1/auth/2fa/disable', { password, code });
      const payload = tokenPayload(parseCookies(req).wg_session);
      revokeOtherUserSessions(config, req.user.username, payload && payload.sid);
      return res.json(data);
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  // POST /api/auth/2fa/backup-codes {code}: regenerate the
  // backup codes — needs a valid TOTP code (a backup code cannot
  // mint new backup codes). The old codes die; the new ones are
  // returned once.
  router.post('/2fa/backup-codes', requireLogin(sessionSecret, config), requirePermission('two-factor:update'), async (req, res) => {
    const { code } = req.body || {};
    if (!isNonEmptyString(code)) {
      return res.status(400).json({ error: 'invalid_request', message: 'code is required.' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'POST', '/api/v1/auth/2fa/backup-codes', { code });
      return res.json(data);
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  // POST /api/auth/logout: revoke this session server-side (so
  // the cookie stops working even if the client keeps sending
  // it) and discard the cookie. There is no server-side session
  // store; the revocation list is the store (see lib/revocations).
  // The session record is removed too, so the logout is visible
  // in the session list immediately.
  router.post('/logout', (req, res) => {
    const token = parseCookies(req).wg_session;
    const payload = tokenPayload(token);
    if (payload && payload.sid) removeSession(config, payload.sid);
    revokeSessionToken(config, token);
    clearSessionCookie(res);
    return res.json({ logged_out: true });
  });

  // GET /api/auth/me: who is logged in (session only, no agent call).
  router.get('/me', (req, res) => {
    const user = verifySession(sessionSecret, parseCookies(req).wg_session, loadRevocations(config));
    if (!user) return res.status(401).json({ error: 'unauthorized', message: 'Login required.' });
    // Last active, advisory: the app calls /me on load, so a
    // touch here keeps last_seen_at honest without a file write
    // on every API call.
    touchSession(config, parseCookies(req).wg_session);
    return res.json({ user_id: user.uid, username: user.username, role: user.role, email: user.email || null, must_change_password: user.must_change_password, first_login_skipped: Boolean(user.first_login_skipped) });
  });

  // POST /api/auth/change-password {current_password, new_password}.
  // Needs password:update (every role has it, for their OWN
  // account — the agent acts on the identity user only). After a
  // successful change every session of this user is revoked
  // (including this one) and the cookie is cleared: the old
  // identity tokens are revoked by the password change, and the
  // user logs in again with the new password.
  router.post('/change-password', requireLogin(sessionSecret, config), requirePermission('password:update'), async (req, res) => {
    const { current_password, new_password } = req.body || {};
    if (!isNonEmptyString(current_password) || !isNonEmptyString(new_password)) {
      return res.status(400).json({ error: 'invalid_request', message: 'current_password and new_password are required.' });
    }
    if (new_password.length < 8) {
      return res.status(400).json({ error: 'invalid_request', message: 'Password must be at least 8 characters.' });
    }
    try {
      await callAgent(config, agentToken, req.user, 'POST', '/api/v1/auth/change-password', { current_password, new_password });
      // Kill this session by its token hash AND every older session
      // of the user: the user-level timestamp has second precision,
      // so a session issued in the same second as the change would
      // survive on the timestamp alone.
      revokeSessionToken(config, parseCookies(req).wg_session);
      revokeUserSessions(config, req.user.username);
      // The sessions die with the password: drop their records
      // too, so the session list does not show dead sessions.
      removeUserSessions(config, req.user.username);
      clearSessionCookie(res);
      return res.json({ password_changed: true });
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      // A non-agent error here (e.g. the revocations file not
      // being writable) must leave a trace in the journal —
      // otherwise the GUI shows a bare 500 and nobody knows why.
      process.stderr.write(`web error: POST /api/auth/change-password: ${e && e.message ? e.message : 'unknown'}\n`);
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  // POST /api/auth/forgot-password {username, reset_token,
  // new_password}. The reset token comes from the CLI
  // (`wireguard user reset-password <username>`, printed once, 1 hour,
  // single use) and is handed to the user out of band — or from
  // the e-mail flow below, when SMTP is configured.
  router.post('/forgot-password', async (req, res) => {
    const { username, reset_token, new_password } = req.body || {};
    if (!isNonEmptyString(username) || !isNonEmptyString(reset_token) || !isNonEmptyString(new_password)) {
      return res.status(400).json({ error: 'invalid_request', message: 'username, reset_token and new_password are required.' });
    }
    if (new_password.length < 8) {
      return res.status(400).json({ error: 'invalid_request', message: 'Password must be at least 8 characters.' });
    }
    try {
      await callAgent(config, agentToken, null, 'POST', '/api/v1/auth/reset-password', { username, reset_token, new_password });
      // A reset is a password change: every session of this user dies.
      revokeUserSessions(config, username);
      removeUserSessions(config, username);
      return res.json({ password_reset: true });
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  // POST /api/auth/forgot-password-request {email}: forgot
  // password BY E-MAIL. The agent always answers the same
  // generic response ({request_received: true, smtp_configured})
  // whether the address exists or not — no user enumeration.
  // When SMTP is configured and the address belongs to a user, a
  // one-time reset token is created and mailed (same token
  // mechanism as the CLI flow); when SMTP is not configured the
  // GUI shows the CLI-token fallback instead.
  router.post('/forgot-password-request', async (req, res) => {
    const { email } = req.body || {};
    if (!isNonEmptyString(email)) {
      return res.status(400).json({ error: 'invalid_request', message: 'email is required.' });
    }
    try {
      const data = await callAgent(config, agentToken, null, 'POST', '/api/v1/auth/forgot-password-request', { email });
      return res.json(data);
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  // GET /api/auth/smtp-configured: does the GUI send reset
  // e-mails? Public (no login) so the forgot-password page can
  // decide between the e-mail flow and the CLI-token fallback.
  router.get('/smtp-configured', async (req, res) => {
    try {
      const data = await callAgent(config, agentToken, null, 'GET', '/api/v1/auth/smtp-status');
      return res.json(data);
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  return router;
}

module.exports = { authRouter };
