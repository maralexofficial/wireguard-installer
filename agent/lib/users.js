'use strict';
// agent/lib/users.js - user accounts and password resets.
// Users live in <base>/users.db, a SEPARATE database from the
// client registry (files). Peers and users are strictly
// separate: creating a WireGuard peer never creates a login, and
// deleting a user never touches a peer.
//
// Passwords are hashed with scrypt (Node stdlib crypto, no extra
// dependency): random 16-byte salt, N=16384, r=8, p=1, 64-byte key.
// Stored format: scrypt$16384$8$1$<salt hex>$<key hex>.
// Passwords are never stored or logged in plaintext.
//
// Identity: there is NO server-side session store. Authentication
// works with short-lived, HMAC-signed identity tokens (see
// lib/identity.js): Express signs {uid, username, role, iat, exp}
// with the shared secret, and the agent verifies the signature
// itself, then re-loads the user and permissions from users.db.
// The role inside the token is never trusted for enforcement —
// the database decides. Revocation works two ways: tokens expire
// after 15 minutes, and a password change sets password_changed_at,
// which invalidates every token issued before it. There is no
// logout endpoint: Express simply discards the token client-side.
//
// Password reset: a one-time reset token (hash + 1-hour expiry in
// the users table). The token is issued either by the operator
// (`wireguard user reset-password`, handed to the user out of band) or by
// e-mail (forgot-password request, see agent/lib/mail.js): the
// token itself is the same, single-use mechanism in both cases.
// E-mail is REQUIRED for every user (schema: NOT NULL UNIQUE),
// because a password reset without an e-mail address to send it
// to is pointless. There is no way to create a user without one,
// and an e-mail can never be cleared again — only changed to
// another valid, unused address.
//
// All database access goes through the `sqlite3` CLI (execFile, no
// shell), the same pattern as lib/audit.js. The users database is
// created on first use (ensureUsersDb), which also seeds the
// role_permissions table from lib/permissions.js.
const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ROLE_PERMISSIONS, ROLES, ROLE_DESCRIPTIONS, PERMISSIONS } = require('./permissions');
const totp = require('./totp');

const IDENTITY_TTL_MS = 15 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 8;

