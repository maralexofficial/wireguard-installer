'use strict';
// tests/sessions-check.js - the GUI session registry
// (web/server/lib/sessions.js).
//   node tests/sessions-check.js
// Exercises the registry against a temp file with real signed
// session tokens (lib/session.js): record, list, touch,
// re-issue, remove, per-user purge, expiry pruning. The token
// itself must NEVER land in the file — only the sha256 of its
// signature. Exit 0 when all checks pass, 1 otherwise.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { signSession } = require('../web/server/lib/session');
const sessions = require('../web/server/lib/sessions');
const { loadRevocations } = require('../web/server/lib/revocations');

const SECRET = 'test-session-secret-for-sessions-check-only';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';

let failures = 0;
const fail = (msg) => { failures += 1; console.log(`[FAIL] sessions: ${msg}`); };
const pass = (msg) => console.log(`[PASS] sessions: ${msg}`);

function check(cond, what) {
  if (cond) pass(what);
  else fail(what);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-sessions-check-'));
const config = {
  SESSIONS_FILE: path.join(tmp, 'express-sessions.json'),
  REVOCATIONS_FILE: path.join(tmp, 'express-session-revocations.json'),
};
const user = { user_id: 7, username: 'alice', role: 'user', email: 'alice@example.com' };

try {
  // Missing file loads empty, never throws.
  check(sessions.loadSessions(config).sessions.length === 0, 'missing file loads empty');

  // Record a login.
  const token = signSession(SECRET, user);
  const record = sessions.recordSession(config, { username: 'alice', userId: 7, token, ip: '10.0.0.9', userAgent: UA });
  check(record !== null, 'recordSession returns a record');
  check(record && record.username === 'alice', 'record has the username');
  check(record && record.device === 'Windows PC', 'record parses the device');
  check(record && record.browser === 'Chrome 139', 'record parses the browser');
  check(record && record.ip === '10.0.0.9', 'record stores the IP');
  check(record && /^[a-f0-9]{64}$/.test(record.token_hash), 'record stores a sha256 token hash');
  check(record && record.created_at <= record.expires_at, 'record expiry is after creation');

  // The token itself must never be in the file (neither the
  // payload nor the signature part).
  const raw = fs.readFileSync(config.SESSIONS_FILE, 'utf8');
  const sig = token.split('.')[1];
  check(!raw.includes(token) && !raw.includes(sig), 'file never contains the token or its signature');
  check(!raw.includes('Chrome/139'), 'file stores the parsed device, not the raw User-Agent string alone');

  // List: public view, no hash, current flag by sid.
  const listed = sessions.listSessions(config, 'alice', record.id);
  check(listed.length === 1, 'listSessions returns the record');
  check(listed[0] && listed[0].current === true, 'list marks the current session');
  check(listed[0] && !('token_hash' in listed[0]), 'public view never exposes the token hash');
  check(listed[0] && typeof listed[0].created_at === 'string' && listed[0].created_at.endsWith('Z'), 'public view uses ISO timestamps');
  check(sessions.listSessions(config, 'alice', 'no-such-sid')[0].current === false, 'other sid is not current');
  check(sessions.listSessions(config, 'bob', record.id).length === 0, 'list is per user');

  // Touch advances last_seen_at.
  const before = sessions.getSession(config, record.id).last_seen_at;
  // last_seen_at has second precision: wait for the next second.
  const spinUntil = Date.now() + 1100;
  while (Date.now() < spinUntil) { /* busy-wait one second for the test clock */ }
  sessions.touchSession(config, token);
  const after = sessions.getSession(config, record.id).last_seen_at;
  check(after > before, 'touchSession advances last_seen_at');

  // Re-issue: same sid, new token hash + expiry — and the
  // superseded token is revoked, so it cannot outlive the
  // session it belonged to.
  const newToken = signSession(SECRET, user, undefined, record.id);
  sessions.reissueSession(config, token, newToken, { ip: '10.0.0.9', headers: { 'user-agent': UA } });
  const reissued = sessions.getSession(config, record.id);
  check(reissued && reissued.token_hash !== record.token_hash, 're-issue updates the token hash');
  check(reissued && reissued.username === 'alice', 're-issue keeps the record');
  check(reissued && reissued.created_at === record.created_at, 're-issue keeps the original login time');
  const revocations = loadRevocations(config);
  check(revocations.tokens[sessions.tokenSignatureHash(token)] !== undefined, 're-issue revokes the superseded token');
  check(revocations.tokens[sessions.tokenSignatureHash(newToken)] === undefined, 're-issue does not revoke the new token');

  // Re-issue with no prior record creates one (pre-0.2.10
  // session): the old token's iat becomes created_at.
  const oldToken = signSession(SECRET, { user_id: 9, username: 'carol', role: 'user', email: 'c@example.com' });
  const oldPayload = JSON.parse(Buffer.from(oldToken.split('.')[0], 'base64url').toString('utf8'));
  const freshToken = signSession(SECRET, { user_id: 9, username: 'carol', role: 'user', email: 'c@example.com' }, undefined, oldPayload.sid);
  sessions.reissueSession(config, oldToken, freshToken, { ip: '10.0.0.10', headers: { 'user-agent': UA } });
  const created = sessions.getSession(config, oldPayload.sid);
  check(created !== null, 're-issue creates a record for a pre-registry session');
  check(created && created.created_at === oldPayload.iat, 'created record keeps the original login time');

  // Garbage tokens never create records.
  check(sessions.recordSession(config, { username: 'mallory', userId: 1, token: 'not-a-token', ip: null, userAgent: null }) === null, 'garbage token records nothing');
  check(sessions.recordSession(config, { username: 'mallory', userId: 1, token: null, ip: null, userAgent: null }) === null, 'null token records nothing');

  // Remove one session; per-user purge leaves others alone.
  const removed = sessions.removeSession(config, record.id);
  check(removed !== null && removed.id === record.id, 'removeSession returns the removed record');
  check(sessions.getSession(config, record.id) === null, 'removed record is gone');
  check(sessions.removeSession(config, record.id) === null, 'removing twice returns null');
  check(sessions.removeUserSessions(config, 'carol') === 1, 'per-user purge removes one user only');
  check(sessions.listSessions(config, 'carol', null).length === 0, 'purged user has no sessions');
  check(sessions.removeUserSessions(config, 'nobody') === 0, 'purging an unknown user removes nothing');

  // Expired records are pruned on save and never listed.
  const stale = {
    id: 'a'.repeat(32), username: 'alice', user_id: 7, token_hash: 'b'.repeat(64),
    created_at: 1000, last_seen_at: 1000, expires_at: 1001,
    ip: null, user_agent: null, device: 'Windows PC', browser: 'Chrome 1', os: 'Windows 10/11',
  };
  const data = sessions.loadSessions(config);
  data.sessions.push(stale);
  sessions.saveSessions(config, data);
  check(sessions.getSession(config, stale.id) === null, 'expired records are pruned on save');
  check(sessions.listSessions(config, 'alice', null).length === 0, 'expired records are never listed');

  // Online derivation (0.2.21, Users online filter): online =
  // at least one session that is neither expired nor revoked
  // (token hash revoked, or issued before the user's last
  // password change/reset).
  const nowS = Math.floor(Date.now() / 1000);
  const mk = (id, username, created, expires, hash) => ({
    id, username, user_id: 1, token_hash: hash, created_at: created,
    last_seen_at: created, expires_at: expires, ip: null,
    device: 'Windows PC', browser: 'Chrome 1', os: 'Windows 10/11',
  });
  fs.writeFileSync(config.SESSIONS_FILE, JSON.stringify({ sessions: [
    mk('1'.repeat(32), 'on-active', nowS - 60, nowS + 3600, 'a'.repeat(64)),
    mk('2'.repeat(32), 'off-expired', nowS - 7200, nowS - 60, 'b'.repeat(64)),
    mk('3'.repeat(32), 'off-revoked', nowS - 60, nowS + 3600, 'c'.repeat(64)),
    mk('4'.repeat(32), 'off-pwchange', nowS - 3600, nowS + 3600, 'd'.repeat(64)),
    mk('5'.repeat(32), 'on-after-pwchange', nowS - 30, nowS + 3600, 'e'.repeat(64)),
    mk('6'.repeat(32), 'on-second-session', nowS - 7200, nowS - 60, 'f'.repeat(64)),
    mk('7'.repeat(32), 'on-second-session', nowS - 60, nowS + 3600, '0'.repeat(64)),
  ] }));
  fs.writeFileSync(config.REVOCATIONS_FILE, JSON.stringify({
    tokens: { ['c'.repeat(64)]: nowS + 3600 },
    users: { 'off-pwchange': nowS - 1800, 'on-after-pwchange': nowS - 1800 },
  }));
  const online = sessions.onlineUsernames(config);
  check(online.has('on-active'), 'online: active session counts');
  check(!online.has('off-expired'), 'online: expired session does not count');
  check(!online.has('off-revoked'), 'online: revoked token hash does not count');
  check(!online.has('off-pwchange'), 'online: session from before password change does not count');
  check(online.has('on-after-pwchange'), 'online: session after password change counts');
  check(online.has('on-second-session'), 'online: one active session is enough');
  check(online.size === 3, 'online: exactly the three active users');

  // Corrupt file loads empty, never throws.
  fs.writeFileSync(config.SESSIONS_FILE, 'this is not json');
  check(sessions.loadSessions(config).sessions.length === 0, 'corrupt file loads empty');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`sessions check: ${failures} failure(s)`);
  process.exit(1);
}
console.log('sessions check: all registry checks OK');
