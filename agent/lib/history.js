'use strict';
// agent/lib/history.js - per-peer connection history.
//
// The GUI used to show only LIVE values (latest handshake,
// cumulative rx/tx counters from `wg show dump`); no history
// existed anywhere. This module records it:
//
//   - the agent samples `wg show dump` every 5 minutes and
//     stores one row per peer (sample time, handshake time,
//     rx/tx counters) in <base>/history.db (SQLite, same
//     sqlite3-CLI pattern as lib/users.js and lib/audit.js);
//   - rows older than 90 days are pruned on every sample;
//   - the API reads samples back and derives sessions, total
//     connected time and per-interval traffic from them.
//
// History only accrues while the agent runs — a stopped agent
// records nothing, and a gap in the samples is a gap in the
// data, not a disconnection. Sampling never blocks an API call
// (it runs on its own timer) and fails soft: a failed dump or
// a failed write is logged as a warning and skipped — it never
// crashes the agent and never logs key material. The stored
// rows contain only timestamps, handshake times and byte
// counters; public keys identify the peer (they are already
// in wg0.conf and in the client list response), private keys
// never appear here.
//
// Session inference: a peer is "connected" at a sample when
// its latest handshake is at most 3 minutes old (the same
// rule as the `connected` flag in handlers.listClients). A
// session is a maximal run of consecutive connected samples.
// Its length is estimated as (last - first) + one interval:
// a run of one sample means "about 5 minutes". This is an
// ESTIMATE — a short connection between two samples is
// invisible, and a peer that stays connected across samples
// counts as one long session, not many. WireGuard rekeys
// while connected, so the handshake time advances during a
// session; counting handshake advances would count rekeys,
// not sessions — that is why runs are used instead.
//
// Traffic: per-interval deltas of the cumulative counters. A
// DECREASE means the counters reset (interface restart, peer
// re-added) — the delta is then the current counter value
// (bytes since the reset), never a negative number.
const { execFile } = require('child_process');
const fs = require('fs');
const { runWgDump } = require('./exec');
const { validPublicKey } = require('./validate');

// Sample every 5 minutes, keep 90 days. Code constants, not
// installer.conf settings: the sampler is an internal detail
// of the agent, not something an operator tunes per install.
// HISTORY_SAMPLE_MINUTES is the DOCUMENTED interval and the
// one computeStats uses for the session-length estimate
// ((last - first) + one interval). The timer itself is
// env-overridable for tests (WG_HISTORY_INTERVAL_MS) —
// deliberately separate, so a test that samples faster does
// not skew the estimate.
const HISTORY_SAMPLE_MINUTES = 5;
const HISTORY_INTERVAL_MS = Number.parseInt(process.env.WG_HISTORY_INTERVAL_MS || '', 10) || HISTORY_SAMPLE_MINUTES * 60 * 1000;
const HISTORY_RETENTION_DAYS = Number.parseInt(process.env.WG_HISTORY_RETENTION_DAYS || '', 10) || 90;
const CONNECTED_WINDOW_MS = 3 * 60 * 1000;
const MAX_LAST_CONNECTIONS = 20;

const HISTORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS peer_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  public_key TEXT NOT NULL,
  sampled_at TEXT NOT NULL,
  handshake_at TEXT,
  transfer_rx INTEGER NOT NULL,
  transfer_tx INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_peer_samples_key_time ON peer_samples(public_key, sampled_at);