const USERS_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  password_changed_at TEXT,
  reset_token_hash TEXT,
  reset_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT,
  -- first_login_skipped is legacy (0.2.11): the confirmed skip
  -- of the old forced first-login change is gone, so nothing
  -- writes this column anymore. It stays in the schema so
  -- existing users.db files need no migration.
  first_login_skipped INTEGER NOT NULL DEFAULT 0,
  is_master INTEGER NOT NULL DEFAULT 0,
  -- Per-user language + theme (0.2.16): '' means "use the app
  -- default" (APP_LANGUAGE / APP_THEME in installer.conf);
  -- otherwise de/en/ru and light/dark/auto. Stored with the
  -- user row, not in the browser — a user reads the GUI in
  -- their language on every device.
  language TEXT NOT NULL DEFAULT '',
  theme TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS roles (
  name TEXT PRIMARY KEY,
  description TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS role_permissions (
  role TEXT NOT NULL,
  permission TEXT NOT NULL,
  PRIMARY KEY (role, permission)
);
-- Two-factor authentication (0.2.13): the encrypted TOTP
-- secret lives on the user row (totp_secret, AES-256-GCM, see
-- lib/totp.js); backup codes live here as SHA-256 hashes only,
-- one row per code, deleted on use (single use) and replaced
-- wholesale on regenerate.
CREATE TABLE IF NOT EXISTS totp_backup_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  code_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

function sqlEscape(value) {
  return String(value).replace(/'/g, "''");
}

function sqlite3(dbPath, sql) {
  return new Promise((resolve, reject) => {
    execFile('sqlite3', ['-noheader', '-list', dbPath, sql], { timeout: 10000 }, (err, stdout) => {
      if (err) return reject(new Error(`sqlite3 failed: ${err.message}`));
      resolve(stdout || '');
    });
  });
}

function nowIso() {
  return new Date().toISOString();
}

function dbDate(date) {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

// migrateUsersSchema(config): bring an EXISTING users.db up to the
// current schema. CREATE TABLE IF NOT EXISTS never touches a table
// that already exists, so a database created by an older version
// (e.g. the live 0.1.0 users.db on node1, created 2026-12-09) keeps
// its old columns forever unless something migrates it — that is
// what this does, idempotently, on every ensureUsersDb call:
//   - add the is_master column when it is missing (0.2.5);
//   - backfill the master flag: when no master exists yet, the
//     OLDEST superadmin (lowest id) becomes the master. The choice
//     is by role, not by username — the master username is
//     renamable (0.2.5) and the id is 1 by AUTOINCREMENT, never 0.
//     When several superadmins somehow exist, only the oldest is
//     marked; the others stay superadmin but are NOT master (and
//     no new superadmin can be created — see createUser).
// Future columns go here the same way: PRAGMA check, ALTER TABLE,
// backfill. Never drop or rewrite data.
async function migrateUsersSchema(config) {
  const dbPath = usersDbPath(config);
  const info = await sqlite3(dbPath, 'PRAGMA table_info(users);');
  const hasMaster = info.split('\n').some((line) => line.split('|')[1] === 'is_master');
  if (!hasMaster) {
    await sqlite3(dbPath, 'ALTER TABLE users ADD COLUMN is_master INTEGER NOT NULL DEFAULT 0;');
  }
  // Two-factor authentication (0.2.13): the encrypted TOTP
  // secret + enabled flag + enabled timestamp. Same pattern as
  // is_master above: add when missing, never touch existing data.
  const columns = info.split('\n').map((line) => line.split('|')[1]);
  if (!columns.includes('totp_secret')) {
    await sqlite3(dbPath, 'ALTER TABLE users ADD COLUMN totp_secret TEXT;');
  }
  if (!columns.includes('totp_enabled')) {
    await sqlite3(dbPath, 'ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0;');
  }
  if (!columns.includes('totp_enabled_at')) {
    await sqlite3(dbPath, 'ALTER TABLE users ADD COLUMN totp_enabled_at TEXT;');
  }
  // Per-user language + theme (0.2.16): '' means "app default".
  // Same pattern: add when missing, never touch existing data
  // (existing rows keep '' = the app default, so nothing changes
  // for them until they pick their own language/theme).
  if (!columns.includes('language')) {
    await sqlite3(dbPath, "ALTER TABLE users ADD COLUMN language TEXT NOT NULL DEFAULT '';")
  }
  if (!columns.includes('theme')) {
    await sqlite3(dbPath, "ALTER TABLE users ADD COLUMN theme TEXT NOT NULL DEFAULT '';");
  }
  const masters = await sqlite3(dbPath, 'SELECT COUNT(*) FROM users WHERE is_master = 1;');
  if ((Number.parseInt(masters.trim(), 10) || 0) === 0) {
    await sqlite3(dbPath,
      'UPDATE users SET is_master = 1 WHERE id = (SELECT MIN(id) FROM users WHERE role = \'superadmin\');');
  }
}

// ensureUsersDb(config): create users.db + schema + seed the
// roles table and the permission matrix. Idempotent. Sets mode 600
// on the file. Roles are DATA: the four standard roles are seeded
// here, custom roles are added with createRole() (CLI/GUI) and
// survive — only role_permissions rows for roles that are not
// registered in the roles table are cleaned up (that is how the
// retired role names admin/viewer disappear from old dev
// databases; there is no production database to migrate).
async function ensureUsersDb(config) {
  const dbPath = usersDbPath(config);
  await sqlite3(dbPath, USERS_SCHEMA);
  await migrateUsersSchema(config);
  for (const role of ROLES) {
    await sqlite3(dbPath,
      `INSERT OR IGNORE INTO roles (name, description) VALUES ('${sqlEscape(role)}', '${sqlEscape(ROLE_DESCRIPTIONS[role] || '')}');`);
  }
  for (const role of ROLES) {
    for (const permission of ROLE_PERMISSIONS[role]) {
      await sqlite3(dbPath,
        `INSERT OR IGNORE INTO role_permissions (role, permission) VALUES ('${sqlEscape(role)}', '${sqlEscape(permission)}');`);
    }
  }
  // Drop permission rows for roles nobody registered: a role that
  // is not in the roles table grants nothing.
  await sqlite3(dbPath,
    `DELETE FROM role_permissions WHERE role NOT IN (SELECT name FROM roles);`);
  try { fs.chmodSync(dbPath, 0o600); } catch (e) { /* best effort */ }
  return dbPath;
}

// ensureUsersDbOnce(config): the schema migration, run at most
// once per agent process (0.2.14 — the 0.2.13 lockout, see
// server.js). ensureUsersDb is idempotent but expensive (dozens
// of sqlite3 spawns: schema + migration + role/permission seeds),
// and getUserById runs on EVERY agent request that carries an
// identity token, so the read paths must not pay for a full
// ensure on every call. The promise is shared: a success is
// cached for the life of the process; a failure clears the
// cache, so the next caller retries — a transient failure
// (locked database, slow disk) heals without a restart.
// Note the limit: this is a safety net for a failed or skipped
// startup migration, not a per-read migration. A database
// replaced under a RUNNING agent (e.g. an old backup restored
// by hand) is not re-migrated until the agent restarts —
// restoring a database without restarting the agent is an
// operator error, and the startup migration is the primary fix.
let usersDbEnsured = null;
async function ensureUsersDbOnce(config) {
  if (!usersDbEnsured) {
    usersDbEnsured = ensureUsersDb(config).catch((err) => {
      usersDbEnsured = null;
      throw err;
    });
  }
  return usersDbEnsured;
}

// listRoles(config): registered roles (standard + custom), with
// their descriptions. A role is known exactly when it is here.
async function listRoles(config) {
  const dbPath = usersDbPath(config);
  if (!fs.existsSync(dbPath)) return [];
  const out = await sqlite3(dbPath, 'SELECT name, description FROM roles ORDER BY name;');
  return out.trim().split('\n').filter(Boolean).map((line) => {
    const f = line.split('|');
    return { name: f[0], description: f[1] || '' };
  });
}

async function roleExists(config, role) {
  const roles = await listRoles(config);
  return roles.some((r) => r.name === role);
}

// createRole(config, role, permissions, description): register a
// NEW role as data — no code change. Permissions must come from
// the canonical list (PERMISSIONS); the wildcard '*' is allowed
// only for a role the operator explicitly creates that way.
// Throws on an invalid name, an unknown permission, or a role
// that already exists.
async function createRole(config, role, permissions, description) {
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(role)) {
    throw new Error('Invalid role name (letters, digits, hyphen, underscore, 1-32 chars).');
  }
  const perms = [...new Set(permissions || [])];
  for (const p of perms) {
    if (p !== '*' && !PERMISSIONS.includes(p)) {
      throw new Error(`Unknown permission: ${p} (expected one of: ${PERMISSIONS.join(', ')} or *).`);
    }
  }
  await ensureUsersDb(config);
  if (await roleExists(config, role)) {
    throw new Error(`Role already exists: ${role}`);
  }
  await sqlite3(usersDbPath(config),
    `INSERT INTO roles (name, description) VALUES ('${sqlEscape(role)}', '${sqlEscape(description || '')}');`);
  for (const p of perms) {
    await sqlite3(usersDbPath(config),
      `INSERT INTO role_permissions (role, permission) VALUES ('${sqlEscape(role)}', '${sqlEscape(p)}');`);
  }
  return { role, permissions: perms };
}

// validateEmail(email): REQUIRED. A missing, empty or malformed
// address throws; otherwise the normalised value (trimmed,
// lower-cased — so uniqueness is case-insensitive, because the
// stored value is always lower-case). There is no "no e-mail"
// case any more: every user has one.
function validateEmail(email) {
  if (email === null || email === undefined || String(email).trim() === '') {
    throw new Error('E-mail address is required.');
  }
  const value = String(email).trim().toLowerCase();
  if (value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    throw new Error('Invalid e-mail address.');
  }
  return value;
}

function validateDisplayName(displayName) {
  if (displayName === null || displayName === undefined || String(displayName).trim() === '') return null;
  const value = String(displayName).trim();
  if (value.length > 64 || /[\r\n\t]/.test(value)) {
    throw new Error('Invalid display name (1-64 characters, no line breaks).');
  }
  return value;
}

// validateUserLanguage / validateUserTheme (0.2.16): the
// per-user preferences. '' means "use the app default"
// (APP_LANGUAGE / APP_THEME in installer.conf); anything else
// must be one of the allowlisted values. Anything else is
// rejected — never stored raw.
const USER_LANGUAGES = ['', 'de', 'en', 'ru'];
const USER_THEMES = ['', 'light', 'dark', 'auto'];
function validateUserLanguage(value) {
  if (value === null || value === undefined) return '';
  const v = String(value);
  if (!USER_LANGUAGES.includes(v)) {
    throw new Error('Invalid language (expected empty, de, en or ru).');
  }
  return v;
}
function validateUserTheme(value) {
  if (value === null || value === undefined) return '';
  const v = String(value);
  if (!USER_THEMES.includes(v)) {
    throw new Error('Invalid theme (expected empty, light, dark or auto).');
  }
  return v;
}

function usersDbPath(config) {
  return path.join(config.BASE, 'users.db');
}

// --- password hashing (scrypt, stdlib only) -------------------------------

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('hex')}$${key.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number.parseInt(parts[1], 10);
  const r = Number.parseInt(parts[2], 10);
  const p = Number.parseInt(parts[3], 10);
  const salt = Buffer.from(parts[4], 'hex');
  const expected = Buffer.from(parts[5], 'hex');
  if (!salt.length || !expected.length) return false;
  let actual;
  try {
    actual = crypto.scryptSync(password, salt, expected.length, { N, r, p });
  } catch (e) {
    return false;
  }
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

// --- users -----------------------------------------------------------------

const USER_COLUMNS = 'id, username, password_hash, role, must_change_password, password_changed_at, reset_token_hash, reset_expires_at, created_at, email, display_name, last_login_at, first_login_skipped, is_master, totp_secret, totp_enabled, totp_enabled_at, language, theme';

async function getUser(config, username) {
  const dbPath = usersDbPath(config);
  if (!fs.existsSync(dbPath)) return null;
  // Safety net (0.2.14): migrate an old database before reading
  // it — a read must never fail with "no such column" on a
  // database an older version created. The file-exists guard
  // above keeps the read semantics: a missing database is still
  // "no user", never an implicit create.
  await ensureUsersDbOnce(config);
  const out = await sqlite3(dbPath,
    `SELECT ${USER_COLUMNS} FROM users WHERE username = '${sqlEscape(username)}';`);
  const line = out.trim().split('\n')[0];
  if (!line) return null;
  return rowToUser(line);
}

function rowToUser(line) {
  const f = line.split('|');
  return {
    id: Number(f[0]), username: f[1], password_hash: f[2], role: f[3],
    must_change_password: f[4] === '1',
    password_changed_at: f[5] || null,
    reset_token_hash: f[6] || null, reset_expires_at: f[7] || null,
    created_at: f[8],
    email: f[9] || null, display_name: f[10] || null,
    last_login_at: f[11] || null,
    first_login_skipped: f[12] === '1',
    is_master: f[13] === '1',
    totp_secret: f[14] || null,
    totp_enabled: f[15] === '1',
    totp_enabled_at: f[16] || null,
    // Per-user preferences (0.2.16): '' = app default.
    language: f[17] || '',
    theme: f[18] || '',
  };
}

// getUserById(config, id): the lookup the agent does for every
// identity token — the database, not the token, decides who the
// user is and which role they have right now.
async function getUserById(config, id) {
  const dbPath = usersDbPath(config);
  if (!fs.existsSync(dbPath)) return null;
  await ensureUsersDbOnce(config);
  const out = await sqlite3(dbPath,
    `SELECT ${USER_COLUMNS} FROM users WHERE id = ${Number(id)};`);
  const line = out.trim().split('\n')[0];
  if (!line) return null;
  return rowToUser(line);
}

// getUserByEmail(config, email): lookup by e-mail address,
// case-insensitive (stored values are lower-cased by
// validateEmail). Used by the forgot-password-by-e-mail flow.
// Returns null when nobody has that address.
async function getUserByEmail(config, email) {
  const dbPath = usersDbPath(config);
  if (!fs.existsSync(dbPath)) return null;
  await ensureUsersDbOnce(config);
  const value = String(email || '').trim().toLowerCase();
  if (!value) return null;
  const out = await sqlite3(dbPath,
    `SELECT ${USER_COLUMNS} FROM users WHERE email = '${sqlEscape(value)}';`);
  const line = out.trim().split('\n')[0];
  if (!line) return null;
  return rowToUser(line);
}

async function listUsers(config) {
  const dbPath = usersDbPath(config);
  if (!fs.existsSync(dbPath)) return [];
  await ensureUsersDbOnce(config);
  const out = await sqlite3(dbPath,
    `SELECT username, role, must_change_password, created_at, last_login_at, email, display_name, is_master FROM users ORDER BY username;`);
  return out.trim().split('\n').filter(Boolean).map((line) => {
    const f = line.split('|');
    return { username: f[0], role: f[1], must_change_password: f[2] === '1', created_at: f[3], last_login_at: f[4] || null, email: f[5] || null, display_name: f[6] || null, is_master: f[7] === '1' };
  });
}

async function countUsers(config) {
  const dbPath = usersDbPath(config);
  if (!fs.existsSync(dbPath)) return 0;
  await ensureUsersDbOnce(config);
  const out = await sqlite3(dbPath, 'SELECT COUNT(*) FROM users;');
  return Number.parseInt(out.trim(), 10) || 0;
}

// generatePassword(): a strong random password (0.2.11): 12 bytes
// from the CSPRNG, base64url-encoded = 16 characters from a safe
// alphabet (letters, digits, '-' and '_', no characters that need
// shell quoting). Used for the generated `create` password and
// for the initial superadmin password — never a default password.
function generatePassword() {
  return crypto.randomBytes(12).toString('base64url');
}

// createUser(config, username, role, password, opts): creates a
// user. Returns { username, role, generatedPassword } — the
// password is returned only when it was generated (never stored
// in plaintext). Throws on duplicate username, unknown role, or
// short password. The role must be registered in the roles table
// (standard roles are seeded; custom roles are added with
// createRole) — the check is against the database, not a
// hard-coded list, so a new role never needs a code change.
// opts: { email, display_name } — the e-mail is REQUIRED and must
// be unique (case-insensitive); display_name is optional.
async function createUser(config, username, role, password, opts) {
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(username)) {
    throw new Error('Invalid username (letters, digits, hyphen, underscore, 1-32 chars).');
  }
  const email = validateEmail(opts && opts.email !== undefined ? opts.email : null);
  const displayName = validateDisplayName(opts && opts.display_name !== undefined ? opts.display_name : null);
  let generatedPassword = null;
  let plain = password;
  if (!plain) {
    plain = generatePassword();
    generatedPassword = plain;
  }
  if (plain.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  await ensureUsersDb(config);
  if (!await roleExists(config, role)) {
    const known = (await listRoles(config)).map((r) => r.name);
    throw new Error(`Unknown role: ${role} (expected one of: ${known.join(', ')}).`);
  }
  // There can be only ONE superadmin (Alex, 2026-12-10): the master
  // user. Creating a second superadmin is refused — the role is
  // handed out exactly once, by ensureSuperadmin.
  if (role === 'superadmin') {
    const superadmins = await sqlite3(usersDbPath(config),
      `SELECT COUNT(*) FROM users WHERE role = 'superadmin';`);
    if ((Number.parseInt(superadmins.trim(), 10) || 0) > 0) {
      throw new Error('A superadmin already exists — there can be only one superadmin.');
    }
  }
  if (await getUser(config, username)) {
    throw new Error(`User already exists: ${username}`);
  }
  const clash = await sqlite3(usersDbPath(config),
    `SELECT username FROM users WHERE email = '${sqlEscape(email)}';`);
  if (clash.trim()) throw new Error(`E-mail address already in use: ${email}`);
  const hash = hashPassword(plain);
  const now = dbDate(new Date());
  await sqlite3(usersDbPath(config),
    `INSERT INTO users (username, password_hash, role, must_change_password, created_at, updated_at, email, display_name) VALUES ('${sqlEscape(username)}', '${sqlEscape(hash)}', '${sqlEscape(role)}', 0, '${now}', '${now}', '${sqlEscape(email)}', ${displayName ? `'${sqlEscape(displayName)}'` : 'NULL'});`);
  return { username, role, generatedPassword };
}

async function deleteUser(config, username) {
  await ensureUsersDb(config);
  const user = await getUser(config, username);
  if (!user) throw new Error(`User not found: ${username}`);
  // The master user cannot be deleted by ANYONE — not by another
  // superadmin, not by a manager, not even by the master himself
  // (self-delete is refused separately by the caller). This is a
  // data rule, not a GUI permission: it holds on the CLI too.
  if (user.is_master) {
    throw new Error('The master user cannot be deleted.');
  }
  // Never delete the last superadmin: the system must keep an admin.
  const out = await sqlite3(usersDbPath(config),
    `SELECT COUNT(*) FROM users WHERE role = 'superadmin';`);
  const superadmins = Number.parseInt(out.trim(), 10) || 0;
  if (user.role === 'superadmin' && superadmins <= 1) {
    throw new Error('Cannot delete the last superadmin.');
  }
  await sqlite3(usersDbPath(config),
    `DELETE FROM users WHERE username = '${sqlEscape(username)}';`);
  return { deleted: username };
}

// updateUserRole(config, username, role, actorUsername): change a
// user's role. Guards: nobody changes their own role (that could
// lock the operator out or escalate silently), the master user's
// role is LOCKED (no demote, no change, by anyone — the master is
// the one superadmin), a second superadmin can never be created
// by role change, and the last superadmin cannot be demoted.
async function updateUserRole(config, username, role, actorUsername) {
  await ensureUsersDb(config);
  if (!await roleExists(config, role)) {
    const known = (await listRoles(config)).map((r) => r.name);
    throw new Error(`Unknown role: ${role} (expected one of: ${known.join(', ')}).`);
  }
  const user = await getUser(config, username);
  if (!user) throw new Error(`User not found: ${username}`);
  if (actorUsername && actorUsername === username) {
    throw new Error('You cannot change your own role.');
  }
  if (user.is_master) {
    throw new Error('The master user role cannot be changed.');
  }
  if (role === 'superadmin') {
    const out = await sqlite3(usersDbPath(config),
      `SELECT COUNT(*) FROM users WHERE role = 'superadmin';`);
    const superadmins = Number.parseInt(out.trim(), 10) || 0;
    if (superadmins > 0) {
      throw new Error('A superadmin already exists — there can be only one superadmin.');
    }
  }
  if (user.role === 'superadmin' && role !== 'superadmin') {
    const out = await sqlite3(usersDbPath(config),
      `SELECT COUNT(*) FROM users WHERE role = 'superadmin';`);
    const superadmins = Number.parseInt(out.trim(), 10) || 0;
    if (superadmins <= 1) {
      throw new Error('Cannot demote the last superadmin.');
    }
  }
  const now = dbDate(new Date());
  await sqlite3(usersDbPath(config),
    `UPDATE users SET role = '${sqlEscape(role)}', updated_at = '${now}' WHERE username = '${sqlEscape(username)}';`);
  return { username, role };
}

// updateUserProfile(config, username, { email, display_name, language, theme }, actorUsername):
// change a user's e-mail, display name and/or per-user
// preferences (0.2.16: language, theme). At least one field
// must be given; a field that is not given is left alone. An
// e-mail can NEVER be cleared (empty means "missing", and every
// user must have one) — it can only be changed to another valid,
// unused address. E-mail format is validated and must be unique
// across users. The master user can only be changed by the master
// himself: when actorUsername is given and differs from the
// target, editing the master is refused (the /users route passes
// the acting admin; the /account routes pass the identity user,
// which IS the target there). A missing actorUsername means the
// root CLI operator, which bypasses GUI permissions by design.
// Ownership is otherwise enforced by the caller: the agent's
// /account routes pass the identity username (own account only),
// the /users route requires users:update (manager / superadmin).
// The CLI runs as root and bypasses GUI permissions by design.
async function updateUserProfile(config, username, fields, actorUsername) {
  const hasEmail = fields && fields.email !== undefined;
  const hasName = fields && fields.display_name !== undefined;
  const hasLanguage = fields && fields.language !== undefined;
  const hasTheme = fields && fields.theme !== undefined;
  if (!hasEmail && !hasName && !hasLanguage && !hasTheme) {
    throw new Error('Nothing to update (expected email, display_name, language and/or theme).');
  }
  const email = hasEmail ? validateEmail(fields.email) : undefined;
  const displayName = hasName ? validateDisplayName(fields.display_name) : undefined;
  const language = hasLanguage ? validateUserLanguage(fields.language) : undefined;
  const theme = hasTheme ? validateUserTheme(fields.theme) : undefined;
  await ensureUsersDb(config);
  const user = await getUser(config, username);
  if (!user) throw new Error(`User not found: ${username}`);
  if (user.is_master && actorUsername && actorUsername !== username) {
    throw new Error('The master user can only be changed by the master user.');
  }
  if (email) {
    const clash = await sqlite3(usersDbPath(config),
      `SELECT username FROM users WHERE email = '${sqlEscape(email)}' AND username <> '${sqlEscape(username)}';`);
    if (clash.trim()) throw new Error(`E-mail address already in use: ${email}`);
  }
  const sets = [];
  if (hasEmail) sets.push(`email = '${sqlEscape(email)}'`);
  if (hasName) sets.push(`display_name = ${displayName ? `'${sqlEscape(displayName)}'` : 'NULL'}`);
  if (hasLanguage) sets.push(`language = '${sqlEscape(language)}'`);
  if (hasTheme) sets.push(`theme = '${sqlEscape(theme)}'`);
  const now = dbDate(new Date());
  sets.push(`updated_at = '${now}'`);
  await sqlite3(usersDbPath(config),
    `UPDATE users SET ${sets.join(', ')} WHERE username = '${sqlEscape(username)}';`);
  const updated = await getUser(config, username);
  return { username: updated.username, email: updated.email, display_name: updated.display_name, language: updated.language, theme: updated.theme };
}

// renameUser(config, username, newUsername, actorUsername): change
// a user's USERNAME. Own account only: the caller must be the user
// themselves (the /account route passes the identity username;
// anyone else gets refused). The new name follows the SAME rules
// createUser uses (letters, digits, hyphen, underscore, 1-32
// chars) and must be unused. Renaming to the current name is a
// no-op success. The master user CAN be renamed — by himself, on
// his own account page; the is_master flag follows the row, never
// the name, so the immunity survives a rename. Other sessions of
// the renamed user keep working only until their next agent call:
// identity tokens are bound to the username, so a token signed
// for the old name is rejected after the rename (fail-closed);
// the caller re-issues the session cookie, exactly like the
// e-mail change does.
async function renameUser(config, username, newUsername, actorUsername) {
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(newUsername)) {
    throw new Error('Invalid username (letters, digits, hyphen, underscore, 1-32 chars).');
  }
  if (actorUsername && actorUsername !== username) {
    throw new Error('You can only rename your own account.');
  }
  await ensureUsersDb(config);
  const user = await getUser(config, username);
  if (!user) throw new Error(`User not found: ${username}`);
  if (newUsername === username) {
    return { username: user.username, email: user.email, display_name: user.display_name };
  }
  if (await getUser(config, newUsername)) {
    throw new Error(`User already exists: ${newUsername}`);
  }
  const now = dbDate(new Date());
  await sqlite3(usersDbPath(config),
    `UPDATE users SET username = '${sqlEscape(newUsername)}', updated_at = '${now}' WHERE username = '${sqlEscape(username)}';`);
  const updated = await getUser(config, newUsername);
  return { username: updated.username, email: updated.email, display_name: updated.display_name };
}

// recordLoginAt(config, username): stamp the last successful login.
// Best effort — a failed stamp must never block a login.
async function recordLoginAt(config, username) {
  try {
    await ensureUsersDb(config);
    const now = dbDate(new Date());
    await sqlite3(usersDbPath(config),
      `UPDATE users SET last_login_at = '${now}' WHERE username = '${sqlEscape(username)}';`);
  } catch (e) { /* best effort only */ }
}

async function setPassword(config, username, newPassword, mustChange) {
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  const user = await getUser(config, username);
  if (!user) throw new Error(`User not found: ${username}`);
  const hash = hashPassword(newPassword);
  const now = dbDate(new Date());
  await sqlite3(usersDbPath(config),
    `UPDATE users SET password_hash = '${sqlEscape(hash)}', must_change_password = ${mustChange ? 1 : 0}, password_changed_at = '${now}', reset_token_hash = NULL, reset_expires_at = NULL, updated_at = '${now}' WHERE username = '${sqlEscape(username)}';`);
  // password_changed_at invalidates every identity token issued
  // before this change (the agent checks token iat against it).
}

// --- initial superadmin ----------------------------------------------------
// ensureSuperadmin(config): create the initial superadmin account
// the first time the GUI is enabled, with a RANDOM initial
// password (Alex, 2026-12-10 — no documented default password
// anymore) and must_change_password=<redacted>
//   username: superadmin / password: generated once, shown once
//   e-mail: superadmin@local (placeholder, NOT a real address)
// The password is generated here (CSPRNG, see generatePassword),
// hashed into users.db, and returned to the caller — the caller
// (user-cli.js ensure-superadmin, install.sh) prints it ONCE at
// the end of the run. It is never written to a log, the journal,
// the audit log or any file. Only when NO users exist at all —
// an existing superadmin is never regenerated, never overwritten,
// never touched (existing installs are unaffected). The dashboard
// warns after login while the initial password and/or the
// placeholder e-mail are still active (see the security reminder
// in web/frontend/src/lib/auth.tsx); there is no forced change
// anymore. `superadmin@local` is the ONE documented exception
// to the e-mail rule: it is inserted directly, never through
// validateEmail (which rightly rejects it — no dot in the
// domain), and `wireguard user create` / the GUI still require a
// real address for every other user. Returns { created: true,
// username, email, password } when it created the account,
// { created: false } when users already exist.
const INITIAL_SUPERADMIN_USER = 'superadmin';
const INITIAL_SUPERADMIN_EMAIL = 'superadmin@local';

async function ensureSuperadmin(config) {
  await ensureUsersDb(config);
  if ((await countUsers(config)) > 0) return { created: false };
  const password = generatePassword();
  const hash = hashPassword(password);
  const now = dbDate(new Date());
  await sqlite3(usersDbPath(config),
    `INSERT INTO users (username, password_hash, role, must_change_password, created_at, updated_at, email, is_master) VALUES ('superadmin', '${sqlEscape(hash)}', 'superadmin', 1, '${now}', '${now}', '${INITIAL_SUPERADMIN_EMAIL}', 1);`);
  return { created: true, username: 'superadmin', email: INITIAL_SUPERADMIN_EMAIL, password };
}

// INITIAL_SUPERADMIN_NOTICE_FILE: marker so the one-time
// first-start log line (see below) is written exactly once.
// maybeLogInitialSuperadmin(config): if the initial superadmin
// still has its generated initial password
// (must_change_password=1 and e-mail superadmin@local) and the
// marker file does not exist yet, write a reminder to stderr
// (the agent log / journalctl) and create the marker. The
// reminder names NO password — the generated password is shown
// once by the installer and must never land in a log. Best
// effort and never throwing — logging must never break a login
// or a start. Called at agent startup and on the initial
// superadmin's first login: whichever happens first after the
// account was created.
const INITIAL_SUPERADMIN_NOTICE_FILE = '.initial-superadmin-notice';

async function maybeLogInitialSuperadmin(config) {
  try {
    const user = await getUser(config, INITIAL_SUPERADMIN_USER);
    if (!user || !user.must_change_password || user.email !== INITIAL_SUPERADMIN_EMAIL) return false;
    const marker = path.join(config.BASE, INITIAL_SUPERADMIN_NOTICE_FILE);
    if (fs.existsSync(marker)) return false;
    process.stderr.write(
      'Initial superadmin still uses its generated initial password (e-mail: superadmin@local) — change the password promptly.\n',
    );
    fs.writeFileSync(marker, 'Initial superadmin reminder was logged once. Change the password promptly.\n', { mode: 0o600 });
    return true;
  } catch (e) {
    return false;
  }
}

// --- authentication (Dual-Check identity) ---------------------------------

function hashToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

// authenticate(config, username, password): validate credentials
// for the login endpoint. Returns { user_id, username, role,
// must_change_password } — NO token. Express then signs a
// short-lived identity token with the shared secret (see
// lib/identity.js) and sends it with every API call; the agent
// verifies the signature and re-loads the user from the database.
// Throws on unknown user or wrong password (same message for both,
// so usernames cannot be probed).
async function authenticate(config, username, password) {
  const user = await getUser(config, username);
  if (!user || !verifyPassword(password, user.password_hash)) {
    throw new Error('Invalid username or password.');
  }
  return {
    user_id: user.id,
    username: user.username,
    role: user.role,
    email: user.email,
    must_change_password: user.must_change_password,
    first_login_skipped: user.first_login_skipped,
  };
}

// --- password reset (forgot password, no e-mail) ----------------------------

// createResetToken(config, username): one-time token, hash + 1h
// expiry stored; the plain token is returned ONCE to the operator.
async function createResetToken(config, username) {
  const user = await getUser(config, username);
  if (!user) throw new Error(`User not found: ${username}`);
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + RESET_TTL_MS);
  const now = dbDate(new Date());
  await sqlite3(usersDbPath(config),
    `UPDATE users SET reset_token_hash = '${hashToken(token)}', reset_expires_at = '${dbDate(expires)}', updated_at = '${now}' WHERE username = '${sqlEscape(username)}';`);
  return { username, reset_token: token, expires_at: expires.toISOString() };
}

