#!/usr/bin/env bash
# lib/clients.sh - client management: add, list, revoke, export.
# Behaviour preserved from the original script: automatic names
# (client001, ...), next free tunnel IP, YES confirmation for revoke,
# backup before every change, PersistentKeepalive 25.
# The duplicate `rm -rf "$dir"` from the original add_client failure
# path is fixed: there is exactly one rollback path here.
# shellcheck shell=bash

# add_client [name] [--public-key <key>]: create a client. Prints name,
# IP and profile path. With --public-key the client holds its own
# private key on the device (no key pair is generated server-side);
# the export profile then becomes a template. The key is validated
# with the public-key regex before anything is stored.
add_client() {
    local name="${1:-}" ip dir private public public_key_arg=""

    if [[ "${2:-}" == "--public-key" ]]; then
        public_key_arg="${3:-}"
        valid_public_key "$public_key_arg" || {
            log_error "Invalid public key."
            return 1
        }
    elif [[ -n "${2:-}" ]]; then
        log_error "Unknown option for wg add: $2 (expected --public-key <key>)"
        return 1
    fi

    require_config
    [[ -n "$name" ]] || name="$(next_name)" || return 1
    valid_name "$name" || {
        log_error "Invalid client name."
        log_error "Allowed: letters, numbers, hyphens and underscores."
        return 1
    }
    if storage_client_exists "$name"; then
        log_error "Client already exists: $name"
        return 1
    fi

    ip="$(next_ip)" || return 1
    dir="$CLIENTS_DIR/$name"

    if [[ -n "$public_key_arg" ]]; then
        # Device-held key: register only the public key, never invent
        # a private key for this client.
        public="$public_key_arg"
        private=""
    else
        private="$(wg genkey)"
        public="$(printf '%s' "$private" | wg pubkey)"
        [[ -n "$private" && -n "$public" ]] || {
            log_error "Failed to generate client keys."
            return 1
        }
    fi
    # The server public key is read by lib/sync.sh when it regenerates
    # the export profile, so it is not needed here.

    # Single rollback path: if anything below fails, remove exactly
    # what was added and leave the previous state untouched.
    if ! storage_client_add "$name" "$ip" "$public" "$private"; then
        log_error "Failed to store client."
        return 1
    fi
    if ! sync_config; then
        storage_client_remove "$name"
        rm -rf "$dir"
        rm -f "$EXPORTS_DIR/$name.conf"
        log_error "Configuration validation failed."
        return 1
    fi

    printf '\nClient successfully created.\n'
    printf 'Name:      %s\n' "$name"
    printf 'Tunnel IP: %s\n' "$ip"
    printf 'Profile:   %s\n' "$EXPORTS_DIR/$name.conf"
}

# list_clients [--json]: table of clients with tunnel IP and type,
# or a JSON array for machine consumers (the privileged agent).
# JSON objects: {"name","tunnel_ip","public_key","type"} with type
# "managed" or "manual". Private keys are never included.
list_clients() {
    require_config
    if [[ "${1:-}" == "--json" ]]; then
        list_clients_json
        return 0
    fi
    printf '\n%-25s %-18s %-15s\n' "CLIENT" "TUNNEL IP" "TYPE"
    echo "------------------------------------------------------------"
    local name ip
    while IFS='|' read -r name ip; do
        [[ -z "$name" ]] && continue
        if [[ "$name" == "Unmanaged peer" ]]; then
            printf '%-25s %-18s %-15s\n' "$name" "$ip" "Manual"
        else
            printf '%-25s %-18s %-15s\n' "$name" "$ip" "Managed"
        fi
    done < <(storage_client_list)
    echo
}

