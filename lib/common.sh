#!/usr/bin/env bash
# lib/common.sh - shared helpers: logging, root/lock handling,
# validation and backups. No WireGuard-specific logic lives here.
# shellcheck shell=bash

# Print an informational message to stdout.
log_info() {
    printf '%s\n' "$*"
}

# Print an error message to stderr.
log_error() {
    printf 'ERROR: %s\n' "$*" >&2
}

# Print an error and exit with status 1.
die() {
    log_error "$*"
    exit 1
}

# Progress reporting — numbered steps plus a heartbeat for long
# commands, so a silent download / npm ci / frontend build never
# looks like a crashed script. The output is plain text only, no
# carriage returns, no ANSI escapes: it stays readable (and
# grep-able) when the script is piped through a one-liner or
# captured to a log. On a TTY the same lines are printed — a
# heartbeat line is unambiguous in every mode, including when
# stdout is redirected.
# Each script carries its own copy: install.sh needs the helpers
# before its bootstrap (lib/ is not downloaded yet), update.sh is
# standalone, and this file serves the CLI (lib/migrate.sh,
# lib/web.sh). Small duplication, consistent style.
PROGRESS_TOTAL=0
PROGRESS_STEP=0
PROGRESS_START=0

progress_begin() { # progress_begin <total>
    PROGRESS_TOTAL="$1"
    PROGRESS_STEP=0
    PROGRESS_START="$(date +%s)"
}

progress_step() { # progress_step <label>
    PROGRESS_STEP=$((PROGRESS_STEP + 1))
    PROGRESS_START="$(date +%s)"
    printf '[%s/%s] %s...\n' "$PROGRESS_STEP" "$PROGRESS_TOTAL" "$1"
}

progress_done() { # progress_done
    local now elapsed
    now="$(date +%s)"
    elapsed=$((now - PROGRESS_START))
    printf '[%s/%s] done (%ss)\n' "$PROGRESS_STEP" "$PROGRESS_TOTAL" "$elapsed"
}

_progress_heartbeat() { # _progress_heartbeat <label> <pid>
    local label="$1" pid="$2" start now
    start="$(date +%s)"
    while kill -0 "$pid" 2>/dev/null; do
        sleep 15
        kill -0 "$pid" 2>/dev/null || break
        now="$(date +%s)"
        printf '%s... still running (%ss)\n' "$label" "$((now - start))"
    done
}

# run_long <label> <cmd...>: run a long command with a heartbeat
# line every 15s while it runs. Returns the command's exit status.
# Keep the command's own output redirection INSIDE the command
# (e.g. inside a `bash -c '... >/dev/null 2>&1'` or a helper
# function), so the heartbeat still reaches the terminal.
run_long() {
    local label="$1" pid hb rc=0
    shift
    "$@" &
    pid=$!
    _progress_heartbeat "$label" "$pid" &
    hb=$!
    wait "$pid" || rc=$?
    kill "$hb" 2>/dev/null || true
    wait "$hb" 2>/dev/null || true
    return "$rc"
}

# cidr_network <ip> <prefix>: network address, e.g. 10.66.66.1/24 -> 10.66.66.0.
cidr_network() {
    local ip="$1" prefix="$2" a b c d n mask
    IFS='.' read -r a b c d <<< "$ip"
    n=$(( (a << 24) + (b << 16) + (c << 8) + d ))
    if [[ "$prefix" -eq 0 ]]; then
        mask=0
    else
        mask=$(( (0xFFFFFFFF << (32 - prefix)) & 0xFFFFFFFF ))
    fi
    n=$(( n & mask ))
    printf '%d.%d.%d.%d\n' $(( (n >> 24) & 255 )) $(( (n >> 16) & 255 )) $(( (n >> 8) & 255 )) $(( n & 255 ))
}

