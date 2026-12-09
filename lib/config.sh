#!/usr/bin/env bash
# lib/config.sh - configuration loading and derived paths.
# The config file is DATA (key=value), parsed line by line. It is never
# sourced or executed, so a crafted config cannot run arbitrary code.
# shellcheck shell=bash

# Known keys and their defaults. Only these keys are read from the file.
# WG_IF          interface name, e.g. wg0
# BASE           base install path, e.g. /etc/wireguard
# NETWORK_CIDR   private network, e.g. 10.66.66.0/24
# SERVER_IP      server address inside NETWORK_CIDR, e.g. 10.66.66.1
# LISTEN_PORT    WireGuard UDP listen port, e.g. 51820
# ENDPOINT       public endpoint for clients, e.g. example.com:51820
# CLIENT_DNS     DNS server handed to clients, e.g. 1.1.1.1
# IP_FORWARDING  yes/no
# STORAGE_MODE   file or sqlite
# GUI_ENABLED    yes/no - whether the web GUI (Phase 3) is used.
#                The privileged agent is ALWAYS installed by
#                install.sh; it only RUNS when GUI_ENABLED=yes.
# AGENT_BIND     address the agent listens on, default 127.0.0.1
# AGENT_PORT     port the agent listens on, default 51822
#                (51820 is WireGuard UDP, 51821 is the wg-easy /
#                TailAdmin demo UI port - both are avoided on purpose)
# GUI_BIND       address the Express backend listens on, default 127.0.0.1
# GUI_PORT       port the Express backend listens on, default 51823
# APP_TITLE      display name shown in the GUI header, default "WireGuard Installer"
# APP_URL        public URL the GUI is reachable at, empty by default
# TRUST_PROXY    yes/no - trust X-Forwarded-* headers from a reverse proxy, default no
# SMTP_HOST      SMTP server hostname, empty = no e-mail sending
# SMTP_PORT      SMTP port, default 587
# SMTP_USER      SMTP login username (empty = no authentication)
# SMTP_FROM      sender address for GUI e-mails
# SMTP_SECURE    none|starttls|tls, default starttls
#                (the SMTP password lives in <base>/smtp-password,
#                mode 600 — never in installer.conf)

# load_config: set defaults, then override from $WG_INSTALLER_CONF
# (or $BASE/installer.conf), then from explicit environment overrides
# used by tests (WG_BASE, WG_IF_OVERRIDE, WG_STORAGE_MODE).
load_config() {
    WG_IF="${WG_IF_OVERRIDE:-wg0}"
    BASE="${WG_BASE:-/etc/wireguard}"
    NETWORK_CIDR="10.66.66.0/24"
    SERVER_IP="10.66.66.1"
    LISTEN_PORT="51820"
    ENDPOINT=""
    CLIENT_DNS="1.1.1.1"
    IP_FORWARDING="yes"
    STORAGE_MODE="${WG_STORAGE_MODE:-file}"
    GUI_ENABLED="no"
    AGENT_BIND="127.0.0.1"
    AGENT_PORT="51822"
    GUI_BIND="127.0.0.1"
    GUI_PORT="51823"
    APP_TITLE="WireGuard Installer"
    APP_URL=""
    TRUST_PROXY="no"
    SMTP_HOST=""
    SMTP_PORT="587"
    SMTP_USER=""
    SMTP_FROM=""
    SMTP_SECURE="starttls"

    local conf_file="${WG_INSTALLER_CONF:-$BASE/installer.conf}"
    CONFIG_FILE="$conf_file"
    if [[ -f "$conf_file" ]]; then
        _parse_config_file "$conf_file"
    fi

    # Re-apply the environment override for the base path, so tests can
    # point the CLI at a temp directory without a config file.
    if [[ -n "${WG_BASE:-}" ]]; then
        BASE="$WG_BASE"
        CONFIG_FILE="${WG_INSTALLER_CONF:-$BASE/installer.conf}"
        if [[ -f "$CONFIG_FILE" ]]; then
            _parse_config_file "$CONFIG_FILE"
            BASE="$WG_BASE"
        fi
    fi

    derive_paths
}

