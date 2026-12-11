'use strict';
// web/server/routes/settings.js - settings for the UI, now
// readable AND writable (superadmin only, permission
// settings:write).
//
// Read: installer.conf values (as data, no secrets) + agent
// health. The file is re-read on every GET, so a change saved
// through the agent (or on the server) shows up without a
// backend restart.
//
// Write: Express never writes installer.conf itself — it is
// unprivileged. POST / forwards {settings} to the agent, which
// validates every value, writes the file atomically (backup
// first), applies what can be applied live (IP forwarding) and
// reports what needs a restart. See agent/lib/settings.js.
//
// Restart: POST /restart-services asks the agent to restart the
// GUI backend + the agent (systemd, delayed so the response is
// sent first). The restart is a deliberate, confirmed action in
// the UI — never automatic after a save, because it drops the
// operator's own session.
const express = require('express');
const { agentHealth, callAgent, AgentError } = require('../lib/agentClient');
const { requireLogin, requirePermission } = require('../lib/auth');
const { parseConfigFile, DEFAULTS } = require('../lib/config');

const PUBLIC_KEYS = [
  'WG_IF', 'NETWORK_CIDR', 'SERVER_IP', 'LISTEN_PORT', 'ENDPOINT',
  'CLIENT_DNS', 'IP_FORWARDING', 'GUI_ENABLED',
  'AGENT_BIND', 'AGENT_PORT', 'GUI_BIND', 'GUI_PORT',
  'APP_TITLE', 'APP_URL', 'TRUST_PROXY',
  'APP_LANGUAGE', 'APP_THEME', 'SPINNER_COLOR',
  'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_FROM', 'SMTP_SECURE',
  'TWOFA_POLICY', 'TWOFA_REQUIRED_ROLES',
];

function settingsRouter(config, agentToken, sessionSecret) {
  const router = express.Router();
  router.use(requireLogin(sessionSecret, config));

  router.get('/', requirePermission('settings:read'), async (req, res) => {
    // Fresh read: installer.conf may have changed since the
    // backend started (saved via the GUI or on the server).
    let fresh = {};
    try {
      fresh = parseConfigFile(config.CONFIG_FILE);
    } catch (e) {
      // 0.2.15: never fail silently here — before this fix a
      // settings save had rewritten installer.conf as 0600
      // root-owned, so this read failed on every GET and the page
      // showed stale startup values (a saved TRUST_PROXY=yes
      // read back as "no") with no hint anywhere. Log loudly;
      // the stale fallback below is only a last resort so the
      // page still renders.
      process.stderr.write(`wireguard-gui: cannot re-read ${config.CONFIG_FILE}: ${e.message}; serving startup config\n`);
    }
    const settings = {};
    for (const key of PUBLIC_KEYS) {
      settings[key] = fresh[key] !== undefined ? fresh[key] : (config[key] !== undefined ? String(config[key]) : DEFAULTS[key]);
    }
    settings.BASE = config.BASE;
    const health = await agentHealth(config);
    // SMTP status (configured? password set?) comes from the
    // agent — the password itself never leaves the agent, and
    // this response never contains it, only password_set.
    let smtp = { configured: false, password_set: false, host: '', port: 587, user: '', from: '', secure: 'starttls' };
    try {
      smtp = await callAgent(config, agentToken, req.user, 'GET', '/api/v1/settings/smtp');
    } catch (e) { /* agent unreachable: settings still render, smtp shows unconfigured */ }
    return res.json({ settings, smtp, agent: { reachable: health.ok, version: health.version || null } });
  });

  // POST /api/settings {settings: {KEY: value, ...}} — superadmin
  // only (settings:write). The agent validates, saves and
  // applies; its response tells the UI what changed, what was
  // applied, what failed to apply, and what needs a restart.
  router.post('/', requirePermission('settings:write'), async (req, res) => {
    const { settings } = req.body || {};
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return res.status(400).json({ error: 'invalid_request', message: 'settings object is required.' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'POST', '/api/v1/settings', { settings });
      return res.json(data);
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  // POST /api/settings/restart-services — restart the GUI backend
  // + the agent so pending setting changes take effect.
  router.post('/restart-services', requirePermission('settings:write'), async (req, res) => {
    try {
      const data = await callAgent(config, agentToken, req.user, 'POST', '/api/v1/settings/restart-services', {});
      return res.json(data);
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  // POST /api/settings/smtp-password {password}: store (or clear,
  // with an empty string) the SMTP password in
  // <base>/smtp-password (mode 600). The password is never
  // returned by any API — the GET above only reports
  // password_set. Superadmin only (settings:write).
  router.post('/smtp-password', requirePermission('settings:write'), async (req, res) => {
    const { password } = req.body || {};
    if (password !== undefined && password !== null && typeof password !== 'string') {
      return res.status(400).json({ error: 'invalid_request', message: 'password must be a string.' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'POST', '/api/v1/settings/smtp-password', { password: password || '' });
      return res.json(data);
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  // POST /api/settings/test-email {to?}: send a test e-mail to
  // the superadmin's own address (or the given address), with
  // confirm in the UI. The agent rate-limits it and returns the
  // real SMTP error (without credentials) on failure.
  router.post('/test-email', requirePermission('settings:write'), async (req, res) => {
    const { to } = req.body || {};
    if (to !== undefined && to !== null && typeof to !== 'string') {
      return res.status(400).json({ error: 'invalid_request', message: 'to must be a string.' });
    }
    try {
      const data = await callAgent(config, agentToken, req.user, 'POST', '/api/v1/settings/test-email', { to: to || undefined });
      return res.json(data);
    } catch (e) {
      if (e instanceof AgentError) return res.status(e.status).json({ error: e.code, message: e.message });
      return res.status(500).json({ error: 'internal', message: 'Internal error.' });
    }
  });

  return router;
}

module.exports = { settingsRouter };
