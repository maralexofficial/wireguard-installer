'use strict';
// agent/lib/identity.js - signed user identity (Dual-Check, part 2).
//
// The GUI (Express, Phase 3) signs a short-lived identity token for
// the logged-in user with a shared secret (HMAC-SHA256). The agent
// verifies the signature itself and then re-loads the user and
// their permissions from users.db — it NEVER trusts the role (or
// any other claim) inside the token for enforcement. A forged
// `allowed: true` flag or a `role: "superadmin"` claim in the
// payload changes nothing: the database decides.
//
// Token format (compact, no dependencies):
//   <base64url(payload JSON)>.<hex HMAC-SHA256(secret, payloadB64)>
// Payload: { uid, username, role, iat, exp } — uid is the users.id,
// role is informational only, iat/exp are Unix seconds. TTL is
// 15 minutes (see users.IDENTITY_TTL_MS).
//
// The shared secret lives in <base>/agent-identity-secret, mode
// 600, created by `wireguard agent token-create` / `wireguard gui on` (see
// lib/agent.sh). Express (Phase 3) must be able to read it to sign
// tokens; the Phase 3 installer grants the Express service user
// read access (chgrp + chmod 640) — that step is documented in
// docs/AGENT.md. The agent never logs the secret and never sends
// it over the API.
//
// Security note (documented, not hidden): whoever holds the
// signing secret can impersonate ANY existing user (the HMAC only
// proves the token came from a secret holder, i.e. Express). What
// they CANNOT do is invent permissions: the agent loads the role
// and permissions for the uid from its own users.db on every
// request, so a forged superadmin claim for a `user` uid is still
// a plain user, and a uid that does not exist is rejected. The audit
// log records the uid for every action, so impersonation leaves a
// trace. This is the same principle as the docker-watchdog broker:
// the privileged component re-checks live state instead of trusting
// the caller's assertion.
const crypto = require('crypto');
const fs = require('fs');

const IDENTITY_TTL_S = 15 * 60;

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

function b64urlDecode(str) {
  return Buffer.from(str, 'base64url');
}

// signIdentity(secret, user): sign {uid, username, role} for the
// next IDENTITY_TTL_S seconds. `user` is {id, username, role}.
// Returns the token string. The secret is never returned or logged.
function signIdentity(secret, user, ttlSeconds) {
  if (!secret || typeof secret !== 'string' || secret.trim().length < 16) {
    throw new Error('Invalid identity secret.');
  }
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    uid: Number(user.id),
    username: String(user.username),
    role: String(user.role),
    iat: now,
    exp: now + (ttlSeconds || IDENTITY_TTL_S),
  };
  const payloadB64 = b64urlEncode(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(payloadB64, 'utf8').digest('hex');
  return `${payloadB64}.${sig}`;
}

// verifyIdentity(secret, token): verify signature, shape and
// expiry. Returns { ok: true, payload } or { ok: false, error }.
// The payload is returned for the caller to use as a LOOKUP KEY
// (uid) only — never as the source of roles/permissions.
function verifyIdentity(secret, token) {
  if (!secret || typeof secret !== 'string') {
    return { ok: false, error: 'identity_unavailable' };
  }
  if (!token || typeof token !== 'string') {
    return { ok: false, error: 'missing_identity' };
  }
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, error: 'invalid_identity' };
  }
  const [payloadB64, presentedSig] = parts;
  let expectedSig;
  try {
    expectedSig = crypto.createHmac('sha256', secret).update(payloadB64, 'utf8').digest('hex');
  } catch (e) {
    return { ok: false, error: 'identity_unavailable' };
  }
  const a = Buffer.from(presentedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, error: 'invalid_identity' };
  }
  let payload;
  try {
    payload = JSON.parse(b64urlDecode(payloadB64).toString('utf8'));
  } catch (e) {
    return { ok: false, error: 'invalid_identity' };
  }
  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: 'invalid_identity' };
  }
  if (!Number.isInteger(payload.uid) || payload.uid <= 0) {
    return { ok: false, error: 'invalid_identity' };
  }
  if (typeof payload.username !== 'string' || !payload.username) {
    return { ok: false, error: 'invalid_identity' };
  }
  if (!Number.isInteger(payload.iat) || !Number.isInteger(payload.exp)) {
    return { ok: false, error: 'invalid_identity' };
  }
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp <= now) {
    return { ok: false, error: 'identity_expired' };
  }
  if (payload.iat > now + 60) {
    return { ok: false, error: 'invalid_identity' };
  }
  return { ok: true, payload };
}

// loadIdentitySecret(config): read the shared secret from
// <base>/agent-identity-secret. Returns the trimmed secret string
// or null when the file does not exist / is unreadable. A missing
// secret fails closed: the router refuses every identity-requiring
// route (see router.js).
function loadIdentitySecret(config) {
  try {
    const secret = fs.readFileSync(config.IDENTITY_SECRET_FILE, 'utf8').trim();
    return secret || null;
  } catch (e) {
    return null;
  }
}

module.exports = {
  IDENTITY_TTL_S,
  signIdentity,
  verifyIdentity,
  loadIdentitySecret,
};
