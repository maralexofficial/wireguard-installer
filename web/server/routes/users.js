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
const { requireLogin, requirePermission, freshIdentity } = require('../lib/auth');
const { signSession, setSessionCookie, parseCookies } = require('../lib/session');
const { revokeSessionHash } = require('../lib/revocations');
const { listSessions, getSession, removeSession, touchSession, reissueSession, tokenPayload, onlineUsernames } = require('../lib/sessions');
const { hasPermission } = require('../../../agent/lib/permissions');
const { validName, validEmail, isNonEmptyString } = require('../lib/validate');

function usersRouter(config, agentToken, sessionSecret) {
  const router = express.Router();
  router.use(requireLogin(sessionSecret, config));

  const forwardError = (res, e) => {
    if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
    return res.status(500).json({ error: 'internal', message: 'Internal error.' });
  };

  router.get('/', requirePermission('users:read'), async (req, res) => {
    try {
      const data = await callAgent(config, agentToken, req.user, 'GET', '/api/v1/users');
      // Online flag (0.2.21): the session registry is
      // Express-side (the agent owns no session data), so the
      // boolean is derived here — a user is online with at
      // least one active (not expired, not revoked) session.
      // Only the boolean is added, no session details; the
      // users:read gate above (and the agent re-check) is
      // unchanged.
      const online = onlineUsernames(config);
      const users = (data.users || []).map((u) => ({ ...u, online: online.has(u.username) }));
      return res.json({ ...data, users });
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
      // The session id is kept, so the session record follows
      // this browser instead of starting a second session.
      if (req.params.username === req.user.username && typeof data.email === 'string') {
        const oldToken = parseCookies(req).wg_session;
        const newToken = signSession(sessionSecret, {
          ...req.user, user_id: req.user.uid, email: data.email,
        }, undefined, req.user.sid);
        setSessionCookie(res, newToken);
        reissueSession(config, oldToken, newToken, req);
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

  // GET /api/users/:username/sessions: one user's GUI sessions
  // (0.2.10) — for manager/superadmin to see who is logged in
  // where. Scope (Dual-Check part 2 via the agent's fresh
  // permissions, see lib/auth.js freshIdentity): the caller may
  // list their OWN sessions with sessions:read, anyone else's
  // only with users:read on top. A `user` asking for someone
  // else's sessions gets 403, never the list.
  router.get('/:username/sessions', requirePermission('sessions:read'), async (req, res) => {
    const username = req.params.username;
    if (!validName(username)) {
      return res.status(400).json({ error: 'invalid_name', message: 'Invalid username.' });
    }
    try {
      const fresh = await freshIdentity(config, agentToken, req.user);
      if (!hasPermission(fresh.permissions, 'sessions:read')) {
        return res.status(403).json({ error: 'forbidden', message: 'Missing permission: sessions:read' });
      }
      if (username !== req.user.username && !hasPermission(fresh.permissions, 'users:read')) {
        return res.status(403).json({ error: 'forbidden', message: 'Missing permission: users:read' });
      }
      const token = parseCookies(req).wg_session;
      touchSession(config, token);
      const payload = tokenPayload(token);
      return res.json({ sessions: listSessions(config, username, payload && payload.sid) });
    } catch (e) {
      return forwardError(res, e);
    }
  });

  // DELETE /api/users/:username/sessions/:id: log ONE session of
  // a user out (0.2.10). Same scope as the list route. The record
  // is removed AND its token hash is revoked, so the cookie stops
  // working immediately. Revoking someone else's session is
  // written to the journal (username, session id, actor) — the
  // agent audit log cannot see it, because the registry is
  // Express-side. A missing id, or an id of another user the
  // caller may not touch, answers the same 404: no session
  // enumeration.
  router.delete('/:username/sessions/:id', requirePermission('sessions:revoke'), async (req, res) => {
    const username = req.params.username;
    const id = req.params.id;
    if (!validName(username)) {
      return res.status(400).json({ error: 'invalid_name', message: 'Invalid username.' });
    }
    if (!/^[a-f0-9]{32}$/.test(id)) {
      return res.status(400).json({ error: 'invalid_request', message: 'Invalid session id.' });
    }
    try {
      const fresh = await freshIdentity(config, agentToken, req.user);
      if (!hasPermission(fresh.permissions, 'sessions:revoke')) {
        return res.status(403).json({ error: 'forbidden', message: 'Missing permission: sessions:revoke' });
      }
      if (username !== req.user.username && !hasPermission(fresh.permissions, 'users:read')) {
        return res.status(403).json({ error: 'forbidden', message: 'Missing permission: users:read' });
      }
      const record = getSession(config, id);
      if (!record || record.username !== username) {
        return res.status(404).json({ error: 'not_found', message: 'Session not found.' });
      }
      removeSession(config, id);
      revokeSessionHash(config, record.token_hash, record.expires_at);
      if (username !== req.user.username) {
        process.stderr.write(`web: session revoked: user=${username} session=${id} by=${req.user.username}\n`);
      }
      const payload = tokenPayload(parseCookies(req).wg_session);
      return res.json({ revoked: id, current: payload ? payload.sid === id : false });
    } catch (e) {
      return forwardError(res, e);
    }
  });

  return router;
}

module.exports = { usersRouter };
