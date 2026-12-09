'use strict';
// web/server/routes/users.js - GUI user management.
// Every route checks login + its OWN permission in Express first
// (UX, early 403); the agent re-checks the same permission
// authoritatively. Users are separate from peers: creating a user
// never creates a WireGuard client. No self-registration exists
// anywhere — this is the only web path that creates users.
//
// Permissions (the agent enforces the same ones):
//   GET /          users:read    (manager, superadmin)
//   POST /         users:create  (manager, superadmin)
//   PATCH /:name   users:update  (manager, superadmin; role, e-mail
//                                and display name)
//   DELETE /:name  users:delete  (manager, superadmin)
//   POST /:name/reset-token  users:reset-password
const express = require('express');
const { callAgent, AgentError } = require('../lib/agentClient');
const { requireLogin, requirePermission, requirePasswordChanged } = require('../lib/auth');
const { signSession, setSessionCookie } = require('../lib/session');
const { validName, validEmail, isNonEmptyString } = require('../lib/validate');

function usersRouter(config, agentToken, sessionSecret) {
  const router = express.Router();
  router.use(requireLogin(sessionSecret, config));
  router.use(requirePasswordChanged);

  const forwardError = (res, e) => {
    if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
    return res.status(500).json({ error: 'internal', message: 'Internal error.' });
  };

  router.get('/', requirePermission('users:read'), async (req, res) => {
    try {
      return res.json(await callAgent(config, agentToken, req.user, 'GET', '/api/v1/users'));
    } catch (e) {
      return forwardError(res, e);
    }
  });

  router.post('/', requirePermission('users:create'), async (req, res) => {
    const { username, role, password, email, display_name } = req.body || {};
    if (!validName(username)) {
      return res.status(400).json({ error: 'invalid_name', message: 'Invalid username (letters, digits, hyphen, underscore, 1-32 chars).' });
    }
    // The role is NOT validated here on purpose: roles are data
    // (standard roles + custom roles in the roles table), and the
    // agent is the authority that checks the name against the
    // database. The GUI dropdown offers only the four standard
    // roles; custom roles are assigned via the CLI.
    if (typeof role !== 'string' || role.length === 0) {
      return res.status(400).json({ error: 'invalid_request', message: 'role is required.' });
    }
    if (password !== undefined && password !== null && (!isNonEmptyString(password) || password.length < 8)) {
      return res.status(400).json({ error: 'invalid_request', message: 'Password must be at least 8 characters.' });
    }
    // E-mail is REQUIRED for every user (password resets are sent
    // by e-mail) — the agent enforces the same rule.
    if (!validEmail(email)) {
      return res.status(400).json({ error: 'invalid_request', message: 'A valid e-mail address is required.' });
    }
    if (display_name !== undefined && display_name !== null && (typeof display_name !== 'string' || display_name.length > 64)) {
      return res.status(400).json({ error: 'invalid_request', message: 'Invalid display name (1-64 characters).' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'POST', '/api/v1/users', {
        username, role, password: password || undefined,
        email, display_name: display_name || undefined,
      });
      // generated_password is returned once, when no password was
      // given — the UI shows it once and never stores it.
      return res.json(data);
    } catch (e) {
      return forwardError(res, e);
    }
  });

  router.patch('/:username', requirePermission('users:update'), async (req, res) => {
    if (!validName(req.params.username)) {
      return res.status(400).json({ error: 'invalid_name', message: 'Invalid username.' });
    }
    const { role, email, display_name } = req.body || {};
    if (role === undefined && email === undefined && display_name === undefined) {
      return res.status(400).json({ error: 'invalid_request', message: 'role, email or display_name is required.' });
    }
    if (role !== undefined && (typeof role !== 'string' || role.length === 0)) {
      return res.status(400).json({ error: 'invalid_request', message: 'role must be a string.' });
    }
    if (email !== undefined && email !== null && !validEmail(email)) {
      return res.status(400).json({ error: 'invalid_request', message: 'Invalid e-mail address.' });
    }
    if (display_name !== undefined && display_name !== null && (typeof display_name !== 'string' || display_name.length > 64)) {
      return res.status(400).json({ error: 'invalid_request', message: 'Invalid display name (1-64 characters).' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'PATCH', `/api/v1/users/${encodeURIComponent(req.params.username)}`, { role, email, display_name });
      // Changing your OWN e-mail here must refresh the session
      // the same way /api/account/email does — otherwise the old
      // cookie keeps the previous address (see routes/account.js).
      if (req.params.username === req.user.username && typeof data.email === 'string') {
        setSessionCookie(res, signSession(sessionSecret, {
          ...req.user, user_id: req.user.uid, email: data.email,
        }));
      }
      return res.json(data);
    } catch (e) {
      return forwardError(res, e);
    }
  });

  // POST /api/users/:username/reset-token: issue a one-time reset
  // token for a user. This is the SAME flow as
  // `wireguard user reset-password` — the token is created by the agent
  // (1 hour, single use) and consumed by POST
  // /api/auth/forgot-password. The token is returned once, shown
  // once in the UI, and never logged.
  router.post('/:username/reset-token', requirePermission('users:reset-password'), async (req, res) => {
    if (!validName(req.params.username)) {
      return res.status(400).json({ error: 'invalid_name', message: 'Invalid username.' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'POST', `/api/v1/users/${encodeURIComponent(req.params.username)}/reset-token`, {});
      return res.json(data);
    } catch (e) {
      return forwardError(res, e);
    }
  });

  router.delete('/:username', requirePermission('users:delete'), async (req, res) => {
    if (!validName(req.params.username)) {
      return res.status(400).json({ error: 'invalid_name', message: 'Invalid username.' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'DELETE', `/api/v1/users/${encodeURIComponent(req.params.username)}`);
      return res.json(data);
    } catch (e) {
      return forwardError(res, e);
    }
  });

  return router;
}

module.exports = { usersRouter };
