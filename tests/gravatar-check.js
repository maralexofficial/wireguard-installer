'use strict';
// tests/gravatar-check.js - MD5 vectors + Gravatar URL shape for
// the GUI avatar (web/frontend/src/lib/gravatar.ts).
//   node tests/gravatar-check.js
// md5Hex is checked against the RFC 1321 test suite plus the
// well-known Gravatar vector test@example.com; gravatarUrl is
// checked for the Gravatar host, the lowercased/trimmed e-mail
// hash, and the ?d=404 fallback (unknown addresses must 404 so
// the <img> onError initials fallback fires). Exit 0 when all
// checks pass, 1 otherwise.
import { md5Hex, gravatarUrl } from '../web/frontend/src/lib/gravatar.ts';

let failures = 0;
const fail = (msg) => { failures += 1; console.log(`[FAIL] gravatar: ${msg}`); };
const pass = (msg) => console.log(`[PASS] gravatar: ${msg}`);

function check(actual, expected, what) {
  if (actual === expected) pass(`${what} -> ${expected}`);
  else fail(`${what}: got ${actual}, expected ${expected}`);
}

// RFC 1321 test suite (7.2).
check(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e', 'md5("")');
check(md5Hex('a'), '0cc175b9c0f1b6a831c399e269772661', 'md5("a")');
check(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72', 'md5("abc")');
check(md5Hex('message digest'), 'f96b697d7cb7938d525a2f31aaf161d0', 'md5("message digest")');
check(md5Hex('abcdefghijklmnopqrstuvwxyz'), 'c3fcd3d76192e4007dfb496cca67e13b', 'md5("abcdefghijklmnopqrstuvwxyz")');
check(
  md5Hex('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'),
  'd174ab98d277d9f5a5611c2c9f419d9f',
  'md5("A..Z a..z 0..9")',
);
check(
  md5Hex('12345678901234567890123456789012345678901234567890123456789012345678901234567890'),
  '57edf4a22be3c955ac49da2e2107b67a',
  'md5("1234567890" x8)',
);

// Gravatar's own documented test vector.
check(md5Hex('test@example.com'), '55502f40dc8b7c769880b10874abc9d0', 'md5("test@example.com")');

// URL shape + e-mail normalisation (trim + lowercase).
check(
  gravatarUrl('test@example.com'),
  'https://www.gravatar.com/avatar/55502f40dc8b7c769880b10874abc9d0?d=404&s=72',
  'gravatarUrl("test@example.com")',
);
check(
  gravatarUrl('  Test@Example.COM '),
  'https://www.gravatar.com/avatar/55502f40dc8b7c769880b10874abc9d0?d=404&s=72',
  'gravatarUrl trims and lowercases the e-mail',
);

if (failures > 0) {
  console.log(`gravatar check: ${failures} failure(s)`);
  process.exit(1);
}
console.log('gravatar check: all hashes and URLs OK');
