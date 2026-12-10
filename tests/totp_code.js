'use strict';
// tests/totp_code.js - compute a TOTP code with the real agent code.
// Usage: node tests/totp_code.js <base32-secret> [offset-ms]
// Prints the 6-digit code for now (+offset). A script FILE (not
// `node -e`): as UID 1000, `node -e` + require() walks up from the
// CWD for a package.json and fails on an unreadable parent
// (/home/hatch/package.json) — a file resolves from its own path
// instead, so it works in the non-root CI sim too.
const totp = require('../agent/lib/totp');
const offset = process.argv[3] === undefined ? undefined : Number(process.argv[3]);
console.log(totp.totpCode(process.argv[2], offset === undefined ? undefined : Date.now() + offset));
