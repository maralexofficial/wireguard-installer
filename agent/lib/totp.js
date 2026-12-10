'use strict';
// agent/lib/totp.js - two-factor authentication (TOTP, RFC 6238).
//
// TOTP via authenticator app (0.2.13, Alex 2026-12-10): optional
// per user by default, with a superadmin policy setting to make it
// mandatory — for all users, or per role (see twofaPolicy below).
//
//   TOTP: SHA1, 30-second step, 6 digits, ±1 step window for clock
//   skew. Dependency-free: HMAC-SHA1 from Node's stdlib crypto.
//   The QR code is rendered by the frontend (the `qrcode`
//   dependency already there for client profiles); the agent only
//   returns the otpauth:// URL and the manual key.
//   Backup codes: 10 codes, 8 digits each, shown once, stored as
//   SHA-256 hashes (like the reset-token hash), single use — a
//   used code is deleted, regenerating replaces all of them.
//
// Secret storage: the TOTP secret is credential material the
// agent must USE (to verify codes), so it cannot be hashed like
// a password. It is stored AES-256-GCM-encrypted in users.db
// (totp_secret), with the 32-byte key in <base>/totp-key (mode
// 600, created on first use, never logged). A users.db copy or
// backup alone yields no usable secret; losing the key file
// locks 2FA out (fail closed) and the CLI reset
// (`wireguard user 2fa reset <username>`) is the recovery.
// The key file is never overwritten once it exists: a file with
// the wrong length fails closed instead of silently orphaning
// every stored secret.
//
// Pending state is in-memory only (like the login rate limit):
//   pending logins — a password-verified login waiting for the
//     second factor (or for a forced setup): a random token,
//     5-minute TTL, single use. The token alone proves nothing
//     (the code is still required); it only says "this browser
//     just proved the password".
//   pending setups — a generated secret waiting for confirmation:
//     10-minute TTL, one per username. An unconfirmed secret is
//     never written to the database.
// Failed TOTP codes are rate-limited per username, same limits
// as failed logins (5 per 10 minutes -> 429) — a 6-digit code
// must not be brute-forceable.
//
// No secret, code or backup code is ever logged, audited or
// returned except the one-time displays (the setup secret + QR,
// the backup codes after activation) — those go only to the
// authenticated session that just proved the password.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const settings = require('./settings');

const TOTP_STEP_S = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW = 1;
const BACKUP_CODE_COUNT = 10;
const PENDING_LOGIN_TTL_MS = 5 * 60 * 1000;
const PENDING_SETUP_TTL_MS = 10 * 60 * 1000;
const TOTP_MAX_FAILURES = 5;
const TOTP_WINDOW_MS = 10 * 60 * 1000;
const TOTP_KEY_FILE = 'totp-key';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/=+$/, '').replace(/[\s-]/g, '');
  if (!clean) throw new Error('Invalid base32 secret.');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('Invalid base32 secret.');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

// generateSecret(): a fresh 20-byte secret (160 bits, the
// RFC 4226 recommendation), base32 without padding — the form
// authenticator apps expect in the otpauth:// URL.
function generateSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function hotp(secretBytes, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', secretBytes).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(code % (10 ** TOTP_DIGITS)).padStart(TOTP_DIGITS, '0');
}

// totpCode(secret, nowMs): the code for one moment (test helper +
// the verification proof). nowMs defaults to now.
function totpCode(secret, nowMs) {
  const step = Math.floor((nowMs === undefined ? Date.now() : nowMs) / (TOTP_STEP_S * 1000));
  return hotp(base32Decode(secret), step);
}

