'use strict';
// tests/useragent-check.js - User-Agent parsing for the GUI
// session list (web/server/lib/userAgent.js).
//   node tests/useragent-check.js
// Best effort only: a missing or unparseable User-Agent renders
// as unknown, never crashes. Exit 0 when all checks pass, 1
// otherwise.
const { parseUserAgent } = require('../web/server/lib/userAgent');

let failures = 0;
const fail = (msg) => { failures += 1; console.log(`[FAIL] useragent: ${msg}`); };
const pass = (msg) => console.log(`[PASS] useragent: ${msg}`);

function check(ua, expected, what) {
  const got = parseUserAgent(ua);
  const ok = got.device === expected.device && got.browser === expected.browser && got.os === expected.os;
  if (ok) pass(`${what} -> ${got.device} / ${got.browser} / ${got.os}`);
  else fail(`${what}: got ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
}

check(
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36',
  { device: 'Windows PC', browser: 'Chrome 139', os: 'Windows 10/11' },
  'Chrome on Windows',
);
check(
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  { device: 'iPhone', browser: 'Safari 18', os: 'iOS 18' },
  'Safari on iPhone',
);
check(
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/139.0.0.0 Mobile/15E148 Safari/604.1',
  { device: 'iPhone', browser: 'Chrome 139', os: 'iOS 18' },
  'Chrome on iOS (CriOS, not Safari)',
);
check(
  'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
  { device: 'Linux PC', browser: 'Firefox 140', os: 'Linux' },
  'Firefox on Linux',
);
check(
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36 Edg/139.0.0.0',
  { device: 'Windows PC', browser: 'Edge 139', os: 'Windows 10/11' },
  'Edge on Windows (Edg wins over Chrome)',
);
check(
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Mobile Safari/537.36',
  { device: 'Android Phone', browser: 'Chrome 139', os: 'Android 14' },
  'Chrome on Android phone',
);
check(
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36',
  { device: 'Mac', browser: 'Chrome 139', os: 'macOS 10' },
  'Chrome on macOS',
);
check(
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36 OPR/120.0.0.0',
  { device: 'Windows PC', browser: 'Opera 120', os: 'Windows 10/11' },
  'Opera on Windows (OPR wins over Chrome)',
);
check('', { device: 'Unknown device', browser: 'Unknown browser', os: 'Unknown OS' }, 'empty string');
check(null, { device: 'Unknown device', browser: 'Unknown browser', os: 'Unknown OS' }, 'null');
check(undefined, { device: 'Unknown device', browser: 'Unknown browser', os: 'Unknown OS' }, 'undefined');
check('curl/8.0', { device: 'Unknown device', browser: 'Unknown browser', os: 'Unknown OS' }, 'non-browser agent');

if (failures > 0) {
  console.log(`useragent check: ${failures} failure(s)`);
  process.exit(1);
}
console.log('useragent check: all User-Agents OK');
