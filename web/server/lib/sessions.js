'use strict';
// web/server/lib/sessions.js - the GUI session registry (0.2.10).
//
// A GUI login is a session: who is logged in from where (device,
// IP), since when, last active. The registry is the Express-side
// companion to the revocation list (lib/revocations.js):
//
//   <base>/express-sessions.json (mode 600)
//   { sessions: [ { id, username, user_id, token_hash,
//                   created_at, last_seen_at, expires_at,
//                   ip, device, browser, os } ] }
//
// Why Express-side, not the agent (see docs/ARCHITECTURE.md):
// the session cookie is HMAC-signed by Express with a secret the
// agent never sees, so only Express can map a token to a session
// (via its signature hash). The agent owns no session data — but
// it DOES re-check the caller's fresh permissions for every
// sessions request (GET /api/v1/auth/me), so the Dual-Check
// still holds: Express checks first, the agent re-checks from
// users.db, Express enforces the scope (own sessions, or anyone's
// with users:read).
//
// What is stored, and what is NOT: the token itself is NEVER
// stored or logged — only the sha256 of its signature part (the
// same hash the revocation list uses as its key), so revoking a
// session is adding that hash to the revocations file. The
// The User-Agent is parsed at record time (device/browser/OS)
// and NOT stored verbatim — the parsed fields are all the UI
// shows. An IP is stored as the request presented it (req.ip,
// behind the trusted proxy when TRUST_PROXY=yes).
//
// Lifetime: a session expires with its cookie (8 hours,
// SESSION_TTL_S). Expired records are pruned on every write and
// never listed. A record survives backend restarts (it is a
// file, not memory). Sessions started before 0.2.10 have no
// record — their cookie carries no session id — and are not
// listed; they expire within 8 hours of the update. A cookie
// superseded by a re-issue (e-mail/username change) is revoked
// at re-issue time, so it cannot outlive the
// session it belonged to.
//
// last_seen_at is advisory, not a security signal: it is
// updated when the app verifies the session on load (GET
// /api/auth/me) and when the session list is fetched — not on
// every API call, so a file write per request is avoided.
const crypto = require('crypto');
const fs = require('fs');
const { SESSION_TTL_S } = require('./session');
const { parseUserAgent } = require('./userAgent');

function loadSessions(config) {
  try {
    const data = JSON.parse(fs.readFileSync(config.SESSIONS_FILE, 'utf8'));
    if (data && Array.isArray(data.sessions)) return { sessions: data.sessions };
  } catch (e) { /* missing or corrupt: start empty */ }
  return { sessions: [] };
}

function saveSessions(config, data) {
  const now = Math.floor(Date.now() / 1000);
  const sessions = (data.sessions || []).filter((s) => s && Number(s.expires_at) > now);
  fs.writeFileSync(config.SESSIONS_FILE, `${JSON.stringify({ sessions })}\n`, { mode: 0o600 });
}

// tokenSignatureHash(token): the revocation key for a session
// token — sha256 of its signature part. The same hash the
// revocation list (lib/revocations.js) uses, so revoking a
// session is one call there. Never the token itself.
function tokenSignatureHash(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[1]) return null;
  return crypto.createHash('sha256').update(parts[1], 'utf8').digest('hex');
}

function tokenPayload(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0]) return null;
  try {
    return JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch (e) {
    return null;
  }
}

// recordSession(config, { username, userId, token, ip,
// userAgent }): create the record for a fresh login. The session
// id is the sid inside the token payload (see lib/session.js) —
// the same id a re-issued cookie keeps, so one browser is one
// session across e-mail/username changes.
function recordSession(config, { username, userId, token, ip, userAgent }) {
  const payload = tokenPayload(token);
  const hash = tokenSignatureHash(token);
  if (!payload || !payload.sid || !hash) return null;
  const now = Math.floor(Date.now() / 1000);
  const parsed = parseUserAgent(userAgent);
  const data = loadSessions(config);
  const record = {
    id: payload.sid,
    username: String(username),
    user_id: Number(userId) || 0,
    token_hash: hash,
    created_at: Number(payload.iat) || now,
    last_seen_at: now,
    expires_at: Number(payload.exp) || (now + SESSION_TTL_S),
    ip: typeof ip === 'string' ? ip : null,
    device: parsed.device,
    browser: parsed.browser,
    os: parsed.os,
  };
  data.sessions = data.sessions.filter((s) => s.id !== record.id);
  data.sessions.push(record);
  try { saveSessions(config, data); } catch (e) { /* never blocks a login */ }
  return record;
}

