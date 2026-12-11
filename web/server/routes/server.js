'use strict';
// web/server/routes/server.js - server status/show/actions, logs,
// sync, doctor. Every action needs its OWN permission (developer
// + superadmin): server:read for status/show, server:start,
// server:stop, server:restart for the actions, server:logs for
// logs, server:doctor for doctor, server:sync for sync.
// Restart requires {"confirm":"YES"}; the agent enforces the same.
const express = require('express');
const { callAgent, streamAgent, AgentError } = require('../lib/agentClient');
const { requireLogin, requirePermission } = require('../lib/auth');
const { requireConfirm } = require('../lib/validate');
// Service/level allowlists for the live console (0.2.16):
// the SAME lists the agent validates against — one source of
// truth, no second copy to drift.
const { LOG_SERVICE_IDS, LOG_LEVELS } = require('../../../agent/lib/logstream');

function serverRouter(config, agentToken, sessionSecret) {
  const router = express.Router();
  router.use(requireLogin(sessionSecret, config));

  const forwardError = (res, e) => {
    if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
    return res.status(500).json({ error: 'internal', message: 'Internal error.' });
  };

  // GET /api/server/dashboard: the read-only status summary for
  // the `user` role (dashboard:read). No client/server detail —
  // the agent aggregates what a plain user may see.
  router.get('/dashboard', requirePermission('dashboard:read'), async (req, res) => {
    try {
      return res.json(await callAgent(config, agentToken, req.user, 'GET', '/api/v1/dashboard'));
    } catch (e) {
      return forwardError(res, e);
    }
  });

  router.get('/status', requirePermission('server:read'), async (req, res) => {
    try {
      return res.json(await callAgent(config, agentToken, req.user, 'GET', '/api/v1/server/status'));
    } catch (e) {
      return forwardError(res, e);
    }
  });

  router.get('/show', requirePermission('server:read'), async (req, res) => {
    try {
      return res.json(await callAgent(config, agentToken, req.user, 'GET', '/api/v1/server/show'));
    } catch (e) {
      return forwardError(res, e);
    }
  });

  router.post('/:action(start|stop|restart)', async (req, res, next) => {
    // One permission per action: start/stop/restart are separate
    // permissions, not one blanket "server:restart".
    return requirePermission(`server:${req.params.action}`)(req, res, next);
  }, async (req, res) => {
    if (req.params.action === 'restart' && !requireConfirm(req.body)) {
      return res.status(400).json({ error: 'confirm_required', message: 'Restarting the server requires {"confirm":"YES"}.' });
    }
    try {
      const body = req.params.action === 'restart' ? { confirm: 'YES' } : undefined;
      return res.json(await callAgent(config, agentToken, req.user, 'POST', `/api/v1/server/${req.params.action}`, body));
    } catch (e) {
      return forwardError(res, e);
    }
  });

  router.get('/logs', requirePermission('server:logs'), async (req, res) => {
    const lines = req.query.lines || '100';
    try {
      return res.json(await callAgent(config, agentToken, req.user, 'GET', `/api/v1/logs?lines=${encodeURIComponent(lines)}`));
    } catch (e) {
      return forwardError(res, e);
    }
  });

  // GET /api/server/logs/stream — Live-Konsole (0.2.16): SSE tail
  // of the service journals. Same permission as the Logs tab
  // (server:logs). The query is validated here (fail fast, before
  // proxying) AND by the agent (authoritative — see
  // agent/lib/logstream.js parseStreamQuery). streamAgent pipes
  // the agent's SSE stream to the browser; a disconnect aborts
  // the fetch, which kills the agent's journalctl child.
  router.get('/logs/stream', requirePermission('server:logs'), async (req, res) => {
    const services = String(req.query.services || 'gui,agent');
    const level = String(req.query.level || 'info');
    const backlog = String(req.query.backlog || '100');
    const list = [...new Set(services.split(',').map((s) => s.trim()).filter(Boolean))];
    const n = Number.parseInt(backlog, 10);
    if (
      list.length === 0
      || list.some((s) => !LOG_SERVICE_IDS.includes(s))
      || !LOG_LEVELS.includes(level)
      || !/^-?\d+$/.test(backlog.trim())
      || !Number.isInteger(n)
      || n < 1
      || n > 500
    ) {
      return res.status(400).json({ error: 'invalid_request', message: 'Invalid stream parameters.' });
    }
    try {
      await streamAgent(
        config,
        agentToken,
        req.user,
        `/api/v1/logs/stream?services=${encodeURIComponent(list.join(','))}&level=${encodeURIComponent(level)}&backlog=${n}`,
        req,
        res,
      );
    } catch (e) {
      if (!res.headersSent) return forwardError(res, e);
    }
  });

  router.get('/doctor', requirePermission('server:doctor'), async (req, res) => {
    try {
      return res.json(await callAgent(config, agentToken, req.user, 'GET', '/api/v1/doctor'));
    } catch (e) {
      return forwardError(res, e);
    }
  });

  router.post('/sync', requirePermission('server:sync'), async (req, res) => {
    try {
      return res.json(await callAgent(config, agentToken, req.user, 'POST', '/api/v1/sync'));
    } catch (e) {
      return forwardError(res, e);
    }
  });

  return router;
}

module.exports = { serverRouter };
