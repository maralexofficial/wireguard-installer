'use strict';
// web/server/routes/account.js - the logged-in user's OWN account.
// Every route here acts ONLY on the session user (req.user): there
// is no username parameter to address someone else with, so
// ownership is structural — a `user` role can read and change
// their own profile, e-mail, username and password, and nothing else.
//
// Permissions (the agent enforces the same ones):
//   GET /api/account           account:read
//   PATCH /api/account/profile profile:update (display name)
//   PATCH /api/account/email   email:update
//   PATCH /api/account/username profile:update (username)
// Password changes live in routes/auth.js (password:update).
const express = require('express');
const { callAgent, AgentError } = require('../lib/agentClient');
const { requireLogin, requirePermission, freshIdentity } = require('../lib/auth');
const { signSession, setSessionCookie, parseCookies } = require('../lib/session');
const { revokeSessionHash } = require('../lib/revocations');
const { listSessions, getSession, removeSession, touchSession, reissueSession, tokenPayload } = require('../lib/sessions');
const { hasPermission } = require('../../../agent/lib/permissions');
const { validEmail, validName } = require('../lib/validate');

function accountRouter(config, agentToken, sessionSecret) {
  const router = express.Router();
  router.use(requireLogin(sessionSecret, config));

  const forwardError = (res, e) => {
    if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
    return res.status(500).json({ error: 'internal', message: 'Internal error.' });
  };

  router.get('/', requirePermission('account:read'), async (req, res) => {
    try {
      return res.json(await callAgent(config, agentToken, req.user, 'GET', '/api/v1/account'));
    } catch (e) {
      return forwardError(res, e);
    }
  });

  router.patch('/profile', requirePermission('profile:update'), async (req, res) => {
    const { display_name, language, theme } = req.body || {};
    if (display_name !== undefined && display_name !== null && (typeof display_name !== 'string' || display_name.length > 64)) {
      return res.status(400).json({ error: 'invalid_request', message: 'Invalid display name (1-64 characters).' });
    }
    // Per-user preferences (0.2.16): language ('' = app default,
    // else de/en/ru) and theme ('' = app default, else
    // light/dark/auto). Validated here first (UX/early 400) and
    // again by the agent (authoritative, Dual-Check).
    if (language !== undefined && !['', 'de', 'en', 'ru'].includes(language)) {
      return res.status(400).json({ error: 'invalid_request', message: 'Invalid language (expected empty, de, en or ru).' });
    }
    if (theme !== undefined && !['', 'light', 'dark', 'auto'].includes(theme)) {
      return res.status(400).json({ error: 'invalid_request', message: 'Invalid theme (expected empty, light, dark or auto).' });
    }
    try {
      // Only the fields the caller sent are forwarded — a
      // prefs-only save must NOT clear the display name (the
      // agent leaves every field alone that is not given).
      const body = {};
      if (display_name !== undefined) body.display_name = display_name;
      if (language !== undefined) body.language = language;
      if (theme !== undefined) body.theme = theme;
      const data = await callAgent(config, agentToken, req.user, 'PATCH', '/api/v1/account/profile', body);
      return res.json(data);
    } catch (e) {
      return forwardError(res, e);
    }
  });

  router.patch('/email', requirePermission('email:update'), async (req, res) => {
    const { email } = req.body || {};
    if (email === undefined || email === null || !validEmail(email)) {
      return res.status(400).json({ error: 'invalid_request', message: 'Invalid e-mail address.' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'PATCH', '/api/v1/account/email', { email });
      // Re-issue the session with the agent-returned values: the
      // old cookie still carries the previous e-mail, so without
      // this the session would keep reporting the old address —
      // the browser adopts the new cookie exactly like after a
      // login. The session id is kept, so the session record
      // follows this browser instead of starting a second session.
      const oldToken = parseCookies(req).wg_session;
      const newToken = signSession(sessionSecret, {
        ...req.user,
        user_id: req.user.uid,
        email: data.email,
        must_change_password: data.must_change_password,
        first_login_skipped: data.first_login_skipped,
      }, undefined, req.user.sid);
      setSessionCookie(res, newToken);
      reissueSession(config, oldToken, newToken, req);
      return res.json(data);
    } catch (e) {
      return forwardError(res, e);
    }
  });

  // PATCH /api/account/username: rename your OWN account (0.2.5).
  // The username is part of your own profile (profile:update),
  // like the display name. The session cookie is re-issued with
  // the new name — the old cookie still carries the old username
  // and the agent binds its identity tokens to the username, so
  // without this the next agent call would be rejected. Other
  // sessions of the same user are NOT re-issued: their next agent
  // call fails closed and they have to log in again.
  router.patch('/username', requirePermission('profile:update'), async (req, res) => {
    const { username } = req.body || {};
    if (!validName(username)) {
      return res.status(400).json({ error: 'invalid_name', message: 'Invalid username (letters, digits, hyphen, underscore, 1-32 chars).' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'PATCH', '/api/v1/account/username', { username });
      const oldToken = parseCookies(req).wg_session;
      const newToken = signSession(sessionSecret, {
        ...req.user,
        user_id: req.user.uid,
        username: data.username,
      }, undefined, req.user.sid);
      setSessionCookie(res, newToken);
      reissueSession(config, oldToken, newToken, req);
      return res.json(data);
    } catch (e) {
      return forwardError(res, e);
    }
  });

  // GET /api/account/sessions: the caller's OWN GUI sessions
  // (0.2.10) — which browsers are logged in as this user, from
  // where, since when. Ownership is structural (there is no
  // username parameter), and the agent re-checks the fresh
  // sessions:read permission (Dual-Check part 2, see
  // lib/auth.js freshIdentity) — a stale session role must not
  // widen access.
  router.get('/sessions', requirePermission('sessions:read'), async (req, res) => {
    try {
      const fresh = await freshIdentity(config, agentToken, req.user);
      if (!hasPermission(fresh.permissions, 'sessions:read')) {
        return res.status(403).json({ error: 'forbidden', message: 'Missing permission: sessions:read' });
      }
      const token = parseCookies(req).wg_session;
      touchSession(config, token);
      const payload = tokenPayload(token);
      return res.json({ sessions: listSessions(config, req.user.username, payload && payload.sid) });
    } catch (e) {
      return forwardError(res, e);
    }
  });

  // DELETE /api/account/sessions/:id: log ONE of the caller's own
  // sessions out (0.2.10). The record is removed AND its token
  // hash is revoked, so the cookie stops working immediately.
  // The response says whether it was the caller's CURRENT
  // session — then the frontend logs out locally (the cookie is
  // already dead) and shows the logout toast on /login. A
  // missing id, or someone else's id, answers the same 404: no
  // session enumeration.
  router.delete('/sessions/:id', requirePermission('sessions:revoke'), async (req, res) => {
    const id = req.params.id;
    if (!/^[a-f0-9]{32}$/.test(id)) {
      return res.status(400).json({ error: 'invalid_request', message: 'Invalid session id.' });
    }
    try {
      const fresh = await freshIdentity(config, agentToken, req.user);
      if (!hasPermission(fresh.permissions, 'sessions:revoke')) {
        return res.status(403).json({ error: 'forbidden', message: 'Missing permission: sessions:revoke' });
      }
      const record = getSession(config, id);
      if (!record || record.username !== req.user.username) {
        return res.status(404).json({ error: 'not_found', message: 'Session not found.' });
      }
      removeSession(config, id);
      revokeSessionHash(config, record.token_hash, record.expires_at);
      const payload = tokenPayload(parseCookies(req).wg_session);
      return res.json({ revoked: id, current: payload ? payload.sid === id : false });
    } catch (e) {
      return forwardError(res, e);
    }
  });

  return router;
}

module.exports = { accountRouter };
