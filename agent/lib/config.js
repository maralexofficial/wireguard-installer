'use strict';
// agent/lib/config.js - load the installer configuration.
// The config file is DATA (key=value), parsed line by line, never
// executed. Only known keys are accepted. Environment variables
// override for tests (WG_BASE, WG_INSTALLER_CONF, WG_AGENT_*).
const fs = require('fs');
const path = require('path');

const KNOWN_KEYS = new Set([
  'WG_IF', 'BASE', 'NETWORK_CIDR', 'SERVER_IP', 'LISTEN_PORT',
  'ENDPOINT', 'CLIENT_DNS', 'IP_FORWARDING',
  'GUI_ENABLED', 'AGENT_BIND', 'AGENT_PORT',
  'APP_TITLE', 'APP_URL', 'TRUST_PROXY',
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
  APP_TITLE: 'WireGuard Installer',
  APP_URL: '',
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
// paths. Throws when the installer config or the server config is
// missing — the agent refuses to start instead of guessing.
function loadConfig() {
  const base = process.env.WG_BASE || DEFAULTS.BASE;
  const confFile = process.env.WG_INSTALLER_CONF || path.join(base, 'installer.conf');
  if (!fs.existsSync(confFile)) {
    throw new Error(`Missing installer configuration: ${confFile} (run install.sh first).`);
  }
  const cfg = { ...DEFAULTS, ...parseConfigFile(confFile) };
  // The base path from the environment wins in tests, exactly like
  // the Bash CLI does; the config file still supplies the rest.
  if (process.env.WG_BASE) cfg.BASE = process.env.WG_BASE;
  if (process.env.WG_AGENT_BIND) cfg.AGENT_BIND = process.env.WG_AGENT_BIND;
  if (process.env.WG_AGENT_PORT) cfg.AGENT_PORT = process.env.WG_AGENT_PORT;

  const wgConf = path.join(cfg.BASE, `${cfg.WG_IF}.conf`);
  if (!fs.existsSync(wgConf)) {
    throw new Error(`Missing server configuration: ${wgConf} (run install.sh first).`);
  }

  const port = Number.parseInt(cfg.AGENT_PORT, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid agent port: ${cfg.AGENT_PORT}`);
  }

  return {
    ...cfg,
    AGENT_PORT: port,
    CONFIG_FILE: confFile,
    WG_CONF: wgConf,
    CLIENTS_DIR: path.join(cfg.BASE, 'clients'),
    EXPORTS_DIR: path.join(cfg.BASE, 'exports'),
    BACKUPS_DIR: path.join(cfg.BASE, 'backups'),
    // The audit log lives in its own database, independent of
    // client storage (files): <base>/audit.db. It is NOT users.db
    // (GUI logins) and never held client data.
    AUDIT_DB_PATH: path.join(cfg.BASE, 'audit.db'),
    // Connection history: one row per peer per 5-minute sample
    // (<base>/history.db, agent/lib/history.js). Only
    // timestamps, handshake times and byte counters — never
    // private keys.
    HISTORY_DB_PATH: path.join(cfg.BASE, 'history.db'),
    TOKEN_FILE: process.env.WG_AGENT_TOKEN_FILE || path.join(cfg.BASE, 'agent-token.hash'),
    IDENTITY_SECRET_FILE: process.env.WG_AGENT_IDENTITY_SECRET_FILE || path.join(cfg.BASE, 'agent-identity-secret'),
    SMTP_PASSWORD_FILE: process.env.WG_SMTP_PASSWORD_FILE || path.join(cfg.BASE, 'smtp-password'),
    VERSION: readVersion(),
  };
}

function readVersion() {
  const candidates = [
    path.join(__dirname, '..', '..', 'VERSION'),
    '/usr/local/lib/wireguard-installer/VERSION',
  ];
  for (const file of candidates) {
    try {
      const v = fs.readFileSync(file, 'utf8').trim();
      if (v) return v;
    } catch (e) { /* try the next candidate */ }
  }
  return '0.2.22';
}

module.exports = { loadConfig, DEFAULTS };