// touchSession(config, token): refresh last_seen_at for the
// session this token belongs to. Fail-soft — a registry write
// must never break a request.
function touchSession(config, token) {
  const payload = tokenPayload(token);
  if (!payload || !payload.sid) return;
  try {
    const data = loadSessions(config);
    const record = data.sessions.find((s) => s.id === payload.sid);
    if (!record) return;
    record.last_seen_at = Math.floor(Date.now() / 1000);
    saveSessions(config, data);
  } catch (e) { /* advisory only */ }
}

// reissueSession(config, oldToken, newToken, req): a route
// re-issued the session cookie (e-mail/username change) —
// the new token keeps the same sid, but its
// signature (and expiry) changed, so the record must follow it.
// The OLD cookie is superseded: it is revoked here, so it cannot
// outlive the session it belonged to. Without this, revoking the
// session later would only kill the NEW token — the old one (same
// sid, still valid until its own expiry) would keep working.
// When no record exists yet (a session started before 0.2.10),
// one is created with the ORIGINAL login time from the old
// token, so the session becomes visible and revocable.
function reissueSession(config, oldToken, newToken, req) {
  const payload = tokenPayload(newToken);
  const hash = tokenSignatureHash(newToken);
  if (!payload || !payload.sid || !hash) return;
  const now = Math.floor(Date.now() / 1000);
  const old = tokenPayload(oldToken);
  try {
    const data = loadSessions(config);
    let record = data.sessions.find((s) => s.id === payload.sid);
    if (!record) {
      const parsed = parseUserAgent(req && req.headers ? req.headers['user-agent'] : null);
      record = {
        id: payload.sid,
        username: payload.username,
        user_id: Number(payload.uid) || 0,
        token_hash: hash,
        created_at: (old && Number(old.iat)) || now,
        last_seen_at: now,
        expires_at: Number(payload.exp) || (now + SESSION_TTL_S),
        ip: req && typeof req.ip === 'string' ? req.ip : null,
        device: parsed.device,
        browser: parsed.browser,
        os: parsed.os,
      };
      data.sessions.push(record);
    } else {
      record.token_hash = hash;
      record.expires_at = Number(payload.exp) || record.expires_at;
      record.last_seen_at = now;
      if (payload.username) record.username = payload.username;
    }
    saveSessions(config, data);
    // Revoke the superseded token (guarded on differing hashes:
    // two signs in the same second with an identical payload
    // produce an identical token, and revoking it would kill the
    // new one). Lazy require, like session.js does for
    // revocations. Skipped when the config has no revocations
    // file (unit tests without one) — never breaks the re-issue.
    const oldHash = tokenSignatureHash(oldToken);
    if (oldHash && oldHash !== hash && config.REVOCATIONS_FILE) {
      require('./revocations').revokeSessionToken(config, oldToken);
    }
  } catch (e) { /* never breaks the re-issue */ }
}

// getSession(config, id): the raw record for one session id, or
// null. The caller checks ownership BEFORE removing anything —
// a revoke must never delete a record it may not revoke.
function getSession(config, id) {
  return loadSessions(config).sessions.find((s) => s && s.id === id) || null;
}

// removeSession(config, id): delete one record, return it (or
// null). The caller revokes its token_hash via the revocations
// file — the record alone does not kill the cookie.
function removeSession(config, id) {
  const data = loadSessions(config);
  const record = data.sessions.find((s) => s.id === id) || null;
  if (!record) return null;
  data.sessions = data.sessions.filter((s) => s.id !== id);
  try { saveSessions(config, data); } catch (e) { /* best effort */ }
  return record;
}

