'use strict';
// agent/lib/settings.js - GUI-editable settings, applied by the
// privileged agent. Express never writes installer.conf itself
// (it is unprivileged); it forwards the request here, and the
// agent validates every value, writes the file atomically (backup
// first), applies what can be applied live, and reports what
// needs a restart.
//
// Settings live in installer.conf as key=value DATA, parsed line
// by line, never executed. The rewrite below preserves every line
// it does not change (comments, unknown keys, ordering) and only
// replaces or appends the keys being set, so a hand-edited file
// is never reformatted or silently truncated.
//
// Editable keys (everything else answers 400 not_editable):
//   APP_TITLE      display name shown in the GUI header/title.
//                  Effective immediately (the frontend re-reads
//                  /api/settings); no restart.
//   APP_URL        public URL the GUI is reachable at (basis for
//                  links shown to users). Effective immediately.
//   APP_LOGO_URL   logo image URL shown instead of the "W"
//                  lettermark (sidebar/header logo and the login
//                  page). Empty = no logo. Effective immediately
//                  (the frontend re-reads it on every load);
//                  a broken URL falls back to the lettermark.
//   TRUST_PROXY    yes/no: trust X-Forwarded-* headers from a
//                  reverse proxy. Needs a GUI backend restart
//                  (Express reads it at startup). No nginx config
//                  is generated — that stays the admin's job.
//   IP_FORWARDING  yes/no: kernel IPv4 forwarding, applied live
//                  with sysctl exactly like install.sh does, plus
//                  the persistent /etc/sysctl.d file and the NAT
//                  PostUp/PostDown rules in wg0.conf. The NAT rules
//                  only take effect after an interface restart.
//   ENDPOINT       public endpoint for clients (host:port).
//                  Effective immediately: the CLI reads
//                  installer.conf fresh on every run.
//   CLIENT_DNS     DNS server written into client profiles.
//                  Effective immediately, same reason.
//   GUI_BIND       bind address of the Express backend. Only
//                  localhost or a private IP — never 0.0.0.0.
//                  Needs a GUI backend restart.
//   GUI_PORT       backend port (not 51820). Needs a GUI restart.
//   AGENT_PORT     agent port (not 51820, not the GUI port).
//                  Needs an agent AND a GUI backend restart.
//   SMTP_HOST/PORT/USER/FROM/SECURE
//                  SMTP server for password-reset e-mails. Effective
//                  immediately (re-read on every send). SMTP_HOST
//                  empty = e-mail sending disabled (forgot-password
//                  falls back to the CLI-issued token). The password
//                  is NOT a setting here — see agent/lib/mail.js.
//
// Two-factor authentication (0.2.13, Alex 2026-12-10):
//   TWOFA_POLICY         optional | required-all | required-roles.
//                        Default optional: 2FA is opt-in per user.
//                        required-all forces every user to set up
//                        2FA at their next login; required-roles
//                        forces only the roles in
//                        TWOFA_REQUIRED_ROLES. Effective immediately
//                        (the agent re-reads installer.conf on
//                        every login) — no restart.
//   TWOFA_REQUIRED_ROLES comma-separated role list, e.g.
//                        superadmin,manager. Only used when the
//                        policy is required-roles; unknown role
//                        names match nobody. Effective immediately.
//
// Deliberately NOT editable here: AGENT_BIND (localhost only, the
// agent must never become publicly reachable), BASE (it moves data
// — changing it is a server-side operation, never a silent GUI
// edit), WG_IF / NETWORK_CIDR / SERVER_IP / LISTEN_PORT (they change
// the tunnel itself; a wrong value strands every client).
// GUI_ENABLED is toggled with `wireguard gui on/off`, not here.
//
// IP forwarding failure is NOT hidden: when sysctl or the wg0.conf
// edit fails, the setting is still saved (the file is the source
// of truth) but the response carries apply_failed entries, and the
// GUI must show "saved, application failed: <reason>", never a
// plain success.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { validIp, validPort } = require('./validate');

const SYSCTL_D_FILE = process.env.WG_SYSCTL_D_FILE || '/etc/sysctl.d/99-wireguard-installer.conf';

function run(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs || 10000 }, (err, stdout, stderr) => {
      if (err) resolve({ ok: false, error: (stderr || err.message || '').trim() });
      else resolve({ ok: true, stdout: (stdout || '').trim() });
    });
  });
}

