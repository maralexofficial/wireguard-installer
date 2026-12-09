'use strict';
// web/server/lib/validate.js - boundary validation for the GUI API.
// Mirrors agent/lib/validate.js: reject bad input in Express before
// it ever reaches the agent, which validates again (defence in
// depth). Nothing here executes a shell or touches a file.
const NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const PUBLIC_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const ROLE_RE = /^(superadmin|developer|manager|user)$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validName(name) {
  return typeof name === 'string' && NAME_RE.test(name);
}

function validPublicKey(key) {
  return typeof key === 'string' && PUBLIC_KEY_RE.test(key);
}

function validRole(role) {
  return typeof role === 'string' && ROLE_RE.test(role);
}

// validEmail: an e-mail address is REQUIRED for every user
// (see agent/lib/users.js) — empty is not a valid address any
// more, and it can never be cleared, only changed to another
// valid address. The agent validates again (defence in depth).
function validEmail(email) {
  return typeof email === 'string' && email.length <= 254 && EMAIL_RE.test(email);
}

function requireConfirm(body) {
  return body && body.confirm === 'YES';
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

module.exports = { validName, validPublicKey, validRole, validEmail, requireConfirm, isNonEmptyString };
