'use strict';
// tests/history-check.js - session inference and traffic math
// for the per-peer connection history (agent/lib/history.js).
//   node tests/history-check.js
// The history sampler stores one row per peer every 5 minutes
// (sampled_at, handshake_at, rx/tx counters). These pure
// functions derive the UI data from the rows:
//
//   computeStats(samples): sessions = maximal runs of
//   consecutive samples whose handshake is at most 3 minutes
//   old (the same rule as the live `connected` flag);
//   session length = (last - first) + one 5-minute interval.
//   A run reaching the newest sample while still connected
//   has ended_at null (ongoing).
//
//   computeTrafficSeries(samples): per-interval byte deltas.
//   A counter DECREASE is a reset (interface restart) — the
//   point is the current counter value, never negative.
//
// Exit 0 when all checks pass, 1 otherwise.
const { computeStats, computeTrafficSeries, isConnected, HISTORY_SAMPLE_MINUTES } = require('../agent/lib/history');

let failures = 0;
const fail = (msg) => { failures += 1; console.log(`[FAIL] history: ${msg}`); };
const pass = (msg) => console.log(`[PASS] history: ${msg}`);

// sample(minutesAgo, handshakeMinutesAgo|null, rx, tx): one
// sample, relative to a fixed "now" (2026-12-10T12:00:00Z).
const NOW = Date.parse('2026-12-10T12:00:00Z');
function sample(minutesAgo, handshakeMinutesAgo, rx, tx) {
  const sampledAt = new Date(NOW - minutesAgo * 60000).toISOString();
  return {
    sampled_at: sampledAt,
    handshake_at: handshakeMinutesAgo === null ? null : new Date(NOW - handshakeMinutesAgo * 60000).toISOString(),
    transfer_rx: rx,
    transfer_tx: tx,
  };
}

// --- isConnected ------------------------------------------------------------
if (isConnected(sample(0, 1, 0, 0))) pass('handshake 1 min old is connected');
else fail('handshake 1 min old is connected');
if (isConnected(sample(0, 3, 0, 0))) pass('handshake exactly 3 min old is connected');
else fail('handshake exactly 3 min old is connected');
if (!isConnected(sample(0, 4, 0, 0))) pass('handshake 4 min old is not connected');
else fail('handshake 4 min old is not connected');
if (!isConnected(sample(0, null, 0, 0))) pass('no handshake is not connected');
else fail('no handshake is not connected');
if (!isConnected(sample(0, -1, 0, 0))) pass('handshake in the future is not connected');
else fail('handshake in the future is not connected');

// --- computeStats: empty ----------------------------------------------------
{
  const stats = computeStats([]);
  if (stats.sessions === 0 && stats.connected_minutes === 0 && stats.last_connections.length === 0) {
    pass('empty samples: 0 sessions, 0 minutes');
  } else fail(`empty samples: got ${JSON.stringify(stats)}`);
}

// --- computeStats: one connected sample -------------------------------------
{
  const stats = computeStats([sample(0, 1, 1000, 500)]);
  if (stats.sessions === 1 && stats.connected_minutes === HISTORY_SAMPLE_MINUTES) {
    pass('one connected sample: 1 session, one interval');
  } else fail(`one connected sample: got ${JSON.stringify(stats)}`);
  if (stats.last_connections.length === 1 && stats.last_connections[0].ended_at === null) {
    pass('one connected sample: session is ongoing (ended_at null)');
  } else fail(`one connected sample: ongoing: got ${JSON.stringify(stats.last_connections)}`);
}

// --- computeStats: one run of 3 samples -------------------------------------
{
  // Samples 15, 10, 5 minutes ago; handshake 1 min before each sample.
  const stats = computeStats([sample(15, 16, 0, 0), sample(10, 11, 0, 0), sample(5, 6, 0, 0)]);
  if (stats.sessions === 1 && stats.connected_minutes === 15) {
    pass('3-sample run: 1 session, 15 minutes (10 span + 1 interval)');
  } else fail(`3-sample run: got ${JSON.stringify(stats)}`);
}

// --- computeStats: two runs separated by a gap -------------------------------
{
  // Run 1: 60, 55 min ago. Gap (offline) at 50, 45. Run 2: 10, 5, 0 min ago.
  const stats = computeStats([
    sample(60, 61, 0, 0), sample(55, 56, 0, 0),
    sample(50, null, 0, 0), sample(45, 50, 0, 0),
    sample(10, 11, 0, 0), sample(5, 6, 0, 0), sample(0, 1, 0, 0),
  ]);
  if (stats.sessions === 2 && stats.connected_minutes === 10 + 15) {
    pass('two runs: 2 sessions, 25 minutes total');
  } else fail(`two runs: got ${JSON.stringify(stats)}`);
  if (stats.last_connections.length === 2 && stats.last_connections[0].ended_at === null
    && stats.last_connections[1].ended_at !== null) {
    pass('two runs: newest first, latest ongoing, earlier closed');
  } else fail(`two runs: last_connections: got ${JSON.stringify(stats.last_connections)}`);
}

// --- computeStats: unsorted input -------------------------------------------
{
  const stats = computeStats([sample(5, 6, 0, 0), sample(15, 16, 0, 0), sample(10, 11, 0, 0)]);
  if (stats.sessions === 1 && stats.connected_minutes === 15) pass('unsorted samples are sorted first');
  else fail(`unsorted samples: got ${JSON.stringify(stats)}`);
}

// --- computeTrafficSeries: normal deltas -------------------------------------
{
  const points = computeTrafficSeries([
    sample(15, 14, 1000, 2000), sample(10, 9, 1500, 2600), sample(5, 4, 1800, 2600),
  ]);
  if (points.length === 2
    && points[0].rx_bytes === 500 && points[0].tx_bytes === 600
    && points[1].rx_bytes === 300 && points[1].tx_bytes === 0) {
    pass('traffic deltas: 500/600 then 300/0');
  } else fail(`traffic deltas: got ${JSON.stringify(points)}`);
}

// --- computeTrafficSeries: counter reset --------------------------------------
{
  // Interface restarted between samples: counters drop to 200/100.
  const points = computeTrafficSeries([
    sample(10, 9, 5000, 9000), sample(5, 4, 200, 100),
  ]);
  if (points.length === 1 && points[0].rx_bytes === 200 && points[0].tx_bytes === 100) {
    pass('counter reset: decrease becomes the current value, never negative');
  } else fail(`counter reset: got ${JSON.stringify(points)}`);
}

// --- computeTrafficSeries: first sample has no point ---------------------------
{
  const points = computeTrafficSeries([sample(0, 1, 1000, 500)]);
  if (points.length === 0) pass('single sample: no traffic point');
  else fail(`single sample: got ${JSON.stringify(points)}`);
  const empty = computeTrafficSeries([]);
  if (empty.length === 0) pass('no samples: no traffic points');
  else fail(`no samples: got ${JSON.stringify(empty)}`);
}

if (failures > 0) {
  console.log(`history check: ${failures} failure(s)`);
  process.exit(1);
}
console.log('history check: all checks passed');