`;

function sqlEscape(value) {
  return String(value).replace(/'/g, "''");
}

function sqlite3(dbPath, sql) {
  return new Promise((resolve, reject) => {
    execFile('sqlite3', ['-noheader', '-list', dbPath, sql], { timeout: 10000 }, (err, stdout) => {
      if (err) return reject(new Error(`sqlite3 failed: ${err.message}`));
      resolve(stdout || '');
    });
  });
}

function historyDbPath(config) {
  return config.HISTORY_DB_PATH;
}

// dbDate: 'YYYY-MM-DD HH:MM:SS' UTC — the same format
// lib/users.js uses, so lexicographic comparison in SQLite
// (pruning, range queries) is chronological.
function dbDate(date) {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

function parseDbDate(text) {
  if (!text) return null;
  const ms = Date.parse(`${text.replace(' ', 'T')}Z`);
  return Number.isNaN(ms) ? null : new Date(ms);
}

async function ensureHistoryDb(config) {
  const dbPath = historyDbPath(config);
  await sqlite3(dbPath, HISTORY_SCHEMA);
  try { fs.chmodSync(dbPath, 0o600); } catch (e) { /* best effort */ }
  return dbPath;
}

// prune(config): drop rows older than the retention window.
// Runs on every sample; a failure is a warning, never fatal.
async function prune(config) {
  const dbPath = historyDbPath(config);
  await sqlite3(dbPath,
    `DELETE FROM peer_samples WHERE sampled_at < datetime('now', '-${HISTORY_RETENTION_DAYS} days');`);
}

// sampleOnce(config): one dump -> one row per peer. Never
// throws: a failed dump (interface down) or a failed write
// only skips this sample, with a warning on stderr.
async function sampleOnce(config) {
  let dump;
  try {
    dump = await runWgDump(config.WG_IF);
  } catch (err) {
    process.stderr.write(`${new Date().toISOString()} agent history: dump failed: ${err && err.message ? err.message : err}\n`);
    return null;
  }
  if (!dump) return null;
  try {
    await ensureHistoryDb(config);
  } catch (err) {
    process.stderr.write(`${new Date().toISOString()} agent history: cannot open history db: ${err.message}\n`);
    return null;
  }
  const now = dbDate(new Date());
  const dbPath = historyDbPath(config);
  let rows = 0;
  for (const peer of dump.peers) {
    if (!peer.public_key) continue;
    const handshake = peer.latest_handshake ? dbDate(new Date(peer.latest_handshake)) : null;
    const sql = `INSERT INTO peer_samples (public_key, sampled_at, handshake_at, transfer_rx, transfer_tx) VALUES ('${sqlEscape(peer.public_key)}', '${now}', ${handshake ? `'${handshake}'` : 'NULL'}, ${Number(peer.transfer_rx) || 0}, ${Number(peer.transfer_tx) || 0});`;
    try {
      await sqlite3(dbPath, sql);
      rows += 1;
    } catch (err) {
      process.stderr.write(`${new Date().toISOString()} agent history: sample insert failed: ${err.message}\n`);
    }
  }
  try {
    await prune(config);
  } catch (err) {
    process.stderr.write(`${new Date().toISOString()} agent history: prune failed: ${err.message}\n`);
  }
  return rows;
}

// startSampler(config): sample now, then every interval.
// The timer is unref'd so it never keeps the process alive on
// shutdown. Sampling is fire-and-forget by design — sampleOnce
// never throws, so the timer can never crash the agent.
function startSampler(config) {
  sampleOnce(config).catch(() => {});
  const timer = setInterval(() => {
    sampleOnce(config).catch(() => {});
  }, HISTORY_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

// getSamples(config, publicKey, days): raw samples for one
// peer, oldest first, within the last `days` days (1..90).
// Returns [] when the database does not exist yet (nothing
// recorded) instead of throwing.
async function getSamples(config, publicKey, days) {
  const dbPath = historyDbPath(config);
  if (!fs.existsSync(dbPath)) return [];
  const clamped = Math.max(1, Math.min(90, Number.isInteger(days) ? days : 7));
  const out = await sqlite3(dbPath,
    `SELECT sampled_at, handshake_at, transfer_rx, transfer_tx FROM peer_samples WHERE public_key = '${sqlEscape(publicKey)}' AND sampled_at >= datetime('now', '-${clamped} days') ORDER BY sampled_at ASC;`);
  return out.trim().split('\n').filter(Boolean).map((line) => {
    const f = line.split('|');
    return {
      sampled_at: parseDbDate(f[0]) ? new Date(parseDbDate(f[0])).toISOString() : null,
      handshake_at: parseDbDate(f[1]) ? new Date(parseDbDate(f[1])).toISOString() : null,
      transfer_rx: Number.parseInt(f[2] || '0', 10) || 0,
      transfer_tx: Number.parseInt(f[3] || '0', 10) || 0,
    };
  }).filter((s) => s.sampled_at);
}

// isConnected(sample): handshake at most 3 minutes before the
// sample — the same rule as the live `connected` flag.
function isConnected(sample) {
  if (!sample.handshake_at || !sample.sampled_at) return false;
  const ms = Date.parse(sample.sampled_at) - Date.parse(sample.handshake_at);
  return ms >= 0 && ms <= CONNECTED_WINDOW_MS;
}

// computeStats(samples): sessions, total connected minutes and
// the most recent connections, from samples ordered oldest
// first. Pure function — see the module header for the session
// model. A run that reaches the newest sample and is still
// connected has ended_at null (ongoing).
function computeStats(samples) {
  const ordered = [...samples].sort((a, b) => Date.parse(a.sampled_at) - Date.parse(b.sampled_at));
  const runs = [];
  let run = null;
  for (const sample of ordered) {
    if (isConnected(sample)) {
      if (!run) run = { first: sample, last: sample };
      else run.last = sample;
    } else if (run) {
      runs.push(run);
      run = null;
    }
  }
  if (run) runs.push(run);
  const lastSample = ordered[ordered.length - 1];
  const connections = runs.map((r) => {
    const firstMs = Date.parse(r.first.sampled_at);
    const lastMs = Date.parse(r.last.sampled_at);
    const duration = Math.round((lastMs - firstMs) / 60000) + HISTORY_SAMPLE_MINUTES;
    const ongoing = lastSample && r.last === lastSample && isConnected(lastSample);
    return {
      started_at: r.first.sampled_at,
      ended_at: ongoing ? null : r.last.sampled_at,
      duration_minutes: duration,
    };
  });
  return {
    sessions: runs.length,
    connected_minutes: connections.reduce((sum, c) => sum + c.duration_minutes, 0),
    last_connections: connections.slice(-MAX_LAST_CONNECTIONS).reverse(),
  };
}

// computeTrafficSeries(samples): one point per interval after
// the first sample — bytes transferred in that interval. A
// counter decrease is a reset: the point is the current
// counter value, never negative. Pure function.
function computeTrafficSeries(samples) {
  const ordered = [...samples].sort((a, b) => Date.parse(a.sampled_at) - Date.parse(b.sampled_at));
  const points = [];
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1];
    const cur = ordered[i];
    const rx = cur.transfer_rx - prev.transfer_rx;
    const tx = cur.transfer_tx - prev.transfer_tx;
    points.push({
      sampled_at: cur.sampled_at,
      rx_bytes: rx < 0 ? cur.transfer_rx : rx,
      tx_bytes: tx < 0 ? cur.transfer_tx : tx,
    });
  }
  return points;
}

// historyForClient(config, publicKey, days): the full history
// payload for one peer — raw samples, derived stats and the
// traffic series. Throws on an invalid public key.
async function historyForClient(config, publicKey, days) {
  if (!validPublicKey(publicKey)) {
    throw new Error('Invalid public key (44 base64 chars ending in =).');
  }
  const samples = await getSamples(config, publicKey, days);
  return {
    samples,
    stats: computeStats(samples),
    traffic: computeTrafficSeries(samples),
  };
}

module.exports = {
  HISTORY_INTERVAL_MS,
  HISTORY_SAMPLE_MINUTES,
  HISTORY_RETENTION_DAYS,
  historyDbPath,
  ensureHistoryDb,
  sampleOnce,
  startSampler,
  getSamples,
  isConnected,
  computeStats,
  computeTrafficSeries,
  historyForClient,
};
