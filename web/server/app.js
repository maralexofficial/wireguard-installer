'use strict';
// web/server/app.js - Express app factory. Kept separate from
// server.js so tests can start the app on an ephemeral port with
// a temp base directory, without touching the real install.
const express = require('express');
const path = require('path');
const fs = require('fs');
const { authRouter } = require('./routes/auth');
const { accountRouter } = require('./routes/account');
const { clientsRouter } = require('./routes/clients');
const { serverRouter } = require('./routes/server');
const { usersRouter } = require('./routes/users');
const { settingsRouter } = require('./routes/settings');
const { auditRouter } = require('./routes/audit');
const { parseConfigFile, DEFAULTS } = require('./lib/config');

function createApp(config, agentToken, sessionSecret) {
  const app = express();
  app.disable('x-powered-by');
  // Trust proxy: only when TRUST_PROXY=yes in installer.conf.
  // Default off — trusting X-Forwarded-For without a proxy in
  // front lets any client spoof its IP. The setting needs a
  // backend restart (it is read here, at startup).
  app.set('trust proxy', config.TRUST_PROXY === 'yes');
  app.use(express.json({ limit: '64kb' }));

  // Health for the systemd unit / load balancer: no auth, no
  // secrets, just "the backend is up".
  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

  // Branding for the login page (no session yet): the app title
  // and logo URL, plus the app defaults for language + theme
  // (0.2.16: APP_LANGUAGE / APP_THEME — the login page renders
  // in the app default until someone logs in, and a user with
  // no own preference falls back to them too). Public — it
  // carries no secrets, only the display name, the logo and
  // the two defaults. Re-read from installer.conf on every
  // request, so a settings change shows without a backend
  // restart (the logo URL is validated as an http(s) URL by the
  // agent when it is saved; an empty value means "no logo").
  app.get('/api/branding', (req, res) => {
    const file = parseConfigFile(config.CONFIG_FILE);
    return res.json({
      app_title: file.APP_TITLE || DEFAULTS.APP_TITLE || 'WireGuard Installer',
      app_logo_url: file.APP_LOGO_URL || '',
      app_language: file.APP_LANGUAGE || DEFAULTS.APP_LANGUAGE || 'en',
      app_theme: file.APP_THEME || DEFAULTS.APP_THEME || 'light',
      // Spinner color (0.2.21): public like the theme default,
      // so the loading spinner is colored pre-login too. An
      // unknown hand-edited value falls back to brand in the
      // frontend resolver (lib/spinnerColor.ts).
      spinner_color: file.SPINNER_COLOR || DEFAULTS.SPINNER_COLOR || 'brand',
    });
  });

  app.use('/api/auth', authRouter(config, agentToken, sessionSecret));
  app.use('/api/account', accountRouter(config, agentToken, sessionSecret));
  app.use('/api/clients', clientsRouter(config, agentToken, sessionSecret));
  app.use('/api/server', serverRouter(config, agentToken, sessionSecret));
  app.use('/api/users', usersRouter(config, agentToken, sessionSecret));
  app.use('/api/settings', settingsRouter(config, agentToken, sessionSecret));
  app.use('/api/audit', auditRouter(config, agentToken, sessionSecret));

  // The React build, when installed (production). In development
  // the Vite dev server serves the app and proxies /api here.
  const distDir = path.join(__dirname, '..', 'frontend', 'dist');
  if (fs.existsSync(path.join(distDir, 'index.html'))) {
    app.use(express.static(distDir, { index: false }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      return res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // JSON errors only — never an HTML error page for /api.
  // Unhandled errors are also logged to stderr (journalctl):
  // without this a 500 leaves no trace anywhere, which is how
  // the live change-password 500 (0.2.4) stayed undiagnosed
  // until it was reproduced locally.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    process.stderr.write(`web error: ${req.method} ${req.path}: ${err && err.message ? err.message : 'unknown'}\n`);
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'invalid_request', message: 'Invalid JSON body.' });
    }
    return res.status(500).json({ error: 'internal', message: 'Internal error.' });
  });

  return app;
}

module.exports = { createApp };
