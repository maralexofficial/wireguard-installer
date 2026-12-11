'use strict';
// agent/lib/auditLog.js - READ side of the audit log (0.2.16).
//
// The write side lives in lib/audit.js (stderr + the audit_log
// table in <base>/audit.db) and in the CLI (lib/agent.sh
// cli_audit); the data has existed since the beginning, only the
// reader was missing. This module serves GET /api/v1/audit.
//
// Safety: NO query parameter is ever interpolated into SQL raw.
// limit/offset are parsed as integers and clamped; `action` must
// exactly match an action that already exists in the table
// (queried first with SELECT DISTINCT — the allowlist is the
// data itself, so a future action written by the agent or the
// CLI is filterable without a code change, and an unknown value
// is rejected, never concatenated); `search` is escaped for both
// quotes and LIKE wildcards; `from`/`to` must parse as dates.
//
// created_at has TWO formats in the wild: the agent writes
// 'YYYY-MM-DD HH:MM:SS' (UTC), the CLI writes ISO with a 'T'
// and 'Z' (date -u +%Y-%m-%dT%H:%M:%SZ). Range comparisons use
// REPLACE() to normalise both to the space format, ordering is
// by id (insertion order, stable across formats), and the
// response normalises every timestamp to ISO. The `client`
// column is returned as-is; the token fingerprint (5th argument
// of audit()) only ever goes to the stderr line, never into
// the database — no token material exists in audit_log.
const { execFile } = require('child_process');
const fs = require('fs');

const AUDIT_SCHEMA = `CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, client TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);`;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_SEARCH_LENGTH = 100;

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sqlEscape(value) {
  return String(value).replace(/'/g, "''");
}

// likeEscape: a LIKE pattern must not let user input act as a
// wildcard — escape backslash, % and _ (with ESCAPE '\' in SQL).
function likeEscape(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function sqlite3Json(dbPath, sql) {
  return new Promise((resolve, reject) => {
    execFile('sqlite3', ['-json', dbPath, sql], { timeout: 10000 }, (err, stdout) => {
      if (err) return reject(new Error(`sqlite3 failed: ${err.message}`));
      const text = (stdout || '').trim();
      if (!text) return resolve([]);
      try {
        const parsed = JSON.parse(text);
        resolve(Array.isArray(parsed) ? parsed : []);
      } catch (e) {
        reject(new Error(`sqlite3 returned unparseable output: ${e.message}`));
      }
    });
  });
}

function sqlite3(dbPath, sql) {
  return new Promise((resolve, reject) => {
    execFile('sqlite3', ['-noheader', '-list', dbPath, sql], { timeout: 10000 }, (err, stdout) => {
      if (err) return reject(new Error(`sqlite3 failed: ${err.message}`));
      resolve(stdout || '');
    });
  });
}

// normalizeCreatedAt: both stored formats -> ISO, or the raw
// value when it parses as neither (never throws, never drops).
function normalizeCreatedAt(text) {
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    const ms = Date.parse(text);
    return Number.isNaN(ms) ? text : new Date(ms).toISOString();
  }
  const ms = Date.parse(`${String(text).replace(' ', 'T')}Z`);
  return Number.isNaN(ms) ? text : new Date(ms).toISOString();
}

// dbDateTime: an ISO input -> 'YYYY-MM-DD HH:MM:SS' (UTC), the
// space format the agent writes, for lexicographic comparison.
function dbDateTime(date) {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

function parseFilterDate(value, name) {
  const ms = Date.parse(String(value));
  if (Number.isNaN(ms)) {
    throw new ApiError(400, 'invalid_request', `${name} must be a valid date.`);
  }
  return dbDateTime(new Date(ms));
}

function parseIntParam(value, name) {
  if (value === undefined) return null;
  if (!/^-?\d+$/.test(String(value).trim())) {
    throw new ApiError(400, 'invalid_request', `${name} must be an integer.`);
  }
  return Number.parseInt(String(value).trim(), 10);
}

async function ensureAuditDb(config) {
  const dbPath = config.AUDIT_DB_PATH;
  await sqlite3(dbPath, AUDIT_SCHEMA);
  try { fs.chmodSync(dbPath, 0o600); } catch (e) { /* best effort */ }
  return dbPath;
}

async function listAuditActions(config) {
  const dbPath = config.AUDIT_DB_PATH;
  if (!fs.existsSync(dbPath)) return [];
  await ensureAuditDb(config);
  const rows = await sqlite3Json(dbPath, 'SELECT DISTINCT action FROM audit_log ORDER BY action;');
  return rows.map((r) => r.action).filter((a) => typeof a === 'string');
}

// listAuditEntries(config, query): { entries, total, actions }.
// query: limit (default 50, clamped 1..200), offset (default 0,
// clamped >= 0), action (must exist in the table), search
// (substring over client/detail, max 100 chars), from/to (dates).
async function listAuditEntries(config, query) {
  const dbPath = config.AUDIT_DB_PATH;
  if (!fs.existsSync(dbPath)) return { entries: [], total: 0, actions: [] };
  await ensureAuditDb(config);

  const actions = await listAuditActions(config);

  let limit = parseIntParam(query.limit, 'limit');
  limit = limit === null ? DEFAULT_LIMIT : Math.max(1, Math.min(MAX_LIMIT, limit));
  let offset = parseIntParam(query.offset, 'offset');
  offset = offset === null ? 0 : Math.max(0, offset);

  const where = [];
  if (query.action !== undefined && query.action !== '') {
    const action = String(query.action);
    if (!actions.includes(action)) {
      throw new ApiError(400, 'invalid_request', `Unknown action: ${action}`);
    }
    where.push(`action = '${sqlEscape(action)}'`);
  }
  if (query.search !== undefined && String(query.search).trim() !== '') {
    const search = likeEscape(String(query.search).trim().slice(0, MAX_SEARCH_LENGTH));
    const pattern = `%${sqlEscape(search)}%`;
    where.push(`(client LIKE '${pattern}' ESCAPE '\\' OR detail LIKE '${pattern}' ESCAPE '\\')`);
  }
  // created_at is compared normalised: REPLACE() turns the
  // CLI's ISO 'T...Z' format into the agent's space format.
  const createdExpr = "REPLACE(REPLACE(created_at, 'T', ' '), 'Z', '')";
  let from = null;
  let to = null;
  if (query.from !== undefined && query.from !== '') from = parseFilterDate(query.from, 'from');
  if (query.to !== undefined && query.to !== '') to = parseFilterDate(query.to, 'to');
  if (from && to && from > to) {
    throw new ApiError(400, 'invalid_request', 'from must not be after to.');
  }
  if (from) where.push(`${createdExpr} >= '${from}'`);
  if (to) where.push(`${createdExpr} <= '${to}'`);

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const totalRows = await sqlite3Json(dbPath, `SELECT COUNT(*) AS total FROM audit_log ${whereSql};`);
  const total = totalRows.length ? Number(totalRows[0].total) || 0 : 0;
  const rows = await sqlite3Json(dbPath,
    `SELECT id, action, client, detail, created_at FROM audit_log ${whereSql} ORDER BY id DESC LIMIT ${limit} OFFSET ${offset};`);
  return {
    entries: rows.map((r) => ({
      id: r.id,
      action: r.action,
      client: r.client,
      detail: r.detail,
      created_at: normalizeCreatedAt(r.created_at),
    })),
    total,
    actions,
  };
}

module.exports = {
  ApiError,
  listAuditEntries,
  listAuditActions,
  normalizeCreatedAt,
};
