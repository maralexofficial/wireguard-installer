'use strict';
// web/server/routes/audit.js - the audit-log reader (0.2.16).
// GET /api/audit: superadmin only (audit:read). The agent owns
// the data (audit.db) and validates every filter parameter;
// Express only forwards the query, encoded. The response is
// { entries, total, actions } — `actions` is the distinct
// action list from the table, so the frontend filter offers
// exactly the actions that exist.
const express = require('express');
const { callAgent, AgentError } = require('../lib/agentClient');
const { requireLogin, requirePermission } = require('../lib/auth');

function auditRouter(config, agentToken, sessionSecret) {
  const router = express.Router();
  router.use(requireLogin(sessionSecret, config));

  router.get('/', requirePermission('audit:read'), async (req, res) => {
    const params = new URLSearchParams();
    for (const key of ['limit', 'offset', 'action', 'search', 'from', 'to']) {
      if (req.query[key] !== undefined) params.set(key, String(req.query[key]));
    }
    try {
      return res.json(await callAgent(config, agentToken, req.user, 'GET', `/api/v1/audit?${params.toString()}`));
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  return router;
}

module.exports = { auditRouter };
