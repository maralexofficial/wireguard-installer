#!/usr/bin/env bash
# lib/storage.sh - storage backend switch.
# STORAGE_MODE=file   -> files are the source of truth (default).
# STORAGE_MODE=sqlite -> SQLite is the source of truth for the CLI;
#                        wg0.conf and exports are generated from it.
# Every other module calls these storage_* functions and never talks
# to a backend directly.
# shellcheck shell=bash

storage_client_exists() {
    if [[ "$STORAGE_MODE" == "sqlite" ]]; then
        sqlite_client_exists "$1"
    else
        file_client_exists "$1"
    fi
}

storage_client_get_public() {
    if [[ "$STORAGE_MODE" == "sqlite" ]]; then
        sqlite_client_get_public "$1"
    else
        file_client_get_public "$1"
    fi
}

storage_client_get_private() {
    if [[ "$STORAGE_MODE" == "sqlite" ]]; then
        sqlite_client_get_private "$1"
    else
        file_client_get_private "$1"
    fi
}

storage_client_get_ip() {
    if [[ "$STORAGE_MODE" == "sqlite" ]]; then
        sqlite_client_get_ip "$1"
    else
        file_client_get_ip "$1"
    fi
}

storage_ip_in_use() {
    if [[ "$STORAGE_MODE" == "sqlite" ]]; then
        sqlite_ip_in_use "$1"
    else
        file_ip_in_use "$1"
    fi
}

# storage_client_list: print "name|ip" for every managed client.
storage_client_list() {
    if [[ "$STORAGE_MODE" == "sqlite" ]]; then
        sqlite_client_list
    else
        file_client_list
    fi
}

storage_client_add() {
    if [[ "$STORAGE_MODE" == "sqlite" ]]; then
        sqlite_init
        sqlite_client_add "$@"
    else
        file_client_add "$@"
    fi
}

storage_client_remove() {
    if [[ "$STORAGE_MODE" == "sqlite" ]]; then
        sqlite_client_remove "$1"
    else
        file_client_remove "$1"
    fi
}

# storage_peer_list: print "name|ip|public_key" for every managed client,
# used by lib/sync.sh to regenerate wg0.conf.
# In file mode the list comes from the client directories (a client
# being added is not in wg0.conf yet); in SQLite mode from the DB.
storage_peer_list() {
    local name ip public
    if [[ "$STORAGE_MODE" == "sqlite" ]]; then
        while IFS='|' read -r name ip; do
            [[ -z "$name" ]] && continue
            public="$(storage_client_get_public "$name")"
            [[ -n "$public" ]] || continue
            printf '%s|%s|%s\n' "$name" "$ip" "$public"
        done < <(storage_client_list)
    else
        while IFS='|' read -r name ip; do
            [[ -z "$name" ]] && continue
            public="$(storage_client_get_public "$name")"
            [[ -n "$public" ]] || continue
            printf '%s|%s|%s\n' "$name" "$ip" "$public"
        done < <(file_peer_list_from_dirs)
    fi
}

# storage_migrate_to_sqlite: import all file clients into SQLite.
# Takes a backup of wg0.conf first. Existing DB rows are kept;
# file clients already present in the DB are skipped.
storage_migrate_to_sqlite() {
    require_config
    sqlite_available || die "sqlite3 is not available."
    backup_config
    sqlite_init
    local name ip public private count=0 skipped=0
    while IFS='|' read -r name ip; do
        [[ "$name" == "Unmanaged peer" ]] && continue
        if sqlite_client_exists "$name"; then
            skipped=$((skipped + 1)); continue
        fi
        public="$(file_client_get_public "$name")"
        private="$(file_client_get_private "$name" 2>/dev/null || true)"
        if [[ -z "$public" ]]; then
            log_error "Skipping $name: public key missing."
            skipped=$((skipped + 1)); continue
        fi
        # A missing private key is allowed: a device-held key is
        # stored as NULL, never invented (see lib/storage_sqlite.sh).
        sqlite_client_add "$name" "$ip" "$public" "$private"
        count=$((count + 1))
    done < <(file_client_list)
    log_info "Imported $count client(s) into SQLite, skipped $skipped."
    log_info "Set STORAGE_MODE=sqlite in $CONFIG_FILE to use SQLite as the source of truth."
}

# storage_migrate_to_file: export all SQLite clients to files.
# Takes a backup of wg0.conf first.
storage_migrate_to_file() {
    require_config
    backup_config
    local name ip public private count=0
    while IFS='|' read -r name ip; do
        public="$(sqlite_client_get_public "$name")"
        private="$(sqlite_client_get_private "$name")"
        if [[ -e "$CLIENTS_DIR/$name" ]]; then
            log_info "Skipping $name: client directory already exists."
            continue
        fi
        file_client_add "$name" "$ip" "$public" "$private"
        count=$((count + 1))
    done < <(sqlite_client_list)
    log_info "Exported $count client(s) to files."
    log_info "Set STORAGE_MODE=file in $CONFIG_FILE to use files as the source of truth."
}
