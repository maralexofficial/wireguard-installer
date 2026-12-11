'use strict';
// tests/spinner-color-check.js - the SPINNER_COLOR palette
// resolver (web/frontend/src/lib/spinnerColor.ts, 0.2.21).
//   node tests/spinner-color-check.js
// Exit 0 when all checks pass, 1 otherwise.
import {
  SPINNER_COLORS,
  SPINNER_COLOR_HEX,
  resolveSpinnerColor,
} from '../web/frontend/src/lib/spinnerColor.ts';

let failures = 0;
const fail = (msg) => { failures += 1; console.log(`[FAIL] spinner-color: ${msg}`); };
const pass = (msg) => console.log(`[PASS] spinner-color: ${msg}`);

function check(actual, expected, what) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass(`${what} -> ${JSON.stringify(expected)}`);
  else fail(`${what}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

check([...SPINNER_COLORS], ['brand', 'green', 'red', 'amber', 'violet', 'cyan'], 'palette is the fixed six colors');
check(SPINNER_COLOR_HEX.brand, '#465fff', 'brand is the TailAdmin brand-500');
for (const color of SPINNER_COLORS) {
  check(/^#[0-9a-f]{6}$/.test(SPINNER_COLOR_HEX[color]), true, `${color} has a hex value`);
  check(resolveSpinnerColor(color), color, `${color} resolves to itself`);
}
check(resolveSpinnerColor('neon'), 'brand', 'unknown value falls back to brand');
check(resolveSpinnerColor(''), 'brand', 'empty value falls back to brand');
check(resolveSpinnerColor(null), 'brand', 'null falls back to brand');
check(resolveSpinnerColor(undefined), 'brand', 'undefined falls back to brand');

if (failures > 0) {
  console.log(`spinner-color check: ${failures} failure(s)`);
  process.exit(1);
}
console.log('spinner-color check: palette + fallback OK');
