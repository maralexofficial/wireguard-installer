#!/usr/bin/env bash
# lib/agent.sh - operator commands for the privileged agent and the
# web GUI toggle. The agent itself is Node.js (agent/server.js);
# this file only manages its token, its systemd service and the
# GUI_ENABLED setting. It never prints a token except once, at
# creation/rotation time, and never prints the token hash.
# shellcheck shell=bash

# _agent_dir: where the agent code lives. Installed location first,
# then the checkout next to this repo (development / tests).
_agent_dir() {
    if [[ -d "$AGENT_INSTALL_DIR" && -f "$AGENT_INSTALL_DIR/server.js" ]]; then
        printf '%s' "$AGENT_INSTALL_DIR"
        return 0
    fi
    local here
    here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
    if [[ -f "$here/agent/server.js" ]]; then
        printf '%s' "$here/agent"
        return 0
    fi
    printf '%s' "$AGENT_INSTALL_DIR"
}

# _agent_has_systemctl: 0 when systemctl exists and systemd is
# running. WG_AGENT_FORCE_SYSTEMCTL=1 overrides the systemd check
# (tests only, where systemctl is a mock).
_agent_has_systemctl() {
    command -v systemctl >/dev/null 2>&1 \
        && { [[ -d /run/systemd/system ]] || [[ "${WG_AGENT_FORCE_SYSTEMCTL:-0}" == "1" ]]; }
}

# _agent_service_state: "active"/"inactive" (or "unknown" without
# systemctl). Never fails the caller.
_agent_service_state() {
    if ! _agent_has_systemctl; then
        printf 'unknown (no systemd)'
        return 0
    fi
    if systemctl is-active --quiet wireguard-agent 2>/dev/null; then
        printf 'active'
    else
        printf 'inactive'
    fi
}

_agent_service_enabled() {
    if ! _agent_has_systemctl; then
        printf 'unknown'
        return 0
    fi
    if systemctl is-enabled --quiet wireguard-agent 2>/dev/null; then
        printf 'enabled'
    else
        printf 'disabled'
    fi
}

# set_config_key <key> <value>: replace or append one key=value line
# in $CONFIG_FILE, preserving every other line. Values here are
# only "yes"/"no", so no quoting is needed.
set_config_key() {
    local key="$1" value="$2" tmp
    [[ -f "$CONFIG_FILE" ]] || die "Missing installer configuration: $CONFIG_FILE (run install.sh first)."
    tmp="$(mktemp "$BASE/.installer.conf.XXXXXX")"
    if grep -q "^${key}=" "$CONFIG_FILE"; then
        sed "s/^${key}=.*/${key}=${value}/" "$CONFIG_FILE" > "$tmp"
    else
        cp "$CONFIG_FILE" "$tmp"
        printf '%s=%s\n' "$key" "$value" >> "$tmp"
    fi
    install -m 600 "$tmp" "$CONFIG_FILE"
    rm -f "$tmp"
}

# _new_token: print a fresh token (64 hex chars) to stdout.
_new_token() {
    openssl rand -hex 32
}

# _grant_gui_read <file>: grant the backend user (group
# wireguard-gui, ${WEB_USER}) read access to a file the Express
# backend needs (agent token, identity secret). Runs at creation
# time so the grant can never go stale: the installer creates the
# token AFTER the install-time grant ran (web_install), and a
# manual token-create/rotate would otherwise leave the backend
# locked out until the next `wireguard gui on`. Skipped silently when
# the group does not exist (CLI-only install, no GUI user yet).
# The token hash stays 600 root-only — only the agent reads it.
_grant_gui_read() {
    local f="$1" gui_group="${WEB_USER:-wireguard-gui}"
    if ! getent group "$gui_group" >/dev/null 2>&1; then
        return 0
    fi
    chgrp "$gui_group" "$f" 2>/dev/null || true
    chmod 640 "$f" 2>/dev/null || true
}