# list_clients_json: one JSON object per client, no private keys.
list_clients_json() {
    local first=1 name ip public ip_pub
    printf '['
    while IFS='|' read -r name ip public; do
        [[ -z "$name" ]] && continue
        [[ "$first" -eq 1 ]] && first=0 || printf ','
        printf '{"name":"%s","tunnel_ip":"%s","public_key":"%s","type":"managed"}' \
            "$(json_escape "$name")" "$(json_escape "$ip")" "$(json_escape "$public")"
    done < <(storage_peer_list)
    # Unmanaged peers (file mode only) are listed as manual, so the
    # agent sees the full peer set, not just the managed clients.
    if [[ "$STORAGE_MODE" != "sqlite" ]]; then
        while IFS='|' read -r ip_pub; do
            [[ -z "$ip_pub" ]] && continue
            ip="${ip_pub%%|*}"
            public="${ip_pub#*|}"
            [[ "$first" -eq 1 ]] && first=0 || printf ','
            printf '{"name":"Unmanaged peer","tunnel_ip":"%s","public_key":"%s","type":"manual"}' \
                "$(json_escape "$ip")" "$(json_escape "$public")"
        done < <(file_unmanaged_peer_list)
    fi
    printf ']\n'
}

# revoke_client [name] [--yes]: remove a client after a YES confirmation.
# Without a name, an interactive selection list is shown. --yes skips
# the interactive prompt (non-interactive callers such as the
# privileged agent, which already confirmed via the API); without it
# the operator must type YES.
revoke_client() {
    local name="${1:-}" public choice
    local auto_yes=0
    [[ "${2:-}" == "--yes" ]] && auto_yes=1
    local -a names=()
    local client ip

    require_config

    if [[ -z "$name" ]]; then
        printf '\n========================================\n'
        printf '          SELECT CLIENT TO REVOKE\n'
        printf '========================================\n'
        while IFS='|' read -r client ip; do
            [[ -z "$client" || "$client" == "Unmanaged peer" ]] && continue
            valid_name "$client" || continue
            names+=("$client")
        done < <(storage_client_list)
        if [[ ${#names[@]} -eq 0 ]]; then
            log_info "No managed clients available."
            return 0
        fi
        local i=1
        for client in "${names[@]}"; do
            ip="$(storage_client_get_ip "$client")"
            printf '  %2d) %-24s %s\n' "$i" "$client" "$ip"
            ((i += 1))
        done
        printf '\n   0) Back\n\n'
        read -r -p "Select client: " choice
        [[ "$choice" =~ ^[0-9]+$ ]] || { log_error "Invalid selection."; return 1; }
        (( choice == 0 )) && return 0
        (( choice >= 1 && choice <= ${#names[@]} )) || { log_error "Invalid selection."; return 1; }
        name="${names[$((choice - 1))]}"
    fi

    valid_name "$name" || { log_error "Invalid client name."; return 1; }
    storage_client_exists "$name" || { log_error "Managed client not found."; return 1; }
    public="$(storage_client_get_public "$name")"
    [[ -n "$public" ]] || { log_error "Client public key missing."; return 1; }

    printf '\nSelected client: %s\n' "$name"
    if (( auto_yes == 0 )); then
        local confirm
        read -r -p "Type YES to permanently revoke this client: " confirm
        [[ "$confirm" == "YES" ]] || { log_info "Operation cancelled."; return 0; }
    fi

    storage_client_remove "$name"
    if ! sync_config; then
        log_error "Configuration validation failed."
        return 1
    fi
    rm -f "$EXPORTS_DIR/$name.conf"
    log_info "Client successfully revoked: $name"
}

# export_client [name]: show the export profile path and permissions.
export_client() {
    local name="${1:-}"
    [[ -n "$name" ]] || read -r -p "Client name: " name
    valid_name "$name" || { log_error "Invalid client name."; return 1; }
    storage_client_exists "$name" || { log_error "Client not found: $name"; return 1; }
    if [[ ! -f "$EXPORTS_DIR/$name.conf" ]]; then
        # Regenerate a missing profile from storage instead of failing.
        sync_config || return 1
    fi
    [[ -f "$EXPORTS_DIR/$name.conf" ]] || { log_error "Export profile not found."; return 1; }
    printf '\nProfile: %s\n' "$EXPORTS_DIR/$name.conf"
    printf 'Permissions:\n'
    stat -c '%A %U:%G' "$EXPORTS_DIR/$name.conf"
}

# pause: wait for Enter (interactive menu only).
pause() {
    echo
    read -r -p "Press Enter to continue..."
}
