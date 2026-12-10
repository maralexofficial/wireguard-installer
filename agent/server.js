'use strict';
// agent/server.js - entry point of the privileged wireguard-installer
// agent. Node.js standard library only, no dependencies.
//
// The agent is the ONLY component that performs privileged
// WireGuard operations, and it does so only through the existing
// `wg` CLI (see lib/exec.js). It binds to localhost only
// (127.0.0.1:51822 by default) and authenticates every caller with
// a Bearer agent token plus, for every user-facing action, a
// signed user identity (HMAC, short-lived) that is verified and
// then re-checked against <base>/users.db (see lib/router.js,
// lib/identity.js and lib/users.js). If the installer or server
// configuration is missing, the agent refuses to start (fail-closed).
const http = require('http');
const { loadConfig } = require('./lib/config');
const { handle } = require('./lib/router');
const { maybeLogInitialSuperadmin, ensureUsersDbOnce } = require('./lib/users');
const { startSampler } = require('./lib/history');

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    process.stderr.write(`wireguard-agent: ${err.message}\n`);
    process.exit(1);
  }

  // Schema migration at startup (0.2.14 — the 0.2.13 lockout,
  // node1 2026-12-10): an upgraded users.db MUST be migrated
  // before the agent serves logins. Before 0.2.14 the migration
  // only ran on write paths, so after the 0.2.13 upgrade every
  // login failed with "no such column: totp_secret" — and since
  // the login failed, recordLoginAt never ran, so nothing ever
  // healed it. A failed migration is logged LOUDLY and the
  // agent still starts: health and non-user endpoints stay
  // available, and every user read retries the migration once
  // (see ensureUsersDbOnce), so a transient failure heals
  // without a restart. Logins fail closed until the migration
  // succeeds — they are never served against a stale schema.
  // Refusing to start instead would take the whole agent down
  // (including health) and put systemd into a restart loop.
  try {
    await ensureUsersDbOnce(config);
  } catch (err) {
    process.stderr.write(`wireguard-agent: users.db migration failed: ${err.message} — logins will fail until the database is repaired.\n`);
  }

  // One-time notice with the initial superadmin example
  // credentials (see lib/users.js): written to the agent log at
  // most once, at the first start after the account was created.
  // Best effort — a failure here never blocks the start.
  maybeLogInitialSuperadmin(config).catch(() => {});
  const server = http.createServer((req, res) => {
    handle(req, res, config).catch((err) => {
      process.stderr.write(`${new Date().toISOString()} agent error: ${err && err.message ? err.message : 'unknown'}\n`);
      try {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal', message: 'Internal error.' }));
      } catch (e) { /* response already sent */ }
    });
  });

  server.on('error', (err) => {
    process.stderr.write(`wireguard-agent: cannot listen on ${config.AGENT_BIND}:${config.AGENT_PORT}: ${err.message}\n`);
    process.exit(1);
  });

  server.listen(config.AGENT_PORT, config.AGENT_BIND, () => {
    process.stderr.write(`wireguard-agent ${config.VERSION} listening on ${config.AGENT_BIND}:${config.AGENT_PORT} (interface ${config.WG_IF})\n`);
  });

  // Connection history (0.2.7): sample `wg show dump` every
  // 5 minutes into <base>/history.db. The sampler never blocks
  // a request and never crashes the agent (see lib/history.js).
  startSampler(config);

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main();