// resetPassword(config, username, token, newPassword): single-use.
// Validates hash (timing-safe) and expiry, then sets the new
// password and clears the reset fields. Throws on unknown user,
// wrong, expired or already-used token.
async function resetPassword(config, username, token, newPassword) {
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  const user = await getUser(config, username);
  if (!user || !user.reset_token_hash || !user.reset_expires_at) {
    throw new Error('Invalid or expired reset token.');
  }
  const expiresAt = new Date(`${user.reset_expires_at.replace(' ', 'T')}Z`);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
    throw new Error('Invalid or expired reset token.');
  }
  const presented = hashToken(token);
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(user.reset_token_hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error('Invalid or expired reset token.');
  }
  await setPassword(config, username, newPassword, false);
}

// --- two-factor authentication (0.2.13) ---------------------------------
// The TOTP secret is stored AES-256-GCM-encrypted (see
// lib/totp.js) — never plaintext, never logged. Backup codes are
// stored as SHA-256 hashes only, one row per code, deleted on
// use. All of these act on the identity user only; the agent
// routes enforce the two-factor:update permission, the CLI runs
// as root and bypasses GUI permissions by design.

async function getTotpState(config, username) {
  const user = await getUser(config, username);
  if (!user) return { enabled: false, hasSecret: false, enabledAt: null, backupCodesLeft: 0 };
  return {
    enabled: Boolean(user.totp_enabled),
    hasSecret: Boolean(user.totp_secret),
    enabledAt: user.totp_enabled_at || null,
    backupCodesLeft: await countBackupCodes(config, user.id),
  };
}

