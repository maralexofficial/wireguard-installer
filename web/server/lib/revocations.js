'use strict';
// web/server/lib/revocations.js - server-side session revocation.
//
// The session cookie is a self-contained HMAC token (see
// lib/session.js): verifying its signature alone cannot tell
// whether the user has since changed their password or logged
// out. So Express keeps a small revocation file
// (<base>/express-session-revocations.json, mode 600) with two
// lists, both pruned of expired entries on every write:
//
//   tokens: { <sha256 of the token signature>: <expiry epoch> }
//           — one entry per logged-out session.
//   users:  { <username>: <epoch seconds> }
//           — every session issued before this time is dead; set
//             on password change and on password reset.
//
// The agent enforces the same idea for its own identity tokens
// via password_changed_at in users.db; this file is the Express
// equivalent for the 8-hour login session. A stolen cookie stays
// usable until its expiry unless the user logs out or changes
// their password — documented in docs/GUI.md, not hidden.
const crypto = require('crypto');
const fs = require('fs');

function loadRevocations(config) {
  try {
    const data = JSON.parse(fs.readFileSync(config.REVOCATIONS_FILE, 'utf8'));
    if (data && typeof data === 'object') {
      return { tokens: data.tokens || {}, users: data.users || {} };
    }
  } catch (e) { /* missing or corrupt: start empty */ }
  return { tokens: {}, users: {} };
}

function saveRevocations(config, data) {
  const now = Math.floor(Date.now() / 1000);
  const tokens = {};
  for (const [hash, exp] of Object.entries(data.tokens || {})) {
    if (Number(exp) > now) tokens[hash] = exp;
  }
  fs.writeFileSync(config.REVOCATIONS_FILE, `${JSON.stringify({ tokens, users: data.users || {} })}\n`, { mode: 0o600 });
}

// revokeSessionToken(config, token): log a single session out —
// the token stops working even if the client keeps sending it.
function revokeSessionToken(config, token) {
  if (!token || typeof token !== 'string') return;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[1]) return;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch (e) {
    return;
  }
  const data = loadRevocations(config);
  const hash = crypto.createHash('sha256').update(parts[1], 'utf8').digest('hex');
  data.tokens[hash] = payload.exp || Math.floor(Date.now() / 1000);
  saveRevocations(config, data);
}

// revokeSessionHash(config, hash, exp): log a session out by the
// token-hash the session registry stores (see lib/sessions.js).
// The sessions routes revoke a session they never see the token
// of — the registry only holds the hash — so the hash goes
// straight into the revocation list. Same effect as
// revokeSessionToken for that token.
function revokeSessionHash(config, hash, exp) {
  if (!hash || typeof hash !== 'string') return;
  const data = loadRevocations(config);
  data.tokens[hash] = Number(exp) || Math.floor(Date.now() / 1000);
  saveRevocations(config, data);
}

// revokeUserSessions(config, username): kill every session of a
// user issued before now (password change / reset).
function revokeUserSessions(config, username) {
  const data = loadRevocations(config);
  data.users[username] = Math.floor(Date.now() / 1000);
  saveRevocations(config, data);
}

// isSessionRevoked(revocations, token, payload): true when the
// token was logged out, or when it was issued before the user's
// last password change/reset.
function isSessionRevoked(revocations, token, payload) {
  if (!revocations) return false;
  const parts = String(token || '').split('.');
  if (parts.length === 2 && parts[1]) {
    const hash = crypto.createHash('sha256').update(parts[1], 'utf8').digest('hex');
    if (revocations.tokens && revocations.tokens[hash]) return true;
  }
  const revokedAfter = revocations.users && payload && revocations.users[payload.username];
  // Strict <: a session issued in the very same second as the
  // password change is still valid — the same rule the agent
  // uses for identity tokens (iat < password_changed_at).
  if (revokedAfter && Number.isInteger(payload.iat) && payload.iat < revokedAfter) return true;
  return false;
}

module.exports = { loadRevocations, saveRevocations, revokeSessionToken, revokeSessionHash, revokeUserSessions, isSessionRevoked };