// verifyTotp(secret, code, nowMs): true when the code matches the
// current step or one step either side (clock skew). A malformed
// secret or a non-6-digit code is simply false — never an error,
// never a log line with the code in it.
function verifyTotp(secret, code, nowMs) {
  if (!/^\d{6}$/.test(String(code || ''))) return false;
  let bytes;
  try {
    bytes = base32Decode(secret);
  } catch (e) {
    return false;
  }
  const now = nowMs === undefined ? Date.now() : nowMs;
  const step = Math.floor(now / (TOTP_STEP_S * 1000));
  for (let d = -TOTP_WINDOW; d <= TOTP_WINDOW; d += 1) {
    const expected = hotp(bytes, step + d);
    const a = Buffer.from(String(code), 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  return false;
}

function otpauthUrl(issuer, username, secret) {
  const label = `${issuer}:${username}`;
  return `otpauth://totp/${encodeURIComponent(label)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

function issuerName(config) {
  const current = settings.readCurrent(config);
  const title = (current.APP_TITLE || '').trim();
  return title || 'WireGuard Installer';
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

// generateBackupCodes(): 10 codes, 8 digits each, displayed as
// XXXX-XXXX. Returns { plain, hashes } — the plain codes are
// shown ONCE to the user; only the hashes are stored.
function generateBackupCodes() {
  const plain = [];
  const hashes = [];
  for (let i = 0; i < BACKUP_CODE_COUNT; i += 1) {
    const digits = String(crypto.randomInt(0, 100000000)).padStart(8, '0');
    plain.push(`${digits.slice(0, 4)}-${digits.slice(4)}`);
    hashes.push(sha256Hex(digits));
  }
  return { plain, hashes };
}

// normalizeBackupCode(code): digits only — the user may type the
// code with or without the dash.
function normalizeBackupCode(code) {
  return String(code || '').replace(/[^0-9]/g, '');
}

function backupCodeHash(code) {
  const digits = normalizeBackupCode(code);
  if (!/^\d{8}$/.test(digits)) return null;
  return sha256Hex(digits);
}

// --- secret encryption (AES-256-GCM, key file) ---------------------------

function totpKeyPath(config) {
  return path.join(config.BASE, TOTP_KEY_FILE);
}

// getTotpKey(config): the 32-byte key, creating <base>/totp-key
// (mode 600) on first use. A file with the wrong length is a
// hard error — overwriting it would orphan every stored secret.
function getTotpKey(config) {
  const file = totpKeyPath(config);
  let raw = null;
  try {
    raw = fs.readFileSync(file);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (raw) {
    if (raw.length !== 32) throw new Error('Invalid TOTP key file (expected 32 bytes).');
    return raw;
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, key, { mode: 0o600 });
  return key;
}

// encryptSecret(config, secret): AES-256-GCM, format
// totp-v1$<iv hex>$<ciphertext hex>$<tag hex>. Throws when the
// key cannot be created/read — the caller turns that into a 500.
function encryptSecret(config, secret) {
  const key = getTotpKey(config);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return `totp-v1$${iv.toString('hex')}$${ct.toString('hex')}$${cipher.getAuthTag().toString('hex')}`;
}

// decryptSecret(config, value): the plaintext secret, or null
// when the value is malformed, the key is missing/corrupt, or
// the tag does not verify. Fail closed, never throw.
function decryptSecret(config, value) {
  const parts = String(value || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'totp-v1') return null;
  try {
    const key = getTotpKey(config);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[1], 'hex'));
    decipher.setAuthTag(Buffer.from(parts[3], 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(parts[2], 'hex')), decipher.final()]).toString('utf8');
  } catch (e) {
    return null;
  }
}

// --- policy (read fresh from installer.conf, no restart) ---------------

const POLICY_MODES = ['optional', 'required-all', 'required-roles'];

// twofaPolicy(config): { mode, roles } from TWOFA_POLICY /
// TWOFA_REQUIRED_ROLES. Unknown mode values fall back to
// 'optional' (fail open to the previous behaviour, never to a
// surprise lockout); role names are validated on save.
function twofaPolicy(config) {
  const current = settings.readCurrent(config);
  const mode = POLICY_MODES.includes(current.TWOFA_POLICY) ? current.TWOFA_POLICY : 'optional';
  const roles = (current.TWOFA_REQUIRED_ROLES || '').split(',').map((s) => s.trim()).filter(Boolean);
  return { mode, roles };
}

// twofaRequiredForUser(config, user): does the policy require 2FA
// for this user right now? Read fresh on every call — a policy
// change takes effect immediately, without an agent restart.
function twofaRequiredForUser(config, user) {
  const { mode, roles } = twofaPolicy(config);
  if (mode === 'required-all') return true;
  if (mode === 'required-roles') return roles.includes(user.role);
  return false;
}

// --- pending logins (in-memory, like the login rate limit) -------------

const PENDING_LOGINS = new Map();

function createPendingLogin(username) {
  const token = crypto.randomBytes(32).toString('hex');
  PENDING_LOGINS.set(token, { username, expiresAt: Date.now() + PENDING_LOGIN_TTL_MS });
  return { token, username };
}

function getPendingLogin(token) {
  if (typeof token !== 'string') return null;
  const entry = PENDING_LOGINS.get(token);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    PENDING_LOGINS.delete(token);
    return null;
  }
  return entry;
}

function consumePendingLogin(token) {
  PENDING_LOGINS.delete(token);
}

// --- pending setups (in-memory, never in the database) ------------------

const PENDING_SETUPS = new Map();

function createPendingSetup(username, secret) {
  PENDING_SETUPS.set(username, { secret, expiresAt: Date.now() + PENDING_SETUP_TTL_MS });
}

function getPendingSetup(username) {
  const entry = PENDING_SETUPS.get(username);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    PENDING_SETUPS.delete(username);
    return null;
  }
  return entry;
}

function clearPendingSetup(username) {
  PENDING_SETUPS.delete(username);
}

// --- TOTP failure rate limit (per username, in-memory) -------------------

const TOTP_FAILURES = new Map();

function totpAllowed(username) {
  const now = Date.now();
  const attempts = (TOTP_FAILURES.get(username) || []).filter((t) => now - t < TOTP_WINDOW_MS);
  TOTP_FAILURES.set(username, attempts);
  return attempts.length < TOTP_MAX_FAILURES;
}

function recordTotpFailure(username) {
  const attempts = TOTP_FAILURES.get(username) || [];
  attempts.push(Date.now());
  TOTP_FAILURES.set(username, attempts);
}

module.exports = {
  TOTP_STEP_S,
  TOTP_DIGITS,
  TOTP_WINDOW,
  BACKUP_CODE_COUNT,
  PENDING_LOGIN_TTL_MS,
  PENDING_SETUP_TTL_MS,
  TOTP_MAX_FAILURES,
  TOTP_WINDOW_MS,
  generateSecret,
  base32Encode,
  base32Decode,
  hotp,
  totpCode,
  verifyTotp,
  otpauthUrl,
  issuerName,
  sha256Hex,
  generateBackupCodes,
  normalizeBackupCode,
  backupCodeHash,
  totpKeyPath,
  getTotpKey,
  encryptSecret,
  decryptSecret,
  POLICY_MODES,
  twofaPolicy,
  twofaRequiredForUser,
  createPendingLogin,
  getPendingLogin,
  consumePendingLogin,
  createPendingSetup,
  getPendingSetup,
  clearPendingSetup,
  totpAllowed,
  recordTotpFailure,
};
