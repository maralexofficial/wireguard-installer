'use strict';
// web/server/routes/clients.js - client list/add/revoke/export.
// Every route checks login + permission in Express first (UX,
// early 403); the agent re-checks authoritatively. The list
// response never contains a private key (the agent strips it);
// the export is the ONLY response that carries one, and only with
// an explicit confirm — it passes through here untouched and is
// never logged.
const express = require('express');
const { callAgent, AgentError } = require('../lib/agentClient');
const { requireLogin, requirePermission, requirePasswordChanged } = require('../lib/auth');
const { validName, validPublicKey } = require('../lib/validate');

function clientsRouter(config, agentToken, sessionSecret) {
  const router = express.Router();
  router.use(requireLogin(sessionSecret, config));
  router.use(requirePasswordChanged);

  const forwardError = (res, e) => {
    if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
    return res.status(500).json({ error: 'internal', message: 'Internal error.' });
  };

  // GET /api/clients -> [{name, tunnel_ip, public_key, type,
  // endpoint, latest_handshake, transfer_rx/tx, connected}]
  router.get('/', requirePermission('clients:read'), async (req, res) => {
    try {
      const data = await callAgent(config, agentToken, req.user, 'GET', '/api/v1/clients');
      return res.json(data);
    } catch (e) {
      return forwardError(res, e);
    }
  });

  // POST /api/clients {name?, publicKey?} -> created client.
  router.post('/', requirePermission('clients:create'), async (req, res) => {
    const { name, publicKey } = req.body || {};
    if (name !== undefined && name !== null && !validName(name)) {
      return res.status(400).json({ error: 'invalid_name', message: 'Invalid client name (letters, digits, hyphen, underscore, 1-32 chars).' });
    }
    if (publicKey !== undefined && publicKey !== null && !validPublicKey(publicKey)) {
      return res.status(400).json({ error: 'invalid_public_key', message: 'Invalid public key (44 base64 chars ending in =).' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'POST', '/api/v1/clients', { name: name || undefined, publicKey: publicKey || undefined });
      return res.json(data);
    } catch (e) {
      return forwardError(res, e);
    }
  });

  // DELETE /api/clients/:name?confirm=YES -> {revoked}. The
  // confirm travels as a query parameter, not in a DELETE body:
  // chunked DELETE bodies without Content-Length are dropped by
  // some parsers, so a body confirm is unreliable. Express still
  // forwards {confirm:"YES"} in the body to the agent (fetch sets
  // Content-Length there), and the agent enforces it too.
  router.delete('/:name', requirePermission('clients:delete'), async (req, res) => {
    if (!validName(req.params.name)) {
      return res.status(400).json({ error: 'invalid_name', message: 'Invalid client name.' });
    }
    if (req.query.confirm !== 'YES') {
      return res.status(400).json({ error: 'confirm_required', message: 'Revoking a client requires ?confirm=YES.' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'DELETE', `/api/v1/clients/${encodeURIComponent(req.params.name)}`, { confirm: 'YES' });
      return res.json(data);
    } catch (e) {
      return forwardError(res, e);
    }
  });

  // GET /api/clients/:name/history?days=7 -> {name, public_key,
  // days, samples, stats, traffic}. Connection history for one
  // peer (0.2.7): the agent samples `wg show dump` every
  // 5 minutes into <base>/history.db. Same permission as the
  // client list (clients:read); the agent re-checks it.
  router.get('/:name/history', requirePermission('clients:read'), async (req, res) => {
    if (!validName(req.params.name)) {
      return res.status(400).json({ error: 'invalid_name', message: 'Invalid client name.' });
    }
    let days = Number.parseInt(req.query.days || '7', 10);
    if (!Number.isInteger(days)) days = 7;
    days = Math.max(1, Math.min(90, days));
    try {
      const data = await callAgent(config, agentToken, req.user, 'GET', `/api/v1/clients/${encodeURIComponent(req.params.name)}/history?days=${days}`);
      return res.json(data);
    } catch (e) {
      return forwardError(res, e);
    }
  });

  // GET /api/clients/:name/export?confirm=YES -> {name, profile}.
  // The profile contains the private key: it is returned only to
  // the requesting user, only with confirm, and never logged.
  // Export is its own permission (clients:export): a role that
  // may read the client list may not necessarily export profiles.
  router.get('/:name/export', requirePermission('clients:export'), async (req, res) => {
    if (!validName(req.params.name)) {
      return res.status(400).json({ error: 'invalid_name', message: 'Invalid client name.' });
    }
    if (req.query.confirm !== 'YES') {
      return res.status(400).json({ error: 'confirm_required', message: 'Exporting a client profile requires ?confirm=YES.' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'GET', `/api/v1/clients/${encodeURIComponent(req.params.name)}/export?confirm=YES`);
      return res.json(data);
    } catch (e) {
      return forwardError(res, e);
    }
  });

  return router;
}

module.exports = { clientsRouter };