# _parse_config_file <file>: read key=value lines, ignore comments and
# blank lines, accept only known keys, strip surrounding quotes.
_parse_config_file() {
    local file="$1" key value
    while IFS='=' read -r key value || [[ -n "$key" ]]; do
        # Trim surrounding whitespace from the key.
        key="${key#"${key%%[![:space:]]*}"}"
        key="${key%"${key##*[![:space:]]}"}"
        [[ -z "$key" || "$key" == \#* ]] && continue
        value="${value#"${value%%[![:space:]]*}"}"
        value="${value%"${value##*[![:space:]]}"}"
        value="${value%\"}"; value="${value#\"}"
        value="${value%\'}"; value="${value#\'}"
        case "$key" in
            WG_IF) WG_IF="$value" ;;
            BASE) BASE="$value" ;;
            NETWORK_CIDR) NETWORK_CIDR="$value" ;;
            SERVER_IP) SERVER_IP="$value" ;;
            LISTEN_PORT) LISTEN_PORT="$value" ;;
            ENDPOINT) ENDPOINT="$value" ;;
            CLIENT_DNS) CLIENT_DNS="$value" ;;
            IP_FORWARDING) IP_FORWARDING="$value" ;;
            STORAGE_MODE) STORAGE_MODE="$value" ;;
            GUI_ENABLED) GUI_ENABLED="$value" ;;
            AGENT_BIND) AGENT_BIND="$value" ;;
            AGENT_PORT) AGENT_PORT="$value" ;;
            GUI_BIND) GUI_BIND="$value" ;;
            GUI_PORT) GUI_PORT="$value" ;;
            APP_TITLE) APP_TITLE="$value" ;;
            APP_URL) APP_URL="$value" ;;
            TRUST_PROXY) TRUST_PROXY="$value" ;;
            SMTP_HOST) SMTP_HOST="$value" ;;
            SMTP_PORT) SMTP_PORT="$value" ;;
            SMTP_USER) SMTP_USER="$value" ;;
            SMTP_FROM) SMTP_FROM="$value" ;;
            SMTP_SECURE) SMTP_SECURE="$value" ;;
            *) ;; # Unknown keys are ignored on purpose.
        esac
    done < "$file"
}

# derive_paths: everything below BASE is derived, never asked separately.
# The variables set here are globals used by the other lib modules,
# which shellcheck cannot see across files.
# shellcheck disable=SC2034
derive_paths() {
    WG_CONF="$BASE/$WG_IF.conf"
    CLIENTS_DIR="$BASE/clients"
    EXPORTS_DIR="$BASE/exports"
    BACKUPS_DIR="$BASE/backups"
    DB_PATH="$BASE/clients.db"
    AGENT_TOKEN_FILE="$BASE/agent-token.hash"
    AGENT_IDENTITY_SECRET_FILE="$BASE/agent-identity-secret"
    AGENT_INSTALL_DIR="${WG_AGENT_INSTALL_DIR:-/usr/local/lib/wireguard-installer/agent}"
    # Network prefix, e.g. 10.66.66 from 10.66.66.0/24.
    local cidr_ip="${NETWORK_CIDR%%/*}"
    NETWORK_PREFIX="${cidr_ip%.*}"
}

# save_config: write the current settings as key=value data (installer use).
# Uses ${VAR:-default} for every field: callers (install.sh,
# scripts/migrate.sh) do not call load_config first, so under
# `set -u` an unset AGENT_BIND/AGENT_PORT (added in Phase 2) would
# otherwise abort save_config with "unbound variable" and break
# every install/migrate.
save_config() {
    local file="$1"
    mkdir -p "$(dirname "$file")"
    {
        printf 'WG_IF=%s\n' "${WG_IF:-wg0}"
        printf 'BASE=%s\n' "${BASE:-/etc/wireguard}"
        printf 'NETWORK_CIDR=%s\n' "${NETWORK_CIDR:-10.66.66.0/24}"
        printf 'SERVER_IP=%s\n' "${SERVER_IP:-10.66.66.1}"
        printf 'LISTEN_PORT=%s\n' "${LISTEN_PORT:-51820}"
        printf 'ENDPOINT=%s\n' "${ENDPOINT:-}"
        printf 'CLIENT_DNS=%s\n' "${CLIENT_DNS:-1.1.1.1}"
        printf 'IP_FORWARDING=%s\n' "${IP_FORWARDING:-yes}"
        printf 'STORAGE_MODE=%s\n' "${STORAGE_MODE:-file}"
        printf 'GUI_ENABLED=%s\n' "${GUI_ENABLED:-no}"
        printf 'AGENT_BIND=%s\n' "${AGENT_BIND:-127.0.0.1}"
        printf 'AGENT_PORT=%s\n' "${AGENT_PORT:-51822}"
        printf 'GUI_BIND=%s\n' "${GUI_BIND:-127.0.0.1}"
        printf 'GUI_PORT=%s\n' "${GUI_PORT:-51823}"
        printf 'APP_TITLE=%s\n' "${APP_TITLE:-WireGuard Installer}"
        printf 'APP_URL=%s\n' "${APP_URL:-}"
        printf 'TRUST_PROXY=%s\n' "${TRUST_PROXY:-no}"
        printf 'SMTP_HOST=%s\n' "${SMTP_HOST:-}"
        printf 'SMTP_PORT=%s\n' "${SMTP_PORT:-587}"
        printf 'SMTP_USER=%s\n' "${SMTP_USER:-}"
        printf 'SMTP_FROM=%s\n' "${SMTP_FROM:-}"
        printf 'SMTP_SECURE=%s\n' "${SMTP_SECURE:-starttls}"
    } > "$file"
    chmod 600 "$file"
}

# require_config: fail unless a server config exists.
require_config() {
    [[ -f "$WG_CONF" ]] || die "Missing server configuration: $WG_CONF (run install.sh first)."
}

# require_interface: fail unless the WireGuard interface is up.
require_interface() {
    ip link show "$WG_IF" >/dev/null 2>&1 \
        || die "WireGuard interface is not active: $WG_IF"
}