# parse_interface_value <conf> <key>: value of a key in the
# [Interface] section of a WireGuard config only (stops at the
# first [Peer]). Shared by install.sh (adopting an existing
# config) and lib/migrate.sh.
parse_interface_value() {
    local conf="$1" key="$2"
    awk -v key="$key" '
    /^\[Interface\]/ { in_if=1; next }
    /^\[/ { in_if=0 }
    in_if && $1 == key { sub(/^[^=]*= */, ""); print; exit }
    ' "$conf"
}

# Require root, unless WG_SKIP_ROOT_CHECK=1 (used by tests only).
require_root() {
    if [[ "${WG_SKIP_ROOT_CHECK:-0}" != "1" ]] && [[ "$EUID" -ne 0 ]]; then
        die "Run as root."
    fi
}

# Acquire an exclusive lock so two wg invocations cannot race.
# The lock file can be overridden with WG_LOCK_FILE (tests).
# Callers must keep file descriptor 9 open for the process lifetime.
# The wait is bounded (WG_LOCK_TIMEOUT seconds, default 10): a
# stuck lock fails instead of deadlocking forever.
acquire_lock() {
    local lock_file="${WG_LOCK_FILE:-/run/lock/wg-client-manager.lock}"
    local lock_dir
    lock_dir="$(dirname "$lock_file")"
    if [[ ! -d "$lock_dir" ]]; then
        mkdir -p "$lock_dir" 2>/dev/null || true
    fi
    # Test the open in a subshell first: a failed redirection on `exec`
    # is fatal for the shell, and putting 2>/dev/null on the exec line
    # itself would redirect this shell's stderr to /dev/null forever.
    if ! (exec 9>"$lock_file") 2>/dev/null; then
        die "Cannot open lock file: $lock_file"
    fi
    exec 9>"$lock_file"
    flock -w "${WG_LOCK_TIMEOUT:-10}" -x 9 2>/dev/null || die "Cannot acquire lock: $lock_file"
}

# Client names: 1-32 chars, letters, digits, hyphen, underscore.
valid_name() {
    [[ "$1" =~ ^[a-zA-Z0-9_-]{1,32}$ ]]
}

# A dotted-quad IPv4 address, each octet 0-255.
valid_ip() {
    local ip="$1" a b c d
    [[ "$ip" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
    a="${BASH_REMATCH[1]}"; b="${BASH_REMATCH[2]}"
    c="${BASH_REMATCH[3]}"; d="${BASH_REMATCH[4]}"
    for octet in "$a" "$b" "$c" "$d"; do
        [[ "$octet" -le 255 ]] || return 1
    done
    return 0
}

# A CIDR such as 10.66.66.0/24. Host bits are not checked here.
valid_cidr() {
    local cidr="$1" ip prefix
    [[ "$cidr" =~ ^([0-9.]+)/([0-9]{1,2})$ ]] || return 1
    ip="${BASH_REMATCH[1]}"; prefix="${BASH_REMATCH[2]}"
    valid_ip "$ip" || return 1
    [[ "$prefix" -ge 0 && "$prefix" -le 32 ]] || return 1
    return 0
}

# A TCP/UDP port number, 1-65535.
valid_port() {
    [[ "$1" =~ ^[0-9]+$ ]] && [[ "$1" -ge 1 && "$1" -le 65535 ]]
}

# An endpoint of the form host:port (host may be a name or an IP).
valid_endpoint() {
    local endpoint="$1" host port
    [[ "$endpoint" =~ ^([^:]+):([0-9]+)$ ]] || return 1
    host="${BASH_REMATCH[1]}"; port="${BASH_REMATCH[2]}"
    [[ -n "$host" ]] || return 1
    valid_port "$port"
}

# Timestamped backup of the server config into $BACKUPS_DIR.
# Requires WG_CONF and BACKUPS_DIR from lib/config.sh.
backup_config() {
    local stamp
    stamp="$(date +%Y%m%d-%H%M%S)"
    mkdir -p "$BACKUPS_DIR"
    cp -a "$WG_CONF" "$BACKUPS_DIR/$WG_IF.conf.$stamp" \
        || die "Failed to back up server configuration."
}

# Validate a candidate server config with wg-quick strip in a temp dir.
# Returns 0 when the config parses, 1 otherwise. Never logs key material.
validate_config() {
    local file="$1" tmpdir
    tmpdir="$(mktemp -d)"
    cp "$file" "$tmpdir/$WG_IF.conf"
    if wg-quick strip "$tmpdir/$WG_IF.conf" >/dev/null 2>&1; then
        rm -rf "$tmpdir"
        return 0
    fi
    rm -rf "$tmpdir"
    return 1
}

# A WireGuard public key: 44 base64 chars ending in '='.
valid_public_key() {
    [[ "$1" =~ ^[A-Za-z0-9+/]{43}=$ ]]
}

# Escape a value for use inside a single-quoted SQLite string literal.
sql_escape() {
    printf '%s' "${1//\'/\'\'}"
}

# Escape a value for use inside a JSON string (names, IPs and
# hostnames are already restricted, but never trust that blindly).
json_escape() {
    local s="$1"
    s="${s//\\/\\\\}"
    s="${s//\"/\\\"}"
    s="${s//$'\t'/\\t}"
    s="${s//$'\r'/\\r}"
    s="${s//$'\n'/\\n}"
    printf '%s' "$s"
}
