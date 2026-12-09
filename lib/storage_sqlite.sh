#!/usr/bin/env bash
# lib/storage_sqlite.sh - optional SQLite storage backend.
# In SQLite mode the database is the source of truth for the CLI:
# list/add/revoke read the DB, and wg0.conf plus client export profiles
# are GENERATED from it by lib/sync.sh. They are derived artifacts and
# must not be hand-edited in this mode.
# Private keys live in the DB only in SQLite mode, with the DB file
# itself protected by mode 600.
# NOTE: private_key is NULLABLE on purpose. A client adopted from a
# hand-created (unmanaged) peer has no server-side private key — the
# key lives only on the device ("device-held key"). Generating a new
# key pair for such a peer would break it, so migrate.sh must never
# do that. See scripts/migrate.sh and docs/STORAGE.md.
# shellcheck shell=bash

SQLITE_SCHEMA='
CREATE TABLE IF NOT EXISTS clients (
    name TEXT PRIMARY KEY,
    tunnel_ip TEXT UNIQUE NOT NULL,
    public_key TEXT NOT NULL,
    private_key TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT "",
    status TEXT NOT NULL DEFAULT "active"
);
CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    client TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT "",
    created_at TEXT NOT NULL
);
'

# sqlite_available: 0 when the sqlite3 binary exists.
sqlite_available() {
    command -v sqlite3 >/dev/null 2>&1
}

# sqlite_check <db_path>: verify SQLite is usable before activating it.
# Checks, in order: binary present, DB file creatable, schema creatable,
# a test insert/delete inside a transaction, file permissions 600.
# Prints the reason on failure and removes any half-created DB.
# Returns 0 on success, 1 on failure.
sqlite_check() {
    local db="$1" dir
    dir="$(dirname "$db")"
    mkdir -p "$dir" 2>/dev/null || { printf 'cannot create directory %s\n' "$dir"; return 1; }

    if ! sqlite_available; then
        printf 'sqlite3 binary not found\n'
        return 1
    fi
    if [[ -e "$db" ]] && [[ ! -w "$db" ]]; then
        printf 'database file is not writable: %s\n' "$db"
        return 1
    fi
    # Create schema and run a test insert/delete in one transaction.
    if ! sqlite3 "$db" "$SQLITE_SCHEMA
        BEGIN;
        INSERT INTO clients (name, tunnel_ip, public_key, private_key, created_at, updated_at)
            VALUES ('__sqlite_check__', '0.0.0.0', 'check', 'check', 'check', 'check');
        DELETE FROM clients WHERE name = '__sqlite_check__';
        COMMIT;" >/dev/null 2>&1; then
        printf 'cannot create schema or run a test transaction in %s\n' "$db"
        rm -f "$db"
        return 1
    fi
    chmod 600 "$db" 2>/dev/null || true
    # A test DB created only for the check must not linger as a half DB.
    # The caller decides: sqlite_check leaves a valid, empty DB behind
    # when the schema was created here; install.sh removes it again if
    # it later falls back to file storage.
    return 0
}

# sqlite_init: create the schema in the configured DB (idempotent).
# Also migrates a Phase 1 database whose clients.private_key was
# still NOT NULL: rebuild the table with a nullable private_key,
# preserving every row (needed for adopted device-held clients).
sqlite_init() {
    sqlite_available || die "sqlite3 is not available."
    sqlite3 "$DB_PATH" "$SQLITE_SCHEMA" >/dev/null \
        || die "Cannot initialise SQLite database: $DB_PATH"
    _sqlite_migrate_private_key_nullable
    chmod 600 "$DB_PATH" 2>/dev/null || true
}

_sqlite_migrate_private_key_nullable() {
    local notnull
    notnull="$(sqlite_query "SELECT \"notnull\" FROM pragma_table_info('clients') WHERE name = 'private_key';" 2>/dev/null || true)"
    [[ "$notnull" == "1" ]] || return 0
    sqlite3 "$DB_PATH" \
        "PRAGMA foreign_keys=OFF;
         BEGIN;
         CREATE TABLE clients_new (
             name TEXT PRIMARY KEY,
             tunnel_ip TEXT UNIQUE NOT NULL,
             public_key TEXT NOT NULL,
             private_key TEXT,
             created_at TEXT NOT NULL,
             updated_at TEXT NOT NULL,
             notes TEXT NOT NULL DEFAULT '',
             status TEXT NOT NULL DEFAULT 'active'
         );
         INSERT INTO clients_new (name, tunnel_ip, public_key, private_key, created_at, updated_at, notes, status)
             SELECT name, tunnel_ip, public_key, private_key, created_at, updated_at, notes, status FROM clients;
         DROP TABLE clients;
         ALTER TABLE clients_new RENAME TO clients;
         COMMIT;" >/dev/null \
        || die "Cannot migrate SQLite schema (private_key nullable): $DB_PATH"
}

# sqlite_query <sql>: run a query, stdout is the result.
sqlite_query() {
    sqlite3 -noheader -list "$DB_PATH" "$1"
}

sqlite_audit() {
    local action="$1" client="$2" detail="${3:-}"
    local now
    now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    sqlite_query "INSERT INTO audit_log (action, client, detail, created_at) VALUES ('$(sql_escape "$action")', '$(sql_escape "$client")', '$(sql_escape "$detail")', '$now');" >/dev/null
}

sqlite_client_exists() {
    local count
    count="$(sqlite_query "SELECT COUNT(*) FROM clients WHERE name = '$(sql_escape "$1")';")"
    [[ "$count" -gt 0 ]]
}

sqlite_client_get_public() {
    sqlite_query "SELECT public_key FROM clients WHERE name = '$(sql_escape "$1")';"
}

sqlite_client_get_private() {
    sqlite_query "SELECT private_key FROM clients WHERE name = '$(sql_escape "$1")';"
}

sqlite_client_get_ip() {
    sqlite_query "SELECT tunnel_ip FROM clients WHERE name = '$(sql_escape "$1")';"
}

sqlite_ip_in_use() {
    local count
    count="$(sqlite_query "SELECT COUNT(*) FROM clients WHERE tunnel_ip = '$(sql_escape "$1")';")"
    [[ "$count" -gt 0 ]]
}

# sqlite_client_list: print "name|ip" for active clients, ordered by name.
sqlite_client_list() {
    sqlite_query "SELECT name || '|' || tunnel_ip FROM clients WHERE status = 'active' ORDER BY name;"
}

sqlite_client_add() {
    local name="$1" ip="$2" public="$3" private="$4" action="${5:-add}" now private_sql
    now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    # An empty private key means a device-held key (adopted unmanaged
    # peer): store NULL, never an invented key.
    if [[ -n "$private" ]]; then
        private_sql="'$(sql_escape "$private")'"
    else
        private_sql="NULL"
    fi
    sqlite_query "INSERT INTO clients (name, tunnel_ip, public_key, private_key, created_at, updated_at) VALUES ('$(sql_escape "$name")', '$(sql_escape "$ip")', '$(sql_escape "$public")', $private_sql, '$now', '$now');"
    sqlite_audit "$action" "$name" "$ip"
}

sqlite_client_remove() {
    sqlite_query "DELETE FROM clients WHERE name = '$(sql_escape "$1")';"
    sqlite_audit "revoke" "$1" ""
}

# sqlite_client_set_notes <name> <notes>: stored for the future web UI.
sqlite_client_set_notes() {
    local now
    now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    sqlite_query "UPDATE clients SET notes = '$(sql_escape "$2")', updated_at = '$now' WHERE name = '$(sql_escape "$1")';"
}