function isPrivateOrLocalhost(ip) {
  if (ip === '127.0.0.1' || ip === '::1') return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip || '');
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function validEndpoint(value) {
  const m = /^([A-Za-z0-9._-]+):([0-9]+)$/.exec(value || '');
  if (!m) return false;
  if (!validPort(Number(m[2]))) return false;
  if (validIp(m[1])) return true;
  // Hostname: labels of letters/digits/hyphens, dots between them.
  return m[1].split('.').every((label) => /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label));
}

function validAppUrl(value) {
  if (value === '') return true;
  if (typeof value !== 'string' || value.length > 256 || /\s/.test(value)) return false;
  let url;
  try {
    url = new URL(value);
  } catch (e) {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  return Boolean(url.hostname);
}

function validHost(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 253) return false;
  if (validIp(value)) return true;
  return value.split('.').every((label) => /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label));
}

function validSmtpFrom(value) {
  if (value === '') return true;
  return typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

// EDITABLE: key -> validator + restart scope. `restart` is what a
// change of this key needs before it takes effect.
const EDITABLE = {
  APP_TITLE: {
    validate: (v) => (typeof v === 'string' && v.trim().length >= 1 && v.length <= 64 && !/[\x00-\x1f\x7f]/.test(v)
      ? null : 'must be 1-64 characters, no control characters'),
    restart: 'none',
  },
  APP_URL: {
    validate: (v) => (validAppUrl(v) ? null : 'must be empty or a valid http(s) URL without credentials'),
    restart: 'none',
  },
  APP_LOGO_URL: {
    validate: (v) => (validAppUrl(v) ? null : 'must be empty or a valid http(s) URL without credentials'),
    restart: 'none',
  },
  // App defaults for language + theme (0.2.16): the language /
  // theme shown when a user has no own preference (or chose
  // "App-Sprache" / "App-Theme" on their Account page). Also the
  // language/theme of the login page, before anyone is logged
  // in. Effective immediately — the GUI re-reads them on every
  // branding / settings fetch, so no restart.
  APP_LANGUAGE: {
    validate: (v) => (v === 'de' || v === 'en' || v === 'ru' ? null : 'must be de, en or ru'),
    restart: 'none',
  },
  APP_THEME: {
    validate: (v) => (v === 'light' || v === 'dark' || v === 'auto' ? null : 'must be light, dark or auto'),
    restart: 'none',
  },
  // Loading-spinner color (0.2.21): fixed palette, brand blue
  // default. Effective immediately — the GUI re-reads it via
  // /api/branding (also pre-login) and /api/settings.
  SPINNER_COLOR: {
    validate: (v) => (['brand', 'green', 'red', 'amber', 'violet', 'cyan'].includes(v)
      ? null : 'must be brand, green, red, amber, violet or cyan'),
    restart: 'none',
  },
  TRUST_PROXY: {
    validate: (v) => (v === 'yes' || v === 'no' ? null : 'must be yes or no'),
    restart: 'gui',
  },
  IP_FORWARDING: {
    validate: (v) => (v === 'yes' || v === 'no' ? null : 'must be yes or no'),
    restart: 'interface',
  },
  ENDPOINT: {
    validate: (v) => (validEndpoint(v) ? null : 'must be host:port, e.g. example.com:51820'),
    restart: 'none',
  },
  CLIENT_DNS: {
    validate: (v) => (validIp(v) ? null : 'must be a valid IPv4 address'),
    restart: 'none',
  },
  GUI_BIND: {
    validate: (v) => (validIp(v) && isPrivateOrLocalhost(v)
      ? null : 'must be 127.0.0.1 or a private IP (never 0.0.0.0 or a public IP)'),
    restart: 'gui',
  },
  GUI_PORT: {
    validate: (v) => {
      const n = Number(v);
      if (!validPort(n) || n === 51820 || n === 51821) return 'must be a port 1-65535, not 51820/51821';
      return null;
    },
    restart: 'gui',
  },
  AGENT_PORT: {
    validate: (v) => {
      const n = Number(v);
      if (!validPort(n) || n === 51820 || n === 51821) return 'must be a port 1-65535, not 51820/51821';
      return null;
    },
    restart: 'agent+gui',
  },
  // SMTP (e-mail for password resets + test e-mail). All effective
  // immediately — the mail module re-reads installer.conf on every
  // send, so no restart. The PASSWORD is not a setting here: it
  // lives in <base>/smtp-password (mode 600), set through
  // POST /api/v1/settings/smtp-password (see agent/lib/mail.js).
  // SMTP_HOST empty = e-mail sending disabled; the forgot-password
  // page then falls back to the CLI-issued token.
  SMTP_HOST: {
    validate: (v) => (v === '' || validHost(v) ? null : 'must be empty or a valid hostname / IPv4 address'),
    restart: 'none',
  },
  SMTP_PORT: {
    validate: (v) => {
      const n = Number(v);
      return validPort(n) ? null : 'must be a port 1-65535 (default 587)';
    },
    restart: 'none',
  },
  SMTP_USER: {
    validate: (v) => (typeof v === 'string' && v.length <= 128 && !/[\x00-\x1f\x7f]/.test(v)
      ? null : 'must be 0-128 characters, no control characters'),
    restart: 'none',
  },
  SMTP_FROM: {
    validate: (v) => (validSmtpFrom(v) ? null : 'must be empty or a valid e-mail address'),
    restart: 'none',
  },
  SMTP_SECURE: {
    validate: (v) => (v === 'none' || v === 'starttls' || v === 'tls' ? null : 'must be none, starttls or tls'),
    restart: 'none',
  },
  // Two-factor authentication policy (0.2.13, Alex 2026-12-10):
  // optional (default, 2FA is opt-in per user), required-all
  // (every user must set up 2FA at their next login) or
  // required-roles (only the roles in TWOFA_REQUIRED_ROLES).
  // Effective immediately — the agent re-reads installer.conf
  // on every login, so no restart. A role name that does not
  // exist matches nobody; the GUI offers the four standard
  // roles, the CLI can set any valid role name.
  TWOFA_POLICY: {
    validate: (v) => (v === 'optional' || v === 'required-all' || v === 'required-roles'
      ? null : 'must be optional, required-all or required-roles'),
    restart: 'none',
  },
  TWOFA_REQUIRED_ROLES: {
    validate: (v) => {
      if (v === '') return null;
      const roles = v.split(',').map((s) => s.trim());
      if (roles.some((r) => !/^[a-zA-Z0-9_-]{1,32}$/.test(r))) {
        return 'must be a comma-separated list of role names (letters, digits, hyphen, underscore, 1-32 chars)';
      }
      return null;
    },
    restart: 'none',
  },
};

// Keys that exist in installer.conf but are never writable through
// the GUI, with the reason the API returns.
const NOT_EDITABLE = {
  AGENT_BIND: 'the agent bind address stays localhost and cannot be changed in the GUI',
  BASE: 'the base path moves data; change it on the server, never from the GUI',
  WG_IF: 'the interface name is set at install time',
  NETWORK_CIDR: 'the private network is set at install time; changing it strands existing clients',
  SERVER_IP: 'the server IP is set at install time; changing it strands existing clients',
  LISTEN_PORT: 'the listen port is set at install time',
  GUI_ENABLED: 'use wireguard gui on/off to enable or disable the GUI',
  SMTP_PASSWORD: 'the SMTP password is stored in <base>/smtp-password (mode 600), set it with POST /api/v1/settings/smtp-password — never in installer.conf',
};

class SettingsError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

// readCurrent(config): the current installer.conf values for the
// keys the GUI shows (known keys only, parsed as data).
function readCurrent(config) {
  const out = {};
  let text = '';
  try {
    text = fs.readFileSync(config.CONFIG_FILE, 'utf8');
  } catch (e) {
    return out;
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

// guiGroupId(): the gid of the wireguard-gui group (the
// unprivileged backend user), resolved from /etc/group. Only used
// as the fallback when installer.conf does not exist yet —
// normally writeConfig preserves the existing file's owner/group
// below. Returns null when the group does not exist (e.g. in a
// test environment without the GUI user). Best-effort only.
function guiGroupId() {
  try {
    for (const line of fs.readFileSync('/etc/group', 'utf8').split('\n')) {
      const parts = line.split(':');
      if (parts[0] === 'wireguard-gui' && parts[2]) return Number(parts[2]);
    }
  } catch (e) { /* no /etc/group or unreadable */ }
  return null;
}

// writeConfig(config, changes): backup, then rewrite installer.conf
// preserving untouched lines, replacing changed keys in place and
// appending keys that were missing. Atomic: temp file + rename.
// The rewrite ALSO preserves the file's mode and owner/group
// (0.2.15): the installer grants the wireguard-gui group read
// access (root:wireguard-gui 0640, lib/web.sh
// _web_grant_secret_access) so the unprivileged Express backend
// can read installer.conf. An atomic rewrite with a fresh 0600
// root-owned temp file destroyed that grant: after ANY GUI
// settings save the backend could no longer read the file — GET
// /api/settings silently fell back to the startup config (a saved
// TRUST_PROXY=yes showed as "no" again) and a GUI restart crashed
// in a loop (Express exits when it cannot read the file at
// startup; live on node1 2026-12-11, healed only by
// `wireguard gui on` re-granting the file). When the file does
// not exist yet, fall back to the install canonical 0640
// root:wireguard-gui.
function writeConfig(config, changes) {
  const file = config.CONFIG_FILE;
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const backupDir = config.BACKUPS_DIR;
  fs.mkdirSync(backupDir, { recursive: true });
  const backup = path.join(backupDir, `installer.conf.${timestamp()}`);
  if (before) fs.writeFileSync(backup, before, { mode: 0o600 });
  let st = null;
  try { st = fs.statSync(file); } catch (e) { /* new file: canonical fallback below */ }
  const seen = new Set();
  const lines = before.split('\n');
  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eq = trimmed.indexOf('=');
    if (eq === -1) return line;
    const key = trimmed.slice(0, eq).trim();
    if (Object.prototype.hasOwnProperty.call(changes, key)) {
      seen.add(key);
      return `${key}=${changes[key]}`;
    }
    return line;
  });
  for (const key of Object.keys(changes)) {
    if (!seen.has(key)) out.push(`${key}=${changes[key]}`);
  }
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${out.join('\n').replace(/\n+$/, '')}\n`, { mode: 0o600 });
  try {
    if (st) {
      fs.chmodSync(tmp, st.mode & 0o7777);
      fs.chownSync(tmp, st.uid, st.gid);
    } else {
      fs.chmodSync(tmp, 0o640);
      const gid = guiGroupId();
      if (gid !== null) fs.chownSync(tmp, 0, gid);
    }
  } catch (e) {
    // The value is saved either way; a failed grant only risks
    // the backend losing read access — say so loudly instead of
    // failing the save (the grant is re-applied by
    // `wireguard gui on`).
    process.stderr.write(`wireguard-agent: could not preserve permissions on ${file}: ${e.message}\n`);
  }
  fs.renameSync(tmp, file);
  return backup;
}

// applyIpForwarding(config, value): the install.sh path, reused —
// sysctl live + persistent sysctl.d file + NAT PostUp/PostDown
// rules in wg0.conf. Returns { applied: [], failed: [] }.
// A failure here never fails the save; it is reported.
async function applyIpForwarding(config, value) {
  const applied = [];
  const failed = [];
  const flag = value === 'yes' ? '1' : '0';
  const sysctl = await run('sysctl', ['-w', `net.ipv4.ip_forward=${flag}`]);
  if (!sysctl.ok) {
    failed.push(`IP forwarding could not be applied live: ${sysctl.error || 'sysctl failed'}`);
  } else {
    applied.push(`IP forwarding ${value === 'yes' ? 'enabled' : 'disabled'} (net.ipv4.ip_forward=${flag})`);
  }
  try {
    if (value === 'yes') {
      fs.writeFileSync(SYSCTL_D_FILE, 'net.ipv4.ip_forward=1\n', { mode: 0o644 });
    } else if (fs.existsSync(SYSCTL_D_FILE)) {
      fs.unlinkSync(SYSCTL_D_FILE);
    }
  } catch (e) {
    failed.push(`IP forwarding persistence file could not be written: ${e.message}`);
  }
  // NAT rules in wg0.conf: same lines install.sh writes. They only
  // take effect when the interface restarts (PostUp runs at up).
  try {
    const nat = await updateNatRules(config, value);
    if (nat) applied.push(nat);
  } catch (e) {
    failed.push(`NAT rules in ${config.WG_IF}.conf could not be updated: ${e.message}`);
  }
  return { applied, failed };
}

async function updateNatRules(config, value) {
  const wgConf = config.WG_CONF;
  if (!fs.existsSync(wgConf)) throw new Error('server config not found');
  const before = fs.readFileSync(wgConf, 'utf8');
  const kept = before.split('\n').filter((line) => !/^PostUp\s*=/.test(line) && !/^PostDown\s*=/.test(line));
  let text = kept.join('\n').replace(/\n+$/, '');
  if (value === 'yes') {
    const route = await run('ip', ['route'], 5000);
    const m = /default.*\bdev\s+(\S+)/.exec(route.stdout || '');
    if (!m) {
      // No default route: kernel flag is still applied, but no NAT
      // rules can be written without an outbound interface.
      return null;
    }
    const dev = m[1];
    text += `\nPostUp = iptables -A FORWARD -i %i -j ACCEPT; iptables -A FORWARD -o %i -j ACCEPT; iptables -t nat -A POSTROUTING -o ${dev} -j MASQUERADE`;
    text += `\nPostDown = iptables -D FORWARD -i %i -j ACCEPT; iptables -D FORWARD -o %i -j ACCEPT; iptables -t nat -D POSTROUTING -o ${dev} -j MASQUERADE`;
  }
  if (text !== before.replace(/\n+$/, '')) {
    const backup = path.join(config.BACKUPS_DIR, `${config.WG_IF}.conf.${timestamp()}`);
    fs.mkdirSync(config.BACKUPS_DIR, { recursive: true });
    fs.copyFileSync(wgConf, backup);
    const tmp = `${wgConf}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${text}\n`, { mode: 0o600 });
    fs.renameSync(tmp, wgConf);
    return value === 'yes'
      ? 'NAT rules updated in wg0.conf (take effect after an interface restart)'
      : 'NAT rules removed from wg0.conf (take effect after an interface restart)';
  }
  return null;
}

// updateSettings(config, body): validate + save + apply. Returns
// the response the GUI shows: what changed, what was applied,
// what failed to apply, and what needs a restart.
async function updateSettings(config, body) {
  const settings = body && body.settings;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new SettingsError(400, 'invalid_request', 'settings object is required.');
  }
  const keys = Object.keys(settings);
  if (keys.length === 0) {
    throw new SettingsError(400, 'invalid_request', 'No settings given.');
  }
  if (keys.length > 20) {
    throw new SettingsError(400, 'invalid_request', 'Too many settings in one request.');
  }
  const current = readCurrent(config);
  const changes = {};
  for (const key of keys) {
    const value = settings[key];
    if (typeof value !== 'string') {
      throw new SettingsError(400, 'invalid_request', `${key} must be a string.`);
    }
    if (Object.prototype.hasOwnProperty.call(NOT_EDITABLE, key)) {
      throw new SettingsError(400, 'not_editable', `${key} cannot be changed in the GUI: ${NOT_EDITABLE[key]}.`);
    }
    const spec = EDITABLE[key];
    if (!spec) {
      throw new SettingsError(400, 'unknown_setting', `Unknown setting: ${key}.`);
    }
    const error = spec.validate(value);
    if (error) {
      throw new SettingsError(400, 'invalid_request', `${key}: ${error}.`);
    }
    // Port collisions: the agent and GUI ports must differ.
    if (key === 'AGENT_PORT' && Number(value) === Number(current.GUI_PORT || config.GUI_PORT)) {
      throw new SettingsError(400, 'invalid_request', 'AGENT_PORT must differ from GUI_PORT.');
    }
    if (key === 'GUI_PORT' && Number(value) === Number(current.AGENT_PORT || config.AGENT_PORT)) {
      throw new SettingsError(400, 'invalid_request', 'GUI_PORT must differ from AGENT_PORT.');
    }
    if (current[key] !== value) changes[key] = value;
  }
  if (Object.keys(changes).length === 0) {
    return { updated: {}, restart_required: { gui: false, agent: false, interface: false }, applied: [], apply_failed: [] };
  }
  const backup = writeConfig(config, changes);
  const restartRequired = { gui: false, agent: false, interface: false };
  for (const key of Object.keys(changes)) {
    const scope = EDITABLE[key].restart;
    if (scope === 'gui' || scope === 'agent+gui') restartRequired.gui = true;
    if (scope === 'agent+gui') restartRequired.agent = true;
    if (scope === 'interface') restartRequired.interface = true;
  }
  const applied = [];
  const failed = [];
  if (Object.prototype.hasOwnProperty.call(changes, 'IP_FORWARDING')) {
    const result = await applyIpForwarding(config, changes.IP_FORWARDING);
    applied.push(...result.applied);
    failed.push(...result.failed);
  }
  return { updated: changes, restart_required: restartRequired, applied, apply_failed: failed, backup };
}

// scheduleRestart(): restart the GUI backend and the agent via
// systemd, delayed so this response is sent first — the agent is
// restarting itself, so a synchronous restart would kill the
// request mid-flight. In the test mocks systemctl only logs.
function scheduleRestart() {
  setTimeout(() => {
    execFile('systemctl', ['restart', 'wireguard-gui', 'wireguard-agent'], { timeout: 30000 }, () => {});
  }, 500);
  return { restart_scheduled: true, services: ['wireguard-gui', 'wireguard-agent'] };
}

module.exports = { EDITABLE, NOT_EDITABLE, SettingsError, readCurrent, updateSettings, scheduleRestart, applyIpForwarding };
