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
const { requireLogin, requirePermission, requirePasswordChanged } = require('../lib/auth');
const { signSession, setSessionCookie } = require('../lib/session');
const { validEmail, validName } = require('../lib/validate');

function accountRouter(config, agentToken, sessionSecret) {
  const router = express.Router();
  router.use(requireLogin(sessionSecret, config));
  // NOTE: requirePasswordChanged is applied per route below, not
  // router-wide: the first-login page must be able to change the
  // e-mail (PATCH /email) while must_change_password=1 — the
  // initial address superadmin@local is a placeholder that has to
  // go together with the password. Every other route stays gated.

  const forwardError = (res, e) => {
    if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
    return res.status(500).json({ error: 'internal', message: 'Internal error.' });
  };

  router.get('/', requirePermission('account:read'), requirePasswordChanged, async (req, res) => {
    try {
      return res.json(await callAgent(config, agentToken, req.user, 'GET', '/api/v1/account'));
    } catch (e) {
      return forwardError(res, e);
    }
  });

  router.patch('/profile', requirePermission('profile:update'), requirePasswordChanged, async (req, res) => {
    const { display_name } = req.body || {};
    if (display_name !== undefined && display_name !== null && (typeof display_name !== 'string' || display_name.length > 64)) {
      return res.status(400).json({ error: 'invalid_request', message: 'Invalid display name (1-64 characters).' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'PATCH', '/api/v1/account/profile', { display_name: display_name === undefined ? null : display_name });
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
      // old cookie still carries the previous e-mail (and the
      // first-login gate state), so without this the gate would
      // keep blocking every route after the change — the browser
      // adopts the new cookie exactly like after a login.
      setSessionCookie(res, signSession(sessionSecret, {
        ...req.user,
        user_id: req.user.uid,
        email: data.email,
        must_change_password: data.must_change_password,
        first_login_skipped: data.first_login_skipped,
      }));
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
  router.patch('/username', requirePermission('profile:update'), requirePasswordChanged, async (req, res) => {
    const { username } = req.body || {};
    if (!validName(username)) {
      return res.status(400).json({ error: 'invalid_name', message: 'Invalid username (letters, digits, hyphen, underscore, 1-32 chars).' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'PATCH', '/api/v1/account/username', { username });
      setSessionCookie(res, signSession(sessionSecret, {
        ...req.user,
        user_id: req.user.uid,
        username: data.username,
      }));
      return res.json(data);
    } catch (e) {
      return forwardError(res, e);
    }
  });

  return router;
}

module.exports = { accountRouter };