// removeUserSessions(config, username): delete every record of a
// user (password change / reset — the tokens die with it).
// Returns how many were removed.
function removeUserSessions(config, username) {
  const data = loadSessions(config);
  const before = data.sessions.length;
  data.sessions = data.sessions.filter((s) => s.username !== username);
  const removed = before - data.sessions.length;
  if (removed > 0) {
    try { saveSessions(config, data); } catch (e) { /* best effort */ }
  }
  return removed;
}

// publicSession(record, currentSid): the API view of one record.
// Epoch seconds become ISO strings; the token hash is never
// exposed; `current` marks the caller's own browser session.
function revokeOtherUserSessions(config, username, exceptSid) {
  // Revoke every session of a user EXCEPT one (by session id):
  // used when 2FA is enabled or disabled — the other browsers
  // must log in again (with the new second factor), while the
  // browser that just changed the setting keeps working. Each
  // other session's token hash goes into the revocation list
  // and its record is removed, exactly like a per-session
  // logout. Returns how many sessions were revoked.
  const data = loadSessions(config);
  let revoked = 0;
  for (const s of data.sessions) {
    if (s && s.username === username && s.id !== exceptSid) {
      try {
        require('./revocations').revokeSessionHash(config, s.token_hash, s.expires_at);
      } catch (e) { /* best effort — the record is still removed below */ }
      revoked += 1;
    }
  }
  if (revoked > 0) {
    data.sessions = data.sessions.filter((s) => !(s && s.username === username && s.id !== exceptSid));
    try { saveSessions(config, data); } catch (e) { /* best effort */ }
  }
  return revoked;
}

function publicSession(record, currentSid) {
  return {
    id: record.id,
    username: record.username,
    device: record.device,
    browser: record.browser,
    os: record.os,
    ip: record.ip,
    created_at: new Date(record.created_at * 1000).toISOString(),
    last_seen_at: new Date(record.last_seen_at * 1000).toISOString(),
    expires_at: new Date(record.expires_at * 1000).toISOString(),
    current: currentSid ? record.id === currentSid : false,
  };
}

// listSessions(config, username, currentSid): the non-expired
// records of one user, most recently active first.
function listSessions(config, username, currentSid) {
  const now = Math.floor(Date.now() / 1000);
  return loadSessions(config).sessions
    .filter((s) => s && s.username === username && Number(s.expires_at) > now)
    .sort((a, b) => (b.last_seen_at || 0) - (a.last_seen_at || 0))
    .map((s) => publicSession(s, currentSid));
}

// onlineUsernames(config): the set of usernames with at least
// one ACTIVE session (0.2.21, Users online filter) — a record
// that is neither expired nor revoked. Revoked means: its token
// hash is in the revocation list, or it was issued before the
// user's last password change/reset (record.created_at is the
// token's iat; the same strict-< rule as isSessionRevoked).
// Only the boolean per user ever leaves the server (the Users
// list gains an `online` flag) — no session details.
function onlineUsernames(config) {
  const now = Math.floor(Date.now() / 1000);
  let revocations = { tokens: {}, users: {} };
  try {
    revocations = require('./revocations').loadRevocations(config);
  } catch (e) { /* no revocations file: nothing is revoked */ }
  const online = new Set();
  for (const s of loadSessions(config).sessions) {
    if (!s || !s.username || Number(s.expires_at) <= now) continue;
    if (s.token_hash && revocations.tokens && revocations.tokens[s.token_hash]) continue;
    const revokedAfter = revocations.users && revocations.users[s.username];
    if (revokedAfter && Number(s.created_at) < Number(revokedAfter)) continue;
    online.add(s.username);
  }
  return online;
}

module.exports = {
  loadSessions,
  saveSessions,
  tokenSignatureHash,
  tokenPayload,
  recordSession,
  touchSession,
  reissueSession,
  getSession,
  removeSession,
  removeUserSessions,
  revokeOtherUserSessions,
  publicSession,
  listSessions,
  onlineUsernames,
};