// setTotpSecret(config, username, encryptedSecret): activate 2FA
// for a user after a confirmed setup code. The secret arrives
// already encrypted (totp.encryptSecret) — this function never
// sees a plaintext secret.
async function setTotpSecret(config, username, encryptedSecret) {
  const user = await getUser(config, username);
  if (!user) throw new Error(`User not found: ${username}`);
  const now = dbDate(new Date());
  await sqlite3(usersDbPath(config),
    `UPDATE users SET totp_secret = '${sqlEscape(encryptedSecret)}', totp_enabled = 1, totp_enabled_at = '${now}', updated_at = '${now}' WHERE username = '${sqlEscape(username)}';`);
}

// clearTotp(config, username): disable 2FA completely — secret,
// flag, timestamp and every backup code are gone. Used by the
// GUI disable flow and the CLI reset (lost device).
async function clearTotp(config, username) {
  const user = await getUser(config, username);
  if (!user) throw new Error(`User not found: ${username}`);
  const now = dbDate(new Date());
  await sqlite3(usersDbPath(config),
    `UPDATE users SET totp_secret = NULL, totp_enabled = 0, totp_enabled_at = NULL, updated_at = '${now}' WHERE username = '${sqlEscape(username)}';`);
  await sqlite3(usersDbPath(config),
    `DELETE FROM totp_backup_codes WHERE user_id = ${user.id};`);
  return { disabled: username };
}

