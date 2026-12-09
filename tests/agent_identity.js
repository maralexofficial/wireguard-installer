'use strict';
// tests/agent_identity.js - sign a user identity token the way
// Express (Phase 3) will: HMAC-SHA256 with the shared secret from
// <base>/agent-identity-secret. Test helper only — it reads the
// secret file directly, which is exactly what the tests need to
// simulate an Express caller (good and bad).
// Usage:
//   node tests/agent_identity.js <secretFile> <uid> <username> <role> [ttlSeconds]
// Prints the token. ttlSeconds may be negative (expired token).
const fs = require('fs');
const { signIdentity } = require('../agent/lib/identity');

const secretFile = process.argv[2];
const uid = Number(process.argv[3]);
const username = process.argv[4];
const role = process.argv[5];
const ttlArg = process.argv[6];
const ttl = ttlArg ? Number(ttlArg) : undefined;

const secret = fs.readFileSync(secretFile, 'utf8').trim();
process.stdout.write(`${signIdentity(secret, { id: uid, username, role }, ttl)}\n`);
