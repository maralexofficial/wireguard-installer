'use strict';
// agent/lib/audit.js - audit every mutating action, twice.
// 1. To stderr (captured by systemd's journal when the agent runs
//    as a service), with time, action, client and the actor's token
//    fingerprint (first 8 hash chars). The token itself, and any
//    private key, is NEVER written here.
// 2. To the SQLite audit_log table when SQLite mode is active and
//    the database exists (best effort: a failed audit insert is
//    reported on stderr but never blocks the action itself — the
//    WireGuard change already happened, and hiding that would be
//    worse than a missing audit row).
// The CLI already audits add/revoke in SQLite mode; the agent adds
// its own row marked "(agent)" so the two writers stay visible.
const { execFile } = require('child_process');
const fs = require('fs');

function sqlEscape(value) {
  return String(value).replace(/'/g, "''");
}

function stderrAudit(action, client, detail, fingerprint) {
  const now = new Date().toISOString();
  const line = `agent action=${action} client=${client || '-'} actor=${fingerprint || '-'} detail=${detail || '-'}`;
  process.stderr.write(`${now} ${line}\n`);
}

function sqliteAudit(config, action, client, detail) {
  return new Promise((resolve) => {
    if (config.STORAGE_MODE !== 'sqlite') return resolve(false);
    if (!fs.existsSync(config.DB_PATH)) return resolve(false);
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const sql = `INSERT INTO audit_log (action, client, detail, created_at) VALUES ('${sqlEscape(action)}', '${sqlEscape(client || '')}', '${sqlEscape(detail || '')}', '${now}');`;
    execFile('sqlite3', [config.DB_PATH, sql], { timeout: 5000 }, (err) => {
      if (err) {
        process.stderr.write(`${new Date().toISOString()} agent audit-log failed: ${err.message}\n`);
        return resolve(false);
      }
      return resolve(true);
    });
  });
}

// audit(config, action, client, detail, fingerprint): log to stderr
// and, when applicable, to SQLite. Always resolves, never throws.
async function audit(config, action, client, detail, fingerprint) {
  stderrAudit(action, client, detail, fingerprint);
  await sqliteAudit(config, `${action} (agent)`, client, detail);
}

module.exports = { audit };