// replaceBackupCodes(config, userId, hashes): delete every old
// backup code and store the new hashes. Returns how many were
// stored. Called on activation and on regenerate.
async function replaceBackupCodes(config, userId, hashes) {
  await ensureUsersDb(config);
  await sqlite3(usersDbPath(config),
    `DELETE FROM totp_backup_codes WHERE user_id = ${Number(userId)};`);
  const now = dbDate(new Date());
  for (const hash of hashes) {
    await sqlite3(usersDbPath(config),
      `INSERT INTO totp_backup_codes (user_id, code_hash, created_at) VALUES (${Number(userId)}, '${sqlEscape(hash)}', '${now}');`);
  }
  return hashes.length;
}

async function countBackupCodes(config, userId) {
  const dbPath = usersDbPath(config);
  if (!fs.existsSync(dbPath)) return 0;
  const out = await sqlite3(dbPath,
    `SELECT COUNT(*) FROM totp_backup_codes WHERE user_id = ${Number(userId)};`);
  return Number.parseInt(out.trim(), 10) || 0;
}

// consumeBackupCode(config, userId, codeHash): delete the matching
// code row and report whether one existed. A used code is gone —
// it can never be presented twice.
async function consumeBackupCode(config, userId, codeHash) {
  const dbPath = usersDbPath(config);
  const out = await sqlite3(dbPath,
    `SELECT id FROM totp_backup_codes WHERE user_id = ${Number(userId)} AND code_hash = '${sqlEscape(codeHash)}' LIMIT 1;`);
  const id = Number.parseInt((out.trim().split('\n')[0] || ''), 10);
  if (!id) return false;
  await sqlite3(dbPath, `DELETE FROM totp_backup_codes WHERE id = ${id};`);
  return true;
}

