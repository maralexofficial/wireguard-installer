'use strict';
// tests/i18n-check.js - translation key parity for the GUI.
//   node tests/i18n-check.js
// Checks, per namespace (web/frontend/src/locales/<lang>/<ns>.json):
//   - every file is valid JSON with no empty-string values
//   - de and en have EXACTLY the same key set (a missing key in
//     either fails the suite — a new string must be translated
//     into both before it ships)
//   - no single-brace {var} placeholders anywhere: i18next's
//     default interpolation is {{var}}, so a lone {var} renders
//     literally at runtime (live bug in 0.2.11: the password modal
//     showed "Schritt (step) von 3" instead of "Schritt 1 von 3")
//   - ru keys are a subset of en (no stale/unknown keys); missing
//     ru keys are allowed — they fall back to English at runtime
//     — but are reported, so the gap stays visible.
// Exit 0 when all checks pass, 1 otherwise.
const fs = require('fs');
const path = require('path');

const LOCALES = path.join(__dirname, '..', 'web', 'frontend', 'src', 'locales');
const NAMESPACES = ['common', 'auth', 'dashboard', 'clients', 'server', 'settings', 'users', 'account', 'security', 'audit'];
const LANGS = ['de', 'en', 'ru'];

function flatten(obj, prefix, out) {
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) flatten(value, full, out);
    else out[full] = value;
  }
  return out;
}

let failures = 0;
const fail = (msg) => { failures += 1; console.log(`[FAIL] i18n: ${msg}`); };
const pass = (msg) => console.log(`[PASS] i18n: ${msg}`);

for (const ns of NAMESPACES) {
  const byLang = {};
  for (const lang of LANGS) {
    const file = path.join(LOCALES, lang, `${ns}.json`);
    if (!fs.existsSync(file)) { fail(`${lang}/${ns}.json is missing`); continue; }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      fail(`${lang}/${ns}.json is not valid JSON: ${e.message}`);
      continue;
    }
    byLang[lang] = flatten(parsed, '', {});
    for (const [key, value] of Object.entries(byLang[lang])) {
      if (typeof value !== 'string') fail(`${lang}/${ns}.json: ${key} is not a string`);
      else if (value.trim() === '') fail(`${lang}/${ns}.json: ${key} is empty`);
      // Single-brace {var} is NOT an i18next placeholder: the app
      // config (web/frontend/src/lib/i18n.ts) uses the default
      // {{var}} interpolation, so {var} renders literally at runtime
      // (live bug in 0.2.11: the password modal showed
      // "Schritt (step) von 3"). The lookbehind/lookahead exclude
      // genuine {{var}} placeholders, so only lone {var} fails.
      if (typeof value === 'string') {
        const singleBrace = value.match(/(?<!\{)\{[A-Za-z_][A-Za-z0-9_]*\}(?!\})/g);
        if (singleBrace) fail(`${lang}/${ns}.json: ${key} uses single-brace placeholder(s) ${singleBrace.join(', ')} — use {{var}}`);
      }
    }
  }
  if (!byLang.de || !byLang.en) continue;
  const deKeys = Object.keys(byLang.de).sort();
  const enKeys = Object.keys(byLang.en).sort();
  const missingInEn = deKeys.filter((k) => !byLang.en[k]);
  const missingInDe = enKeys.filter((k) => !byLang.de[k]);
  if (missingInEn.length || missingInDe.length) {
    fail(`${ns}: de/en key mismatch (missing in en: ${missingInEn.join(', ') || 'none'}; missing in de: ${missingInDe.join(', ') || 'none'})`);
  } else {
    pass(`${ns}: de/en key parity (${deKeys.length} keys)`);
  }
  if (byLang.ru) {
    const unknownRu = Object.keys(byLang.ru).filter((k) => !byLang.en[k]);
    if (unknownRu.length) fail(`${ns}: ru has unknown keys not in en: ${unknownRu.join(', ')}`);
    const missingRu = enKeys.filter((k) => !byLang.ru[k]);
    if (missingRu.length) {
      console.log(`[INFO] i18n: ${ns}: ${missingRu.length} keys fall back to English in ru (${missingRu.join(', ')})`);
    } else {
      pass(`${ns}: ru complete (${enKeys.length} keys)`);
    }
  }
}

if (failures > 0) {
  console.log(`i18n check: ${failures} failure(s)`);
  process.exit(1);
}
console.log('i18n check: all namespaces OK');
