'use strict';
// tests/language-label-check.js - language display names for the
// GUI language switcher (web/frontend/src/lib/languages.ts).
//   node tests/language-label-check.js
// The switcher trigger must show the language NAME, never the raw
// ISO code: de -> Deutsch, en -> English, ru -> Русский. Unknown
// codes fall back to the code itself, an empty code renders
// empty. Exit 0 when all checks pass, 1 otherwise.
import { languageLabel } from '../web/frontend/src/lib/languages.ts';

let failures = 0;
const fail = (msg) => { failures += 1; console.log(`[FAIL] language-label: ${msg}`); };
const pass = (msg) => console.log(`[PASS] language-label: ${msg}`);

function check(actual, expected, what) {
  if (actual === expected) pass(`${what} -> ${JSON.stringify(expected)}`);
  else fail(`${what}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

check(languageLabel('de'), 'Deutsch', 'de');
check(languageLabel('en'), 'English', 'en');
check(languageLabel('ru'), 'Русский', 'ru');
check(languageLabel('xx'), 'xx', 'unknown code falls back to the code');
check(languageLabel(''), '', 'empty code renders empty');
check(languageLabel(null), '', 'null renders empty');
check(languageLabel(undefined), '', 'undefined renders empty');

if (failures > 0) {
  console.log(`language-label check: ${failures} failure(s)`);
  process.exit(1);
}
console.log('language-label check: all labels OK');