# _ensure_identity_secret: create the shared HMAC secret used to
# sign user identity tokens (Dual-Check), <base>/agent-identity-secret,
# mode 600, if it does not exist yet. The secret is never printed
# and never logged. Express (Phase 3) reads it to sign identity
# tokens; the agent reads it to verify them. Created together with
# the agent token so the two are never out of sync.
_ensure_identity_secret() {
    if [[ -f "$AGENT_IDENTITY_SECRET_FILE" ]]; then
        chmod 600 "$AGENT_IDENTITY_SECRET_FILE" 2>/dev/null || true
        _grant_gui_read "$AGENT_IDENTITY_SECRET_FILE"
        return 0
    fi
    openssl rand -hex 32 > "$AGENT_IDENTITY_SECRET_FILE"
    chmod 600 "$AGENT_IDENTITY_SECRET_FILE"
    _grant_gui_read "$AGENT_IDENTITY_SECRET_FILE"
}

# agent_identity_secret_rotate: replace the shared HMAC secret.
# All identity tokens signed with the old secret stop working
# immediately (the agent reads the file on every request). Express
# must re-read it after rotation.
agent_identity_secret_rotate() {
    openssl rand -hex 32 > "$AGENT_IDENTITY_SECRET_FILE"
    chmod 600 "$AGENT_IDENTITY_SECRET_FILE"
    _grant_gui_read "$AGENT_IDENTITY_SECRET_FILE"
    _audit_token_action "identity-secret-rotate"
    log_info "Identity secret rotated. Express must re-read it; all outstanding identity tokens are invalid."
}

# _store_token <token>: store only the SHA-256 hash (mode 600).
# The plain token is ALSO written to <base>/agent-token (mode 600):
# the Express backend needs it to authenticate to the agent, and
# there is no other way for it to learn the token (it is shown
# once at creation/rotation and never stored anywhere else). The
# file has the same trust level as <base>/agent-identity-secret —
# root only by default; the web installer grants the wireguard-gui
# group read access (640). The token itself is never logged.
_store_token() {
    local token="$1" hash plain
    hash="$(printf '%s' "$token" | sha256sum | awk '{ print $1 }')"
    printf '%s\n' "$hash" > "$AGENT_TOKEN_FILE"
    chmod 600 "$AGENT_TOKEN_FILE"
    plain="${AGENT_TOKEN_FILE%.hash}"
    printf '%s\n' "$token" > "$plain"
    chmod 600 "$plain"
    _grant_gui_read "$plain"
}

# cli_audit <action> <client> <detail>: append one row to the audit log
# (<base>/audit.db, audit_log table) via the sqlite3 CLI. Best effort:
# a missing sqlite3 binary or a failed insert never blocks the action.
# The token itself is never written; only the action and the hash
# fingerprint. The audit log is independent of client storage (files).
cli_audit() {
    local action="$1" client="${2:-}" detail="${3:-}" now
    command -v sqlite3 >/dev/null 2>&1 || return 0
    now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    sqlite3 "$BASE/audit.db" \
        "CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, client TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
         INSERT INTO audit_log (action, client, detail, created_at) VALUES ('$(sql_escape "$action")', '$(sql_escape "$client")', '$(sql_escape "$detail")', '$now');" >/dev/null 2>&1 || true
    chmod 600 "$BASE/audit.db" 2>/dev/null || true
}

# _audit_token_action <action>: audit a token change. The token
# itself is never written; only the action and the hash fingerprint.
_audit_token_action() {
    local action="$1" fingerprint=""
    if [[ -f "$AGENT_TOKEN_FILE" ]]; then
        fingerprint="$(head -c 8 "$AGENT_TOKEN_FILE" 2>/dev/null || true)"
    fi
    cli_audit "$action" "" "actor=$fingerprint" 2>/dev/null || true
    printf 'agent: %s (actor=%s)\n' "$action" "$fingerprint" >&2
}

# agent_token_create [--force]: create a token, print it ONCE.
# Refuses when a token already exists (use token-rotate instead),
# unless --force is given.
agent_token_create() {
    if [[ -f "$AGENT_TOKEN_FILE" && "${1:-}" != "--force" ]]; then
        log_error "An agent token already exists. Use: wireguard agent token-rotate"
        return 1
    fi
    local token
    token="$(_new_token)"
    _store_token "$token"
    _ensure_identity_secret
    _audit_token_action "token-create"
    printf 'Agent token (shown once - save it now, it cannot be shown again):\n%s\n' "$token"
}

# agent_token_rotate: replace the token; the old one stops working
# immediately (the agent reads the hash file on every request).
agent_token_rotate() {
    local token
    token="$(_new_token)"
    _store_token "$token"
    _audit_token_action "token-rotate"
    printf 'New agent token (shown once - save it now, it cannot be shown again):\n%s\n' "$token"
}

