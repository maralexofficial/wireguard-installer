'use strict';
// tests/table-helpers-check.js - the generic Filter/Pagination
// helpers (0.2.17): pagination math (lib/pagination.ts) and the
// per-table filter matchers (lib/tableFilters.ts).
//   node tests/table-helpers-check.js
// Exit 0 when all checks pass, 1 otherwise.
import {
  DEFAULT_PER_PAGE,
  PER_PAGE_OPTIONS,
  clampPage,
  pageCountFor,
  paginateItems,
} from '../web/frontend/src/lib/pagination.ts';
import {
  matchClient,
  matchClientStatus,
  matchConnection,
  matchLogLine,
  matchSession,
  matchUser,
  matchUserRole,
  matchUserStatus,
  matchesQuery,
} from '../web/frontend/src/lib/tableFilters.ts';

let failures = 0;
const fail = (msg) => { failures += 1; console.log(`[FAIL] table-helpers: ${msg}`); };
const pass = (msg) => console.log(`[PASS] table-helpers: ${msg}`);

function check(actual, expected, what) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass(`${what} -> ${JSON.stringify(expected)}`);
  else fail(`${what}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

// Pagination options: the Audit pattern, shared everywhere.
check([...PER_PAGE_OPTIONS], [25, 50, 100], 'per-page options are 25/50/100');
check(DEFAULT_PER_PAGE, 25, 'default per-page is 25');

// Pagination math.
check(pageCountFor(0, 25), 1, 'pageCount: empty table still has 1 page');
check(pageCountFor(25, 25), 1, 'pageCount: exactly one full page');
check(pageCountFor(26, 25), 2, 'pageCount: one extra row opens page 2');
check(pageCountFor(100, 50), 2, 'pageCount: 100 rows at 50 per page');
check(pageCountFor(101, 100), 2, 'pageCount: 101 rows at 100 per page');
check(clampPage(0, 3), 0, 'clampPage: first page stays');
check(clampPage(5, 3), 2, 'clampPage: page past the end clamps to last');
check(clampPage(-1, 3), 0, 'clampPage: negative page clamps to first');
check(clampPage(0, 1), 0, 'clampPage: single page');
check(paginateItems([1, 2, 3, 4, 5], 0, 2), [1, 2], 'paginate: page 0');
check(paginateItems([1, 2, 3, 4, 5], 2, 2), [5], 'paginate: last partial page');
check(paginateItems([1, 2, 3], 5, 25), [], 'paginate: out-of-range page is empty');
check(paginateItems([], 0, 25), [], 'paginate: empty list');

// matchesQuery: empty matches all, case-insensitive substring.
check(matchesQuery(['Alice', '10.66.66.2'], ''), true, 'match: empty query matches');
check(matchesQuery(['Alice', '10.66.66.2'], '  '), true, 'match: blank query matches');
check(matchesQuery(['Alice', '10.66.66.2'], 'ali'), true, 'match: case-insensitive substring');
check(matchesQuery(['Alice', '10.66.66.2'], '10.66.66'), true, 'match: IP substring');
check(matchesQuery(['Alice', '10.66.66.2'], 'bob'), false, 'match: no hit');
check(matchesQuery([null, undefined, 'x'], 'x'), true, 'match: null/undefined haystacks are skipped');

// Per-table matchers.
check(matchClient({ name: 'laptop', tunnel_ip: '10.66.66.3' }, 'lap'), true, 'clients: name matches');
check(matchClient({ name: 'laptop', tunnel_ip: '10.66.66.3' }, '10.66.66.3'), true, 'clients: IP matches');
check(matchClient({ name: 'laptop', tunnel_ip: '10.66.66.3' }, 'phone'), false, 'clients: no match');
// Clients connection-status SELECT (All / Connected / Offline).
check(matchClientStatus({ name: 'a', tunnel_ip: '10.66.66.2', connected: true }, ''), true, 'clients status: all matches connected client');
check(matchClientStatus({ name: 'a', tunnel_ip: '10.66.66.2', connected: true }, 'connected'), true, 'clients status: connected matches connected client');
check(matchClientStatus({ name: 'a', tunnel_ip: '10.66.66.2', connected: true }, 'offline'), false, 'clients status: offline hides connected client');
check(matchClientStatus({ name: 'b', tunnel_ip: '10.66.66.3', connected: false }, 'connected'), false, 'clients status: connected hides offline client');
check(matchClientStatus({ name: 'b', tunnel_ip: '10.66.66.3', connected: false }, 'offline'), true, 'clients status: offline matches offline client');
check(matchClientStatus({ name: 'b', tunnel_ip: '10.66.66.3' }, 'offline'), true, 'clients status: missing connected flag counts as offline');
check(matchClientStatus({ name: 'b', tunnel_ip: '10.66.66.3' }, ''), true, 'clients status: all matches client without flag');
// Search AND status combined, as Clients.tsx applies them.
const clientRows = [
  { name: 'android-s22', tunnel_ip: '10.66.66.2', connected: true },
  { name: 'laptop', tunnel_ip: '10.66.66.3', connected: false },
  { name: 'android-tab', tunnel_ip: '10.66.66.4', connected: false },
];
const filterClients = (q, status) => clientRows.filter((c) => matchClient(c, q) && matchClientStatus(c, status)).map((c) => c.name);
check(filterClients('', 'connected'), ['android-s22'], 'clients filter: connected only');
check(filterClients('', 'offline'), ['laptop', 'android-tab'], 'clients filter: offline only');
check(filterClients('android', 'offline'), ['android-tab'], 'clients filter: search AND offline');
check(filterClients('android', ''), ['android-s22', 'android-tab'], 'clients filter: search AND all');
check(matchUser({ username: 'dev', email: 'dev@example.com', role: 'developer' }, 'DEV'), true, 'users: username matches (case-insensitive)');
check(matchUser({ username: 'dev', email: 'dev@example.com', role: 'developer' }, 'example.com'), true, 'users: e-mail matches');
check(matchUser({ username: 'dev', email: 'dev@example.com', role: 'developer' }, 'superadmin'), false, 'users: role does not match');
// Users status + role SELECTs (0.2.21).
check(matchUserStatus({ username: 'a', email: 'a@x', role: 'user', online: true }, ''), true, 'users status: all matches online user');
check(matchUserStatus({ username: 'a', email: 'a@x', role: 'user', online: true }, 'online'), true, 'users status: online matches online user');
check(matchUserStatus({ username: 'a', email: 'a@x', role: 'user', online: true }, 'offline'), false, 'users status: offline hides online user');
check(matchUserStatus({ username: 'b', email: 'b@x', role: 'user', online: false }, 'online'), false, 'users status: online hides offline user');
check(matchUserStatus({ username: 'b', email: 'b@x', role: 'user' }, 'offline'), true, 'users status: missing online flag counts as offline');
check(matchUserStatus({ username: 'b', email: 'b@x', role: 'user' }, ''), true, 'users status: all matches user without flag');
check(matchUserRole({ username: 'a', email: 'a@x', role: 'manager' }, ''), true, 'users role: all roles matches');
check(matchUserRole({ username: 'a', email: 'a@x', role: 'manager' }, 'manager'), true, 'users role: exact role matches');
check(matchUserRole({ username: 'a', email: 'a@x', role: 'manager' }, 'user'), false, 'users role: other role does not match');
check(matchLogLine('Dec 10 15:30:01 node1 wg-quick[87220]: [#] ip link add dev wg0', 'wg-quick'), true, 'logs: source matches');
check(matchLogLine('Dec 10 15:30:01 node1 wg-quick[87220]: [#] ip link add dev wg0', 'ip link'), true, 'logs: message matches');
check(matchLogLine('Dec 10 15:30:01 node1 wg-quick[87220]: [#] ip link add dev wg0', 'systemd'), false, 'logs: other unit does not match');
check(matchLogLine('unparseable line', 'unparseable'), true, 'logs: unparseable line still matches its text');
check(matchSession({ device: 'Pixel 8', browser: 'Chrome', os: 'Android', ip: '10.66.66.2' }, 'pixel'), true, 'sessions: device matches');
check(matchSession({ device: 'Pixel 8', browser: 'Chrome', os: 'Android', ip: '10.66.66.2' }, 'firefox'), false, 'sessions: browser does not match');
check(matchSession({ device: 'Pixel 8', browser: 'Chrome', os: 'Android', ip: null }, '10.66.66.2'), false, 'sessions: null IP does not match');
check(matchConnection({ started_at: '2026-12-10T08:00:00Z', ended_at: '2026-12-10T09:30:00Z', duration_minutes: 90 }, '2026-12-10'), true, 'history: date matches');
check(matchConnection({ started_at: '2026-12-10T08:00:00Z', ended_at: null, duration_minutes: 45 }, '90'), false, 'history: other duration does not match');

if (failures > 0) {
  console.log(`table-helpers check: ${failures} failure(s)`);
  process.exit(1);
}
console.log('table-helpers check: all pagination/filter helpers OK');
