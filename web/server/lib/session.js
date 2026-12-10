'use strict';
// web/server/lib/session.js - the login session cookie.
//
// After a successful login (verified by the agent) Express issues
// a self-contained, HMAC-signed session token as an httpOnly
// cookie: <base64url(payload JSON)>.<hex HMAC>. Payload:
// { uid, username, role, email, must_change_password,
//   first_login_skipped, iat, exp }.
// TTL is 8 hours. There is no server-side session store.
//
// The sid (0.2.10) is the session's stable id: one browser is
// one session. It is generated at login and KEPT when a route
// re-issues the cookie (e-mail/username change, first-login
// skip), so the session registry (lib/sessions.js) can follow a
// re-issued cookie to the same record. Cookies issued before
// 0.2.10 carry no sid — they keep working, they just have no
// registry record and are not listed (they expire within 8h).
//
// This is NOT the agent identity token: the session cookie only
// proves "this browser logged in as this user" to Express. For
// every agent call Express signs a FRESH, short-lived (15 min)
// identity token with the shared secret (see agentClient.js) —
// the agent then re-checks the user and permissions from users.db.
// So even a stale Express session cannot do anything the agent
// would refuse: a deleted user or a changed role is caught by the
// agent on the next call. After a password change Express clears
// the cookie and forces a re-login anyway.
const crypto = require('crypto');

const SESSION_TTL_S = 8 * 60 * 60;
const COOKIE_NAME = 'wg_session';

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

function newSessionId() {
  return crypto.randomBytes(16).toString('hex');
}

function signSession(secret, user, ttlSeconds, sid) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    uid: Number(user.id || user.user_id),
    username: String(user.username),
    role: String(user.role),
    email: typeof user.email === 'string' ? user.email : null,
    must_change_password: Boolean(user.must_change_password),
    first_login_skipped: Boolean(user.first_login_skipped),
    sid: typeof sid === 'string' && sid ? sid : newSessionId(),
    iat: now,
    exp: now + (ttlSeconds || SESSION_TTL_S),
  };
  const payloadB64 = b64urlEncode(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(payloadB64, 'utf8').digest('hex');
  return `${payloadB64}.${sig}`;
}

function verifySession(secret, token, revocations) {
  if (!secret || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [payloadB64, presentedSig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(payloadB64, 'utf8').digest('hex');
  const a = Buffer.from(presentedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch (e) {
    return null;
  }
  if (!payload || !Number.isInteger(payload.uid) || payload.uid <= 0) return null;
  if (typeof payload.username !== 'string' || !payload.username) return null;
  if (!Number.isInteger(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null;
  // Revocation: a logged-out token, or a token issued before the
  // user's last password change/reset, is dead (see
  // lib/revocations.js). Without a revocations list the check is
  // skipped — callers always pass one.
  if (revocations) {
    const { isSessionRevoked } = require('./revocations');
    if (isSessionRevoked(revocations, token, payload)) return null;
  }
  return payload;
}

// parseCookies(req): minimal cookie parser — one dependency less.
function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name) out[name] = decodeURIComponent(value);
  }
  return out;
}

function setSessionCookie(res, token) {
  const secure = process.env.WG_GUI_SECURE_COOKIE === '1';
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_S}`,
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res) {
  const parts = [
    `${COOKIE_NAME}=`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  res.setHeader('Set-Cookie', parts.join('; '));
}

module.exports = {
  SESSION_TTL_S,
  COOKIE_NAME,
  signSession,
  newSessionId,
  verifySession,
  parseCookies,
  setSessionCookie,
  clearSessionCookie,
};
