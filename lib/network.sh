#!/usr/bin/env bash
# lib/network.sh - automatic client name and tunnel IP allocation.
# Allocation reads the current storage (see lib/storage.sh) and the live
# interface, so a name or IP is never handed out twice.
# shellcheck shell=bash

# next_name: first free name client001, client002, ...
next_name() {
    local n name
    for n in $(seq 1 999); do
        printf -v name 'client%03d' "$n"
        if ! storage_client_exists "$name" && \
           ! grep -Fqx "# Client: $name" "$WG_CONF" 2>/dev/null; then
            printf '%s\n' "$name"
            return 0
        fi
    done
    log_error "No automatic client names available."
    return 1
}

# next_ip: first free address in the private network (.2 to .254).
# The server address itself is skipped because it is already in use.
next_ip() {
    local n ip
    for n in $(seq 2 254); do
        ip="$NETWORK_PREFIX.$n"
        [[ "$ip" == "$SERVER_IP" ]] && continue
        if ! grep -Fq "AllowedIPs = $ip/32" "$WG_CONF" 2>/dev/null && \
           ! wg show "$WG_IF" allowed-ips 2>/dev/null | grep -Fq "$ip/32" && \
           ! storage_ip_in_use "$ip"; then
            printf '%s\n' "$ip"
            return 0
        fi
    done
    log_error "No free client IP addresses."
    return 1
}

# server_public_key: the public key of the running server interface.
server_public_key() {
    wg show "$WG_IF" public-key 2>/dev/null \
        || die "Cannot read the server public key."
}
