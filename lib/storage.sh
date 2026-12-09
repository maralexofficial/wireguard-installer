#!/usr/bin/env bash
# lib/storage.sh - storage backend.
# Files are the ONLY source of truth: wg0.conf plus one directory
# per client under $BASE/clients/<name>/ (see lib/storage_file.sh).
# There is no SQLite client storage anymore (removed 2026-12-09):
# SQLite survives only where the GUI needs it — users.db (GUI
# logins/roles/permissions) and audit.db (audit log), both owned
# by the agent, never by the CLI storage layer.
# Every other module calls these storage_* functions and never talks
# to a backend directly.
# shellcheck shell=bash

storage_client_exists() {
    file_client_exists "$1"
}

storage_client_get_public() {
    file_client_get_public "$1"
}

storage_client_get_private() {
    file_client_get_private "$1"
}

storage_client_get_ip() {
    file_client_get_ip "$1"
}

storage_ip_in_use() {
    file_ip_in_use "$1"
}

# storage_client_list: print "name|ip" for every managed client.
storage_client_list() {
    file_client_list
}

storage_client_add() {
    file_client_add "$@"
}

storage_client_remove() {
    file_client_remove "$1"
}

# storage_peer_list: print "name|ip|public_key" for every managed client,
# used by lib/sync.sh to regenerate wg0.conf.
# The list comes from the client directories (a client being added is
# not in wg0.conf yet).
storage_peer_list() {
    local name ip public
    while IFS='|' read -r name ip; do
        [[ -z "$name" ]] && continue
        public="$(storage_client_get_public "$name")"
        [[ -n "$public" ]] || continue
        printf '%s|%s|%s\n' "$name" "$ip" "$public"
    done < <(file_peer_list_from_dirs)
}
