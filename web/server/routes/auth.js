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
const { recordSession, touchSession, reissueSession, removeSession, removeUserSessions, tokenPayload } = require('../lib/sessions');
const { requireLogin, requirePermission } = require('../lib/auth');
const { isNonEmptyString } = require('../lib/validate');

function authRouter(config, agentToken, sessionSecret) {
  const router = express.Router();

  // POST /api/auth/login {username, password} -> user info +
  // session cookie. The agent verifies the password; Express
  // never sees a hash. Wrong credentials -> 401 (from the agent,
  // passed through). Too many failures -> 429 (agent rate limit).
  router.post('/login', async (req, res) => {
    const { username, password } = req.body || {};
    if (!isNonEmptyString(username) || !isNonEmptyString(password)) {
      return res.status(400).json({ error: 'invalid_request', message: 'username and password are required.' });
    }
    try {
      const user = await callAgent(config, agentToken, null, 'POST', '/api/v1/auth/login', { username, password });
      const token = signSession(sessionSecret, user);
      setSessionCookie(res, token);
      // A login is a session (0.2.10): record who logged in from
      // where, so /users and /account can show it. Recording never
      // blocks the login — the cookie is already set.
      recordSession(config, {
        username: user.username, userId: user.user_id, token,
        ip: req.ip, userAgent: req.headers['user-agent'],
      });
      return res.json({ user_id: user.user_id, username: user.username, role: user.role, email: user.email || null, must_change_password: user.must_change_password, first_login_skipped: Boolean(user.first_login_skipped) });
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

  // POST /api/auth/skip-first-login: the CONFIRMED skip of the
  // first-login change page (Alex, 2026-12-09). Only reachable
  // while a first-login change is pending (the agent enforces
  // that); the agent audit-logs who skipped, when. After the
  // skip the prompt never comes back — the session cookie is
  // re-issued with the cleared gate values, because the old
  // cookie still carries must_change_password=true and would
  // keep blocking every route.
  router.post('/skip-first-login', requireLogin(sessionSecret, config), requirePermission('password:update'), async (req, res) => {
    try {
      const data = await callAgent(config, agentToken, req.user, 'POST', '/api/v1/auth/skip-first-login', {});
      const oldToken = parseCookies(req).wg_session;
      // The cookie is re-issued with the cleared gate values —
      // with the SAME session id, so the session record follows
      // this browser instead of starting a second session.
      const newToken = signSession(sessionSecret, {
        ...req.user, user_id: req.user.uid, must_change_password: false, first_login_skipped: true,
      }, undefined, req.user.sid);
      setSessionCookie(res, newToken);
      reissueSession(config, oldToken, newToken, req);
      return res.json(data);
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
