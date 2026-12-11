'use strict';
// agent/lib/audit.js - audit every mutating action, twice.
// 1. To stderr (captured by systemd's journal when the agent runs
//    as a service), with time, action, client and the actor's token
//    fingerprint (first 8 hash chars). The token itself, and any
//    private key, is NEVER written here.
// 2. To the audit_log table in the dedicated audit database
//    (<base>/audit.db) via the sqlite3 CLI. The audit log is
//    independent of client storage (files): it is NOT users.db
//    (GUI logins) and it never held client data. The table is
//    created on first use (best effort: a failed audit insert is
//    reported on stderr but never blocks the action itself — the
//    WireGuard change already happened, and hiding that would be
//    worse than a missing audit row).
// The CLI already audits token actions the same way (see
// cli_audit in lib/agent.sh); the agent adds its own row marked
// "(agent)" so the two writers stay visible.
const { execFile } = require('child_process');
const fs = require('fs');

const AUDIT_SCHEMA = `CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, client TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);`;

function sqlEscape(value) {
  return String(value).replace(/'/g, "''");
}

// detailToString: the detail is a plain string for legacy
// callers — or an OBJECT for new callers (0.2.17), stored as
// a JSON string so the GUI details modal can render it as a
// clean key/value list (see
// web/frontend/src/lib/auditDetails.ts). A legacy plain
// string keeps working unchanged: the modal parses it
// best-effort. The token fingerprint is never part of the
// detail — it only ever goes to the stderr line.
function detailToString(detail) {
  if (detail && typeof detail === 'object') {
    try {
      return JSON.stringify(detail);
    } catch (e) {
      return String(detail);
    }
  }
  return detail || '';
}

function stderrAudit(action, client, detail, fingerprint) {
  const now = new Date().toISOString();
  const line = `agent action=${action} client=${client || '-'} actor=${fingerprint || '-'} detail=${detailToString(detail) || '-'}`;
  process.stderr.write(`${now} ${line}\n`);
}

function sqliteAudit(config, action, client, detail) {
  return new Promise((resolve) => {
    const dbPath = config.AUDIT_DB_PATH;
    if (!dbPath) return resolve(false);
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const sql = `${AUDIT_SCHEMA} INSERT INTO audit_log (action, client, detail, created_at) VALUES ('${sqlEscape(action)}', '${sqlEscape(client || '')}', '${sqlEscape(detailToString(detail))}', '${now}');`;
    execFile('sqlite3', [dbPath, sql], { timeout: 5000 }, (err) => {
      if (err) {
        process.stderr.write(`${new Date().toISOString()} agent audit-log failed: ${err.message}\n`);
        return resolve(false);
      }
      try {
        fs.chmodSync(dbPath, 0o600);
      } catch (e) { /* best effort */ }
      return resolve(true);
    });
  });
}

// audit(config, action, client, detail, fingerprint): log to stderr
// and to the audit database. Always resolves, never throws.
// `detail` is a plain string (legacy) or an object (0.2.17,
// stored as JSON — see detailToString above). `client` is the
// ACTOR (the username that did it), never '' when the actor is
// known: the GUI shows an empty actor as "system".
async function audit(config, action, client, detail, fingerprint) {
  stderrAudit(action, client, detail, fingerprint);
  await sqliteAudit(config, `${action} (agent)`, client, detail);
}

module.exports = { audit };
