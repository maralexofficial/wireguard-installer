'use strict';
// tests/audit-filters-check.js - the Audit From/To date/time
// rules (0.2.17, web/frontend/src/lib/auditFilters.ts).
//   node tests/audit-filters-check.js
// Default window: last 12 hours, pre-filled. Time-only edit
// keeps today's date; date-only edit keeps the 12-hour span;
// a partial edit never widens the window to a whole day and
// never jumps to a wrong date. Exit 0 when all checks pass, 1
// otherwise.
import {
  AUDIT_DEFAULT_WINDOW_HOURS,
  combineDateTime,
  countActiveAuditFilters,
  defaultAuditWindow,
  formatLocalDate,
  formatLocalTime,
  parseDateTime,
  resolveDateForTime,
  resolveTimeForDate,
  shiftHours,
} from '../web/frontend/src/lib/auditFilters.ts';

let failures = 0;
const fail = (msg) => { failures += 1; console.log(`[FAIL] audit-filters: ${msg}`); };
const pass = (msg) => console.log(`[PASS] audit-filters: ${msg}`);

function check(actual, expected, what) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass(`${what} -> ${JSON.stringify(expected)}`);
  else fail(`${what}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

// The 12-hour default window.
check(AUDIT_DEFAULT_WINDOW_HOURS, 12, 'default window is 12 hours');
check(
  defaultAuditWindow(new Date(2026, 11, 11, 10, 30)),
  { fromDate: '2026-12-10', fromTime: '22:30', toDate: '2026-12-11', toTime: '10:30' },
  'default window: now 10:30 -> from yesterday 22:30',
);
check(
  defaultAuditWindow(new Date(2026, 11, 11, 2, 0)),
  { fromDate: '2026-12-10', fromTime: '14:00', toDate: '2026-12-11', toTime: '02:00' },
  'default window crosses midnight: now 02:00 -> from yesterday 14:00',
);
check(
  defaultAuditWindow(new Date(2026, 11, 11, 14, 0)),
  { fromDate: '2026-12-11', fromTime: '02:00', toDate: '2026-12-11', toTime: '14:00' },
  'default window inside one day: now 14:00 -> from today 02:00',
);

// Local formatting.
check(formatLocalDate(new Date(2026, 0, 5, 9, 7)), '2026-01-05', 'formatLocalDate pads month/day');
check(formatLocalTime(new Date(2026, 0, 5, 9, 7)), '09:07', 'formatLocalTime pads hour/minute');

// combineDateTime: four fields -> the ISO string the API gets.
check(combineDateTime('2026-12-11', '10:30', 'from'), '2026-12-11T10:30', 'combine: date + time');
check(combineDateTime('', '10:30', 'from'), null, 'combine: empty date -> null (no filter)');
check(combineDateTime('2026-12-11', '', 'from'), '2026-12-11T00:00', 'combine: empty from-time -> start of day');
check(combineDateTime('2026-12-11', '', 'to'), '2026-12-11T23:59', 'combine: empty to-time -> end of day');
check(parseDateTime('2026-12-11T10:30'), { date: '2026-12-11', time: '10:30' }, 'parseDateTime round-trips combine');
check(parseDateTime('not-a-date'), null, 'parseDateTime rejects garbage');
check(parseDateTime(''), null, 'parseDateTime rejects empty');

// Time-only edit keeps today's date.
check(resolveDateForTime('', new Date(2026, 11, 11, 10, 30)), '2026-12-11', 'time-only edit: empty date -> today');
check(resolveDateForTime('2026-12-10', new Date(2026, 11, 11, 10, 30)), '2026-12-10', 'time-only edit: set date is kept');

// Date-only edit keeps the 12-hour span.
check(shiftHours('2026-12-11', '22:30', -12), { date: '2026-12-11', time: '10:30' }, 'shiftHours -12h stays in the day');
check(shiftHours('2026-12-11', '10:30', -12), { date: '2026-12-10', time: '22:30' }, 'shiftHours -12h crosses midnight back');
check(shiftHours('2026-12-10', '22:30', 12), { date: '2026-12-11', time: '10:30' }, 'shiftHours +12h crosses midnight forward');
check(
  resolveTimeForDate('from', '2026-12-11', '10:30'),
  '22:30',
  'date-only edit (from): missing from-time -> to-time minus 12h',
);
check(
  resolveTimeForDate('to', '2026-12-10', '22:30'),
  '10:30',
  'date-only edit (to): missing to-time -> from-time plus 12h',
);
check(
  resolveTimeForDate('from', '', '', new Date(2026, 11, 11, 10, 30)),
  '22:30',
  'date-only edit (from): other side empty too -> default from-time',
);
check(
  resolveTimeForDate('to', '', '', new Date(2026, 11, 11, 10, 30)),
  '10:30',
  'date-only edit (to): other side empty too -> default to-time',
);

// Active-filter count (the FilterBar badge).
check(countActiveAuditFilters('', '', '2026-12-10T22:30', '2026-12-11T10:30', '2026-12-10T22:30', '2026-12-11T10:30'), 0, 'badge: untouched defaults -> 0');
check(countActiveAuditFilters('login', '', '2026-12-10T22:30', '2026-12-11T10:30', '2026-12-10T22:30', '2026-12-11T10:30'), 1, 'badge: action set -> 1');
check(countActiveAuditFilters('', 'dev', '2026-12-10T22:30', '2026-12-11T10:30', '2026-12-10T22:30', '2026-12-11T10:30'), 1, 'badge: search set -> 1');
check(countActiveAuditFilters('', '  ', '2026-12-10T22:30', '2026-12-11T10:30', '2026-12-10T22:30', '2026-12-11T10:30'), 0, 'badge: blank search does not count');
check(countActiveAuditFilters('login', 'dev', '2026-12-09T22:30', '2026-12-11T10:30', '2026-12-10T22:30', '2026-12-11T10:30'), 3, 'badge: action + search + moved from -> 3');
check(countActiveAuditFilters('', '', null, '2026-12-11T10:30', '2026-12-10T22:30', '2026-12-11T10:30'), 1, 'badge: cleared from counts as a change');

if (failures > 0) {
  console.log(`audit-filters check: ${failures} failure(s)`);
  process.exit(1);
}
console.log('audit-filters check: all date/time rules OK');