// verifyUserCode(config, user, code): the second factor for a
// login (or a disable). A 6-digit code is checked as TOTP
// against the decrypted secret; an 8-digit code is checked as a
// backup code (hash match, consumed on success). Anything else
// is false. A failed TOTP verification never touches the backup
// codes, and a backup code is never tried as TOTP. Returns a
// boolean — the caller decides the error (401) and the rate
// limit, and never logs the presented code.
async function verifyUserCode(config, user, code) {
  if (!user || !user.totp_enabled) return false;
  const presented = String(code || '');
  if (/^\d{6}$/.test(presented)) {
    const secret = user.totp_secret ? totp.decryptSecret(config, user.totp_secret) : null;
    if (!secret) return false;
    return totp.verifyTotp(secret, presented);
  }
  const hash = totp.backupCodeHash(presented);
  if (!hash) return false;
  return consumeBackupCode(config, user.id, hash);
}

// --- permissions ------------------------------------------------------------

// userPermissions(config, role): permissions for a role, read from
// the role_permissions table (seeded by ensureUsersDb). Fail-closed:
// an empty result means no permissions at all.
async function userPermissions(config, role) {
  const dbPath = usersDbPath(config);
  if (!fs.existsSync(dbPath)) return [];
  const out = await sqlite3(dbPath,
    `SELECT permission FROM role_permissions WHERE role = '${sqlEscape(role)}' ORDER BY permission;`);
  return out.trim().split('\n').filter(Boolean);
}

module.exports = {
  IDENTITY_TTL_MS,
  RESET_TTL_MS,
  MIN_PASSWORD_LENGTH,
  USERS_SCHEMA,
  usersDbPath,
  ensureUsersDb,
  ensureUsersDbOnce,
  hashPassword,
  verifyPassword,
  getUser,
  getUserById,
  getUserByEmail,
  listUsers,
  listRoles,
  createRole,
  validateEmail,
  countUsers,
  createUser,
  deleteUser,
  updateUserRole,
  updateUserProfile,
  validateUserLanguage,
  validateUserTheme,
  renameUser,
  recordLoginAt,
  setPassword,
  ensureSuperadmin,
  INITIAL_SUPERADMIN_USER,
  INITIAL_SUPERADMIN_EMAIL,
  maybeLogInitialSuperadmin,
  authenticate,
  createResetToken,
  resetPassword,
  getTotpState,
  setTotpSecret,
  clearTotp,
  replaceBackupCodes,
  countBackupCodes,
  consumeBackupCode,
  verifyUserCode,
  userPermissions,
};