# agent_status: installed / GUI / service / token state. Never
# prints a token or its hash, only whether one exists.
agent_status() {
    local dir installed token_state identity_state
    dir="$(_agent_dir)"
    if [[ -f "$dir/server.js" ]]; then
        installed="yes ($dir)"
    else
        installed="no"
    fi
    if [[ -f "$AGENT_TOKEN_FILE" ]]; then
        token_state="present"
    else
        token_state="absent"
    fi
    if [[ -f "$AGENT_IDENTITY_SECRET_FILE" ]]; then
        identity_state="present"
    else
        identity_state="absent"
    fi
    printf 'Agent installed: %s\n' "$installed"
    printf 'GUI enabled:   %s\n' "$GUI_ENABLED"
    printf 'Agent service: %s (%s)\n' "$(_agent_service_state)" "$(_agent_service_enabled)"
    printf 'Agent token:   %s\n' "$token_state"
    printf 'Identity secret: %s\n' "$identity_state"
    printf 'Agent listen:  %s:%s\n' "$AGENT_BIND" "$AGENT_PORT"
}

# _agent_service <action>: systemctl start/stop/restart for the agent.
_agent_service() {
    local action="$1"
    if ! _agent_has_systemctl; then
        log_error "systemd is required to manage the agent service."
        return 1
    fi
    systemctl "$action" wireguard-agent
}

agent_start() { _agent_service start; }
agent_stop() { _agent_service stop; }
agent_restart() { _agent_service restart; }

# gui_on: enable the GUI: set GUI_ENABLED=yes, enable+start the
# agent, create a token if none exists (printed once), and create
# the initial superadmin account (username "superadmin", default
# password, must be changed on first login) if no users exist yet.
# The superadmin uses fixed example credentials (superadmin /
# superadmin, superadmin@local) — see agent/lib/users.js.
gui_on() {
    set_config_key GUI_ENABLED yes
    GUI_ENABLED="yes"
    if ! _agent_has_systemctl; then
        log_error "systemd is required to run the agent; GUI flag set, but the agent cannot be started here."
        return 1
    fi
    systemctl enable --now wireguard-agent
    if [[ ! -f "$AGENT_TOKEN_FILE" ]]; then
        echo "No agent token yet - creating one:"
        agent_token_create
    else
        echo "Agent token already exists (unchanged)."
    fi
    _ensure_identity_secret
    web_enable
    local dir
    dir="$(_agent_dir)"
    if command -v node >/dev/null 2>&1 && [[ -f "$dir/user-cli.js" ]]; then
        node "$dir/user-cli.js" ensure-superadmin
    else
        log_error "Node.js is required to create the initial superadmin account."
    fi
    log_info "GUI enabled. The agent is running."
}

# gui_off: disable the GUI: stop+disable the agent, set the flag.
# The token is kept, so re-enabling does not need a new token.
gui_off() {
    set_config_key GUI_ENABLED no
    GUI_ENABLED="no"
    if _agent_has_systemctl; then
        systemctl disable --now wireguard-agent || true
    fi
    web_disable
    log_info "GUI disabled. The agent is stopped."
}

gui_status() {
    printf 'GUI enabled: %s\n' "$GUI_ENABLED"
    agent_status
}

# gui_cmd <on|off|status>: dispatch for `wireguard gui ...`.
gui_cmd() {
    case "${1:-}" in
        on) gui_on ;;
        off) gui_off ;;
        status|"") gui_status ;;
        *) log_error "Unknown gui command: ${1:-} (expected on|off|status)"; return 1 ;;
    esac
}

# agent_cmd <status|start|stop|restart|token-create|token-rotate|identity-secret-rotate>.
agent_cmd() {
    case "${1:-}" in
        status) agent_status ;;
        start) agent_start ;;
        stop) agent_stop ;;
        restart) agent_restart ;;
        token-create) agent_token_create "${2:-}" ;;
        token-rotate) agent_token_rotate ;;
        identity-secret-rotate) agent_identity_secret_rotate ;;
        *) log_error "Unknown agent command: ${1:-} (expected status|start|stop|restart|token-create|token-rotate|identity-secret-rotate)"; return 1 ;;
    esac
}
