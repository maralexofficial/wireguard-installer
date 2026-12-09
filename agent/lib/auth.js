'use strict';
// agent/lib/auth.js - Bearer token authentication for the agent.
// The token itself is never stored: only its SHA-256 hash lives in
// <base>/agent-token.hash (mode 600). The hash file is read on EVERY
// request, so rotating the token invalidates the old one immediately
// without restarting the agent, and deleting the file locks everyone
// out. Comparison is constant-time. Only the first 8 hex chars of
// the hash (the "fingerprint") ever appear in logs or audit records.
const crypto = require('crypto');
const fs = require('fs');

function sha256Hex(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function fingerprint(token) {
  return sha256Hex(token).slice(0, 8);
}

function loadTokenHash(tokenFile) {
  let raw;
  try {
    raw = fs.readFileSync(tokenFile, 'utf8').trim();
  } catch (e) {
    return null;
  }
  if (!/^[0-9a-f]{64}$/.test(raw)) return null;
  return raw;
}

// authenticate(req, tokenFile): returns { ok, fingerprint }.
// ok is false for a missing, malformed or wrong token. The token
// value itself is never logged or returned.
function authenticate(req, tokenFile) {
  const header = req.headers.authorization || '';
  const match = /^Bearer ([A-Za-z0-9+/=_.-]+)$/.exec(header);
  if (!match) return { ok: false, fingerprint: null };
  const stored = loadTokenHash(tokenFile);
  if (!stored) return { ok: false, fingerprint: null };
  const presented = sha256Hex(match[1]);
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(stored, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, fingerprint: null };
  }
  return { ok: true, fingerprint: stored.slice(0, 8) };
}

module.exports = { sha256Hex, fingerprint, loadTokenHash, authenticate };
