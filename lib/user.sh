#!/usr/bin/env bash
# lib/user.sh - operator commands for GUI user management.
# Users are created ONLY here (root CLI) or through the agent API
# with users:create. There is NO self-registration in the GUI, and
# creating a WireGuard peer never creates a user: peers and users
# are strictly separate (clients table/files vs users.db).
#
# Roles are data, not code: `wireguard user create-role` registers a new
# role with its permissions in users.db; the agent enforces the
# permissions from the database on every request. The CLI runs as
# root and bypasses GUI permissions by design.
#
# User commands work only when the GUI is enabled (GUI_ENABLED=yes):
# without a GUI there is nobody to log in, so creating users would
# be pointless. The check is enforced here, in the CLI, before the
# Node helper is even started.
# shellcheck shell=bash

# _user_cli: the Node helper behind `wireguard user ...`.
_user_cli() {
    local dir
    dir="$(_agent_dir)"
    if [[ ! -f "$dir/user-cli.js" ]]; then
        log_error "User management helper not found (agent files missing)."
        return 1
    fi
    command -v node >/dev/null 2>&1 || {
        log_error "Node.js is required for user management."
        return 1
    }
    node "$dir/user-cli.js" "$@"
}

# _require_gui: fail unless the GUI is enabled.
_require_gui() {
    if [[ "$GUI_ENABLED" != "yes" ]]; then
        log_error "User management requires the web GUI to be enabled."
        log_error "Run: wireguard gui on"
        return 1
    fi
}

# user_create <username> --role <role> --email <mail> [--password <pw>] [--display-name <name>]
# The e-mail is REQUIRED: every user must have one, because a
# password reset without an address to send it to is pointless.
user_create() {
    _require_gui || return 1
    local username="${1:-}" role="" password="" email="" display_name=""
    shift || true
    while [[ $# -gt 0 ]]; do
        case "$1" in
            "") shift ;;
            --role) role="${2:-}"; shift 2 ;;
            --password) password="${2:-}"; shift 2 ;;
            --email) email="${2:-}"; shift 2 ;;
            --display-name) display_name="${2:-}"; shift 2 ;;
            *) log_error "Unknown option for wireguard user create: $1"; return 1 ;;
        esac
    done
    [[ -n "$username" && -n "$role" && -n "$email" ]] || {
        log_error "Usage: wireguard user create <username> --role <role> --email <mail> [--password <pw>] [--display-name <name>]"
        return 1
    }
    local args=("create" "$username" --role "$role" --email "$email")
    [[ -n "$password" ]] && args+=(--password "$password")
    [[ -n "$display_name" ]] && args+=(--display-name "$display_name")
    _user_cli "${args[@]}"
}

user_list() {
    _require_gui || return 1
    _user_cli list
}

user_set_role() {
    _require_gui || return 1
    local username="${1:-}" role=""
    shift || true
    while [[ $# -gt 0 ]]; do
        case "$1" in
            "") shift ;;
            --role) role="${2:-}"; shift 2 ;;
            *) log_error "Unknown option for wireguard user set-role: $1"; return 1 ;;
        esac
    done
    [[ -n "$username" && -n "$role" ]] || {
        log_error "Usage: wireguard user set-role <username> --role <role>"
        return 1
    }
    _user_cli set-role "$username" --role "$role"
}

# user_set_email <username> <email>: set a user's e-mail address.
# A valid e-mail is required; an empty string no longer clears it
# (every user must keep an address), it fails instead.
user_set_email() {
    _require_gui || return 1
    local username="${1:-}" email="${2-__missing__}"
    # NOTE: ${2-...} (no colon) on purpose — an explicitly empty
    # second argument must reach the Node helper (which rejects it
    # with "E-mail address is required"), not be swallowed here.
    [[ -n "$username" && "$email" != "__missing__" ]] || {
        log_error "Usage: wireguard user set-email <username> <email>"
        return 1
    }
    _user_cli set-email "$username" "$email"
}

# user_create_role <role> --permissions <p1,p2,...> [--description <text>]
user_create_role() {
    _require_gui || return 1
    local role="${1:-}" permissions="" description=""
    shift || true
    while [[ $# -gt 0 ]]; do
        case "$1" in
            "") shift ;;
            --permissions) permissions="${2:-}"; shift 2 ;;
            --description) description="${2:-}"; shift 2 ;;
            *) log_error "Unknown option for wireguard user create-role: $1"; return 1 ;;
        esac
    done
    [[ -n "$role" && -n "$permissions" ]] || {
        log_error "Usage: wireguard user create-role <role> --permissions <p1,p2,...> [--description <text>]"
        return 1
    }
    if [[ -n "$description" ]]; then
        _user_cli create-role "$role" --permissions "$permissions" --description "$description"
    else
        _user_cli create-role "$role" --permissions "$permissions"
    fi
}

user_list_roles() {
    _require_gui || return 1
    _user_cli list-roles
}

user_reset_password() {
    _require_gui || return 1
    local username="${1:-}"
    [[ -n "$username" ]] || {
        log_error "Usage: wireguard user reset-password <username>"
        return 1
    }
    _user_cli reset-password "$username"
}

user_delete() {
    _require_gui || return 1
    local username="${1:-}"
    [[ -n "$username" ]] || {
        log_error "Usage: wireguard user delete <username>"
        return 1
    }
    _user_cli delete "$username"
}

# user_2fa <status|reset> <username> [--yes]: two-factor
# authentication recovery (0.2.13). `status` shows whether a
# user has 2FA enabled and whether the policy requires it;
# `reset` disables 2FA completely (lost authenticator device)
# and needs the explicit --yes — it removes a security control.
user_2fa() {
    _require_gui || return 1
    local sub="${1:-}" username="${2:-}" yes=""
    shift 2 || true
    while [[ $# -gt 0 ]]; do
        case "$1" in
            "") shift ;;
            --yes) yes="--yes"; shift ;;
            *) log_error "Unknown option for wireguard user 2fa: $1"; return 1 ;;
        esac
    done
    [[ "$sub" == "status" || "$sub" == "reset" ]] || {
        log_error "Usage: wireguard user 2fa status <username>|2fa reset <username> --yes"
        return 1
    }
    [[ -n "$username" ]] || {
        log_error "Usage: wireguard user 2fa status <username>|2fa reset <username> --yes"
        return 1
    }
    if [[ -n "$yes" ]]; then
        _user_cli 2fa "$sub" "$username" --yes
    else
        _user_cli 2fa "$sub" "$username"
    fi
}

# user_cmd <create|list|set-role|set-email|create-role|list-roles|reset-password|delete|2fa>: dispatch for `wireguard user ...`.
user_cmd() {
    case "${1:-}" in
        create) shift; user_create "$@" ;;
        list) user_list ;;
        set-role) shift; user_set_role "$@" ;;
        set-email) shift; user_set_email "$@" ;;
        create-role) shift; user_create_role "$@" ;;
        list-roles) user_list_roles ;;
        reset-password) user_reset_password "${2:-}" ;;
        delete) user_delete "${2:-}" ;;
        2fa) shift; user_2fa "$@" ;;
        *) log_error "Unknown user command: ${1:-} (expected create|list|set-role|set-email|create-role|list-roles|reset-password|delete|2fa)"; return 1 ;;
    esac
}
