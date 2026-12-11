'use strict';
// tests/audit-details-check.js - the Audit details modal parsing
// (0.2.17, web/frontend/src/lib/auditDetails.ts).
//   node tests/audit-details-check.js
// New rows store a JSON object string; legacy rows store a
// plain "key=value ..." string; unparseable text falls back to
// the raw string. Empty actors display as "system". Exit 0
// when all checks pass, 1 otherwise.
import { displayAuditActor, parseAuditDetail } from '../web/frontend/src/lib/auditDetails.ts';

let failures = 0;
const fail = (msg) => { failures += 1; console.log(`[FAIL] audit-details: ${msg}`); };
const pass = (msg) => console.log(`[PASS] audit-details: ${msg}`);

function check(actual, expected, what) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass(`${what} -> ${JSON.stringify(expected)}`);
  else fail(`${what}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

// Empty actor -> "system".
check(displayAuditActor(''), 'system', 'actor: empty renders as system');
check(displayAuditActor(null), 'system', 'actor: null renders as system');
check(displayAuditActor(undefined), 'system', 'actor: undefined renders as system');
check(displayAuditActor('   '), 'system', 'actor: blank renders as system');
check(displayAuditActor('superadmin'), 'superadmin', 'actor: username is kept');
check(displayAuditActor('installer'), 'installer', 'actor: installer is kept');

// Empty detail.
check(parseAuditDetail(''), { pairs: [], raw: null }, 'detail: empty -> no pairs, no raw');
check(parseAuditDetail(null), { pairs: [], raw: null }, 'detail: null -> no pairs, no raw');

// Structured rows (JSON object string, written since 0.2.17).
check(
  parseAuditDetail('{"APP_TITLE":"MX WG","APP_URL":"https://wg.example.com"}'),
  { pairs: [{ key: 'APP_TITLE', value: 'MX WG' }, { key: 'APP_URL', value: 'https://wg.example.com' }], raw: null },
  'detail: JSON object parses to pairs',
);
check(
  parseAuditDetail('{"password_set":true,"services":"gui,agent"}'),
  { pairs: [{ key: 'password_set', value: 'true' }, { key: 'services', value: 'gui,agent' }], raw: null },
  'detail: JSON booleans stringify, commas inside values survive',
);
check(
  parseAuditDetail('{"nested":{"a":1}}'),
  { pairs: [{ key: 'nested', value: '{"a":1}' }], raw: null },
  'detail: nested JSON value renders as JSON text, not [object Object]',
);
check(
  parseAuditDetail('{}'),
  { pairs: [], raw: null },
  'detail: empty JSON object -> no pairs, no raw',
);

// Legacy rows (plain key=value strings).
check(
  parseAuditDetail('by=superadmin APP_TITLE=MX WG APP_URL=https://wg.example.com'),
  { pairs: [
    { key: 'by', value: 'superadmin' },
    { key: 'APP_TITLE', value: 'MX WG' },
    { key: 'APP_URL', value: 'https://wg.example.com' },
  ], raw: null },
  'detail: legacy key=value string parses, spaces join the previous value',
);
check(
  parseAuditDetail('user=dev role=developer'),
  { pairs: [{ key: 'user', value: 'dev' }, { key: 'role', value: 'developer' }], raw: null },
  'detail: legacy two-pair string',
);
check(
  parseAuditDetail('ok'),
  { pairs: [], raw: 'ok' },
  'detail: single word without "=" -> raw fallback',
);
check(
  parseAuditDetail('free text without any equals sign'),
  { pairs: [], raw: 'free text without any equals sign' },
  'detail: free text -> raw fallback, nothing dropped',
);
check(
  parseAuditDetail('note here key=value'),
  { pairs: [{ key: 'key', value: 'value' }], raw: 'note here' },
  'detail: leading free text goes to raw, pairs still parse',
);
check(
  parseAuditDetail('{not valid json'),
  { pairs: [], raw: '{not valid json' },
  'detail: broken JSON brace falls back to raw, never throws',
);

if (failures > 0) {
  console.log(`audit-details check: ${failures} failure(s)`);
  process.exit(1);
}
console.log('audit-details check: all detail parsing OK');
