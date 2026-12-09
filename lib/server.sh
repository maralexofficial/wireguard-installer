#!/usr/bin/env bash
# lib/server.sh - WireGuard server control: start, stop, restart,
# status and a human-readable overview. Destructive actions go through
# systemd (wg-quick@<interface>) when available, otherwise wg-quick.
# shellcheck shell=bash

# _service_unit: the systemd unit for this interface.
_service_unit() {
    printf 'wg-quick@%s' "$WG_IF"
}

# _has_systemctl: 0 when systemctl exists and systemd is running.
_has_systemctl() {
    command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]
}

server_start() {
    if _has_systemctl; then
        systemctl start "$(_service_unit)"
    else
        wg-quick up "$WG_IF"
    fi
}

server_stop() {
    if _has_systemctl; then
        systemctl stop "$(_service_unit)"
    else
        wg-quick down "$WG_IF"
    fi
}

server_restart() {
    if _has_systemctl; then
        systemctl restart "$(_service_unit)"
    else
        wg-quick down "$WG_IF"
        wg-quick up "$WG_IF"
    fi
}

server_status() {
    wg show "$WG_IF"
}

# server_show [--json]: configuration overview. Private keys are
# never printed. With --json the same data is printed as one JSON
# object, for machine consumers (the privileged agent).
server_show() {
    require_config
    local peer_count state
    peer_count="$(storage_client_list | grep -c . || true)"
    if ip link show "$WG_IF" >/dev/null 2>&1; then
        state="up"
    else
        state="down"
    fi
    if [[ "${1:-}" == "--json" ]]; then
        printf '{"interface":"%s","server_ip":"%s","network":"%s","listen_port":%s,"endpoint":"%s","client_dns":"%s","ip_forwarding":"%s","storage_mode":"%s","gui_enabled":"%s","base_path":"%s","config":"%s","managed_clients":%s,"state":"%s"}\n' \
            "$(json_escape "$WG_IF")" "$(json_escape "$SERVER_IP")" \
            "$(json_escape "$NETWORK_CIDR")" "$LISTEN_PORT" \
            "$(json_escape "${ENDPOINT:-}")" "$(json_escape "$CLIENT_DNS")" \
            "$(json_escape "$IP_FORWARDING")" "$(json_escape "$STORAGE_MODE")" \
            "$(json_escape "$GUI_ENABLED")" "$(json_escape "$BASE")" \
            "$(json_escape "$WG_CONF")" "$peer_count" "$state"
        return 0
    fi
    printf 'Interface:    %s\n' "$WG_IF"
    printf 'Server IP:    %s\n' "$SERVER_IP"
    printf 'Network:      %s\n' "$NETWORK_CIDR"
    printf 'Listen port:  %s\n' "$LISTEN_PORT"
    printf 'Endpoint:     %s\n' "${ENDPOINT:-<not set>}"
    printf 'Client DNS:   %s\n' "$CLIENT_DNS"
    printf 'IP forwarding: %s\n' "$IP_FORWARDING"
    printf 'Storage mode: %s\n' "$STORAGE_MODE"
    printf 'GUI:          %s\n' "$GUI_ENABLED"
    printf 'Base path:    %s\n' "$BASE"
    printf 'Config:       %s\n' "$WG_CONF"
    printf 'Managed clients: %s\n' "$peer_count"
    printf 'State:        %s\n' "$state"
}
