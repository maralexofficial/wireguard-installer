'use strict';
// web/server/lib/config.js - configuration for the Express backend.
// The config file is DATA (key=value), parsed line by line, never
// executed — the same pattern as agent/lib/config.js. Only known
// keys are accepted. Environment variables override for tests.
//
// The backend needs three secrets, all files under <base>:
//   agent-token            plain agent token (mode 600, root +
//                          wireguard-gui group 640 after install)
//   agent-identity-secret  shared HMAC secret for signing user
//                          identity tokens (mode 600/640, see docs)
//   express-session-secret HMAC secret for the login session cookie,
//                          created by the installer or on first start.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KNOWN_KEYS = new Set([
  'WG_IF', 'BASE', 'NETWORK_CIDR', 'SERVER_IP', 'LISTEN_PORT',
  'ENDPOINT', 'CLIENT_DNS', 'IP_FORWARDING',
  'GUI_ENABLED', 'AGENT_BIND', 'AGENT_PORT',
  'GUI_BIND', 'GUI_PORT',
  'APP_TITLE', 'APP_URL', 'APP_LOGO_URL', 'TRUST_PROXY',
  'APP_LANGUAGE', 'APP_THEME', 'SPINNER_COLOR',
  'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_FROM', 'SMTP_SECURE',
  'TWOFA_POLICY', 'TWOFA_REQUIRED_ROLES',
]);

const DEFAULTS = {
  WG_IF: 'wg0',
  BASE: '/etc/wireguard',
  NETWORK_CIDR: '10.66.66.0/24',
  SERVER_IP: '10.66.66.1',
  LISTEN_PORT: '51820',
  ENDPOINT: '',
  CLIENT_DNS: '1.1.1.1',
  IP_FORWARDING: 'yes',
  GUI_ENABLED: 'no',
  AGENT_BIND: '127.0.0.1',
  AGENT_PORT: '51822',
  GUI_BIND: '127.0.0.1',
  GUI_PORT: '51823',
  APP_TITLE: 'WireGuard Installer',
  APP_URL: '',
  APP_LOGO_URL: '',
  TRUST_PROXY: 'no',
  APP_LANGUAGE: 'en',
  APP_THEME: 'light',
  SPINNER_COLOR: 'brand',
  SMTP_HOST: '',
  SMTP_PORT: '587',
  SMTP_USER: '',
  SMTP_FROM: '',
  SMTP_SECURE: 'starttls',
  TWOFA_POLICY: 'optional',
  TWOFA_REQUIRED_ROLES: '',
};

function stripQuotes(value) {
  let v = value.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1);
  }
  return v;
}

function parseConfigFile(file) {
  const out = {};
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!KNOWN_KEYS.has(key)) continue;
    out[key] = stripQuotes(trimmed.slice(eq + 1));
  }
  return out;
}

// loadConfig(): read installer.conf, apply env overrides, derive
// paths. Throws when the installer config is missing — the backend
// refuses to start instead of guessing.
function loadConfig() {
  const base = process.env.WG_BASE || DEFAULTS.BASE;
  const confFile = process.env.WG_INSTALLER_CONF || path.join(base, 'installer.conf');
  if (!fs.existsSync(confFile)) {
    throw new Error(`Missing installer configuration: ${confFile} (run install.sh first).`);
  }
  const cfg = { ...DEFAULTS, ...parseConfigFile(confFile) };
  if (process.env.WG_BASE) cfg.BASE = process.env.WG_BASE;
  if (process.env.WG_AGENT_BIND) cfg.AGENT_BIND = process.env.WG_AGENT_BIND;
  if (process.env.WG_AGENT_PORT) cfg.AGENT_PORT = process.env.WG_AGENT_PORT;
  if (process.env.WG_GUI_BIND) cfg.GUI_BIND = process.env.WG_GUI_BIND;
  if (process.env.WG_GUI_PORT) cfg.GUI_PORT = process.env.WG_GUI_PORT;

  const agentPort = Number.parseInt(cfg.AGENT_PORT, 10);
  const guiPort = Number.parseInt(cfg.GUI_PORT, 10);
  if (!Number.isInteger(agentPort) || agentPort < 1 || agentPort > 65535) {
    throw new Error(`Invalid agent port: ${cfg.AGENT_PORT}`);
  }
  if (!Number.isInteger(guiPort) || guiPort < 1 || guiPort > 65535) {
    throw new Error(`Invalid GUI port: ${cfg.GUI_PORT}`);
  }

  return {
    ...cfg,
    AGENT_PORT: agentPort,
    GUI_PORT: guiPort,
    CONFIG_FILE: confFile,
    AGENT_URL: `http://${cfg.AGENT_BIND}:${agentPort}`,
    AGENT_TOKEN_FILE: process.env.WG_AGENT_TOKEN_FILE || path.join(cfg.BASE, 'agent-token'),
    IDENTITY_SECRET_FILE: process.env.WG_AGENT_IDENTITY_SECRET_FILE || path.join(cfg.BASE, 'agent-identity-secret'),
    SESSION_SECRET_FILE: process.env.WG_EXPRESS_SESSION_SECRET_FILE || path.join(cfg.BASE, 'express-session-secret'),
    REVOCATIONS_FILE: path.join(cfg.BASE, 'express-session-revocations.json'),
    SESSIONS_FILE: path.join(cfg.BASE, 'express-sessions.json'),
  };
}

// loadAgentToken(config): the plain agent token Express needs to
// authenticate to the agent. Fail-closed when the file is missing:
// without it no agent call can succeed. The token is never logged.
function loadAgentToken(config) {
  if (process.env.WG_AGENT_TOKEN) return process.env.WG_AGENT_TOKEN.trim();
  try {
    const token = fs.readFileSync(config.AGENT_TOKEN_FILE, 'utf8').trim();
    return token || null;
  } catch (e) {
    return null;
  }
}

// loadIdentitySecret(config): the shared HMAC secret, re-read on
// every call so a rotation (`wireguard agent identity-secret-rotate`)
// takes effect without restarting Express.
function loadIdentitySecret(config) {
  try {
    const secret = fs.readFileSync(config.IDENTITY_SECRET_FILE, 'utf8').trim();
    return secret || null;
  } catch (e) {
    return null;
  }
}

// loadSessionSecret(config): the HMAC secret for the login session
// cookie. Created (mode 600) on first start when missing and the
// directory is writable; the installer creates it beforehand with
// the wireguard-gui group so Express (unprivileged) can read it.
function loadSessionSecret(config) {
  try {
    const secret = fs.readFileSync(config.SESSION_SECRET_FILE, 'utf8').trim();
    if (secret) return secret;
  } catch (e) { /* fall through to creation */ }
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(config.SESSION_SECRET_FILE, `${secret}\n`, { mode: 0o600 });
  return secret;
}

module.exports = { loadConfig, loadAgentToken, loadIdentitySecret, loadSessionSecret, DEFAULTS, parseConfigFile };
