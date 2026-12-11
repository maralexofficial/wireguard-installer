// src/lib/auditFilters.ts - pure date/time helpers for the Audit
// page filters (0.2.17).
//
// The From/To filter is FOUR native inputs (date + time per
// side) instead of one datetime-local each: on Android a
// datetime-local opens a single combined date+time wheel, while
// separate inputs open the native calendar for the date and the
// native clock for the time. The API contract is unchanged —
// the page still sends ISO from/to to the existing endpoint.
//
// The rules (Alex 2026-12-11, "Statt 6 lieber 12 Stunden"):
// - Default window: the last 12 hours (From = now-12h, To =
//   now), pre-filled when the page loads.
// - Editing ONLY a time keeps the current date (today) for that
//   side: a time without a date never silently means another day.
// - Editing ONLY a date keeps the 12-hour span: the times stay
//   as they are, only the day moves (the other side's time
//   shifted by 12h supplies the missing time).
// - A partial edit never widens the window to a whole day and
//   never jumps to a wrong date.
//
// Everything here is pure and node-testable (see
// tests/audit-filters-check.js); the component only wires the
// helpers to the four inputs. All formatting is LOCAL time —
// the inputs show what the user picked in their own timezone,
// and combineDateTime builds the local ISO string the API
// expects.

// Default window: last 12 hours.
export const AUDIT_DEFAULT_WINDOW_HOURS = 12;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

// formatLocalDate: a Date -> "YYYY-MM-DD" in local time.
export function formatLocalDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// formatLocalTime: a Date -> "HH:mm" in local time.
export function formatLocalTime(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export interface AuditWindow {
  fromDate: string;
  fromTime: string;
  toDate: string;
  toTime: string;
}

// defaultAuditWindow: the last 12 hours as four pre-filled
// fields (From = now-12h, To = now). `now` is injectable so the
// midnight crossing is unit-testable (e.g. now 02:00 -> From
// is yesterday 14:00, not today 14:00).
export function defaultAuditWindow(now: Date = new Date()): AuditWindow {
  const from = new Date(now.getTime() - AUDIT_DEFAULT_WINDOW_HOURS * 60 * 60 * 1000);
  return {
    fromDate: formatLocalDate(from),
    fromTime: formatLocalTime(from),
    toDate: formatLocalDate(now),
    toTime: formatLocalTime(now),
  };
}

// parseDateTime: "YYYY-MM-DDTHH:mm" -> { date, time }, or null
// when the value does not parse. The inverse of combineDateTime.
export function parseDateTime(value: string): { date: string; time: string } | null {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(value || "");
  if (!m) return null;
  return { date: m[1], time: m[2] };
}

// combineDateTime: four-field input -> the ISO string the API
// gets ("YYYY-MM-DDTHH:mm"), or null when the date is empty.
// An empty time is NOT an error: it falls back to the start of
// the day for From ("00:00") and the end of the day for To
// ("23:59"), so a date-only filter never silently drops rows.
export function combineDateTime(date: string, time: string, side: "from" | "to"): string | null {
  if (!date) return null;
  return `${date}T${time || (side === "from" ? "00:00" : "23:59")}`;
}

// resolveDateForTime: the time-only-edit rule. A time was set
// while the date field is empty -> the date is today (the
// current date), never yesterday, never empty.
export function resolveDateForTime(date: string, now: Date = new Date()): string {
  return date || formatLocalDate(now);
}

// shiftHours: a { date, time } pair shifted by `hours` (the
// date rolls over midnight correctly), returned as a pair.
export function shiftHours(date: string, time: string, hours: number): { date: string; time: string } {
  const d = new Date(`${date}T${time || "00:00"}:00`);
  d.setHours(d.getHours() + hours);
  return { date: formatLocalDate(d), time: formatLocalTime(d) };
}

// resolveTimeForDate: the date-only-edit rule. A date was set
// while the time field is empty -> keep the 12-hour span: the
// missing time comes from the OTHER side shifted by 12h (From
// = To minus 12h, To = From plus 12h). When the other side is
// empty too, fall back to the default window (now-12h / now).
export function resolveTimeForDate(
  side: "from" | "to",
  otherDate: string,
  otherTime: string,
  now: Date = new Date(),
): string {
  if (otherDate && otherTime) {
    return shiftHours(otherDate, otherTime, side === "from" ? -AUDIT_DEFAULT_WINDOW_HOURS : AUDIT_DEFAULT_WINDOW_HOURS).time;
  }
  const defaults = defaultAuditWindow(now);
  return side === "from" ? defaults.fromTime : defaults.toTime;
}

// countActiveAuditFilters: how many filters differ from the
// captured defaults — the number the FilterBar badge shows.
// `defaultFrom`/`defaultTo` are the combined ISO strings the
// page captured when it loaded (or on Reset), so a window the
// user never touched counts as inactive even as time passes.
export function countActiveAuditFilters(
  action: string,
  search: string,
  from: string | null,
  to: string | null,
  defaultFrom: string | null,
  defaultTo: string | null,
): number {
  let count = 0;
  if (action) count += 1;
  if (search.trim()) count += 1;
  if (from !== defaultFrom) count += 1;
  if (to !== defaultTo) count += 1;
  return count;
}
