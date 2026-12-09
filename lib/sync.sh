#!/usr/bin/env bash
# lib/sync.sh - regenerate wg0.conf (and client export profiles) from
# the current storage (files), validate the result, then apply it live.
# WireGuard itself only reads wg0.conf and the kernel state.
# shellcheck shell=bash

# interface_section: the [Interface] part of the current wg0.conf,
# preserved verbatim (it holds the server private key and listen port).
# Stops at the first "# Client:" marker or "[Peer]", so no client
# marker leaks into the interface section.
interface_section() {
    awk '/^# Client: / || /^\[Peer\]/{ exit } { print }' "$WG_CONF"
}

# write_client_export <name> <ip> <private> <server_public> [allowed_ips]:
# the profile a client imports. With an empty private key (device-held
# key, e.g. an adopted hand-created peer) the profile is a template:
# no PrivateKey line is invented, the device owner enters their own key.
# allowed_ips defaults to $SERVER_IP/32; a per-client
# <base>/clients/<name>/allowed-ips file (written by scripts/migrate.sh
# when a v1 client profile had extra AllowedIPs, e.g. 192.168.99.1/32)
# wins, so a migrated client's extra routes are not discarded.
# Migration preserves every extra AllowedIPs verbatim (see
# scripts/migrate.sh); nothing is ever removed here either.
write_client_export() {
    local name="$1" ip="$2" private="$3" server_public="$4" allowed="${5:-}"
    if [[ -z "$allowed" && -f "$CLIENTS_DIR/$name/allowed-ips" ]]; then
        allowed="$(cat "$CLIENTS_DIR/$name/allowed-ips")"
    fi
    [[ -n "$allowed" ]] || allowed="$SERVER_IP/32"
    mkdir -p "$EXPORTS_DIR"
    if [[ -n "$private" ]]; then
        cat > "$EXPORTS_DIR/$name.conf" <<EOF
[Interface]
PrivateKey = $private
Address = $ip/32
DNS = $CLIENT_DNS

[Peer]
PublicKey = $server_public
Endpoint = $ENDPOINT
AllowedIPs = $allowed
PersistentKeepalive = 25
EOF
    else
        cat > "$EXPORTS_DIR/$name.conf" <<EOF
[Interface]
# Configuration template: this client holds its own private key
# on the device. Uncomment the next line and enter it there.
# PrivateKey = <device private key>
Address = $ip/32
DNS = $CLIENT_DNS

[Peer]
PublicKey = $server_public
Endpoint = $ENDPOINT
AllowedIPs = $allowed
PersistentKeepalive = 25
EOF
    fi
    chmod 600 "$EXPORTS_DIR/$name.conf"
}

# sync_config: rebuild wg0.conf from storage, validate, install, apply.
# Returns 0 on success, 1 on failure (old config is left untouched).
sync_config() {
    require_config
    local tmp server_public name ip public
    tmp="$(mktemp "$BASE/wg0.conf.XXXXXX")"
    # On any failure below, remove the temp file; the caller rolls back
    # the storage change. This is the single failure path.
    trap 'rm -f "$tmp"' RETURN

    interface_section > "$tmp"

    # Unmanaged peers are preserved verbatim.

    server_public="$(server_public_key 2>/dev/null || true)"
    while IFS='|' read -r name ip public; do
        [[ -z "$name" ]] && continue
        cat >> "$tmp" <<EOF

# Client: $name
[Peer]
PublicKey = $public
AllowedIPs = $ip/32
EOF
        # Regenerate the export profile from storage as well.
        # A missing private key is fine: the profile becomes a
        # template for a device-held key (see write_client_export).
        local private
        private="$(storage_client_get_private "$name" 2>/dev/null || true)"
        if [[ -n "$server_public" ]]; then
            write_client_export "$name" "$ip" "$private" "$server_public"
        fi
    done < <(storage_peer_list)

    if ! validate_config "$tmp"; then
        log_error "Configuration validation failed."
        return 1
    fi

    backup_config
    install -o root -g root -m 600 "$tmp" "$WG_CONF" 2>/dev/null \
        || install -m 600 "$tmp" "$WG_CONF" \
        || { log_error "Failed to save server configuration."; return 1; }
    rm -f "$tmp"
    trap - RETURN

    apply_config
}

# apply_config: push the on-disk config into the running interface.
# wg syncconf replaces the peer set without tearing the tunnel down;
# if it is unavailable, fall back to setting each peer individually.
apply_config() {
    if ! ip link show "$WG_IF" >/dev/null 2>&1; then
        log_info "Interface $WG_IF is not up; configuration saved, not applied live."
        return 0
    fi
    if wg syncconf "$WG_IF" "$WG_CONF" 2>/dev/null; then
        return 0
    fi
    local name ip public
    while IFS='|' read -r name ip public; do
        # Never pass an unvalidated key to `wg set`.
        valid_public_key "$public" || return 1
        wg set "$WG_IF" peer "$public" allowed-ips "$ip/32" 2>/dev/null || return 1
    done < <(storage_peer_list)
    return 0
}

# doctor: report inconsistencies between storage, wg0.conf and exports.
# Read-only: it fixes nothing, it only reports. Use `wireguard sync` to fix
# a wg0.conf that drifted from storage.
doctor() {
    require_config
    local issues=0 name ip public
    log_info "Server config: $WG_CONF"
    log_info "Base path: $BASE"
    if ! validate_config "$WG_CONF"; then
        log_error "Server configuration does not validate."
        issues=$((issues + 1))
    fi
    # Iterate the storage registry (client dirs / DB), not wg0.conf:
    # a client missing from wg0.conf is exactly what doctor must find.
    while IFS='|' read -r name ip public; do
        [[ -z "$name" ]] && continue
        if [[ -z "$public" ]]; then
            log_error "Client $name has no public key in storage."
            issues=$((issues + 1))
        fi
        if ! grep -Fq "AllowedIPs = $ip/32" "$WG_CONF"; then
            log_error "Client $name ($ip) is missing from $WG_CONF. Run: wireguard sync"
            issues=$((issues + 1))
        fi
        if [[ ! -f "$EXPORTS_DIR/$name.conf" ]]; then
            log_error "Client $name has no export profile in $EXPORTS_DIR. Run: wireguard sync"
            issues=$((issues + 1))
        fi
    done < <(storage_peer_list)
    if [[ "$issues" -eq 0 ]]; then
        log_info "No issues found."
        return 0
    fi
    log_error "$issues issue(s) found."
    return 1
}
