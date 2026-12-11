'use strict';
// tests/sidebar-state-check.js - the desktop sidebar collapse
// preference (0.2.19, web/frontend/src/lib/sidebarState.ts).
//   node tests/sidebar-state-check.js
// The collapsed icon rail is a device/view preference in
// localStorage, NOT a server-bound account setting. Missing
// or unreadable storage means expanded (template default).
// Exit 0 when all checks pass, 1 otherwise.
import {
  SIDEBAR_COLLAPSED_KEY,
  loadSidebarCollapsed,
  saveSidebarCollapsed,
} from '../web/frontend/src/lib/sidebarState.ts';

let failures = 0;
const fail = (msg) => { failures += 1; console.log(`[FAIL] sidebar-state: ${msg}`); };
const pass = (msg) => console.log(`[PASS] sidebar-state: ${msg}`);

function check(actual, expected, what) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass(`${what} -> ${JSON.stringify(expected)}`);
  else fail(`${what}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

function fakeStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
  };
}

check(SIDEBAR_COLLAPSED_KEY, 'wg-sidebar-collapsed', 'storage key');

// Round-trip: save collapsed, load it back.
const s1 = fakeStorage();
saveSidebarCollapsed(true, s1);
check(loadSidebarCollapsed(s1), true, 'round-trip: collapsed persists');
saveSidebarCollapsed(false, s1);
check(loadSidebarCollapsed(s1), false, 'round-trip: expanded persists');
check(s1.data[SIDEBAR_COLLAPSED_KEY], 'false', 'stored value is the plain boolean string');

// Defaults: nothing stored -> expanded.
check(loadSidebarCollapsed(fakeStorage()), false, 'missing value means expanded');
check(loadSidebarCollapsed(null), false, 'no storage means expanded');
check(loadSidebarCollapsed(fakeStorage({ [SIDEBAR_COLLAPSED_KEY]: 'yes' })), false, 'garbage value means expanded');

// Unreadable / unwritable storage never throws.
const throwing = {
  getItem: () => { throw new Error('denied'); },
  setItem: () => { throw new Error('denied'); },
};
check(loadSidebarCollapsed(throwing), false, 'throwing getItem means expanded');
try {
  saveSidebarCollapsed(true, throwing);
  pass('throwing setItem is swallowed');
} catch {
  fail('throwing setItem is swallowed');
}
try {
  saveSidebarCollapsed(true, null);
  pass('null storage save is a no-op');
} catch {
  fail('null storage save is a no-op');
}

process.exit(failures === 0 ? 0 : 1);
