#!/usr/bin/env bash
# install.sh - interactive installer for wireguard-installer.
# Asks for every setting (Enter accepts the default), writes the
# settings as data to <base>/installer.conf, generates the server keys
# and wg0.conf, and installs the `wg` CLI.
# Only the BASE path is asked as a path; clients/exports/backups,
# the config and the database are always derived from it.
# THE PRIVILEGED AGENT IS ALWAYS INSTALLED (agent files + systemd
# unit), even when the web GUI is not used. The agent service only
# RUNS when the GUI is enabled (GUI_ENABLED=yes); with GUI off it is
# installed but disabled and stopped. See README.md.
# The same holds for the web GUI files (Express backend + React
# app): always installed, service only runs when the GUI is enabled.
# Dry run: WG_INSTALL_DRY_RUN=1 skips apt, sysctl and systemd and
# installs the CLI into $BASE/.dry-run instead of /usr/local.
# install.sh is a FIRST-TIME installer only. It NEVER overwrites a
# WireGuard config that already has peers: a fresh install rewrites
# wg0.conf from scratch ([Interface] only), which would silently
# delete every peer and kill all running tunnels on a host that
# already runs WireGuard. Such a host is ADOPTED instead: install.sh
# installs the CLI/agent/GUI on top of the existing config
# (installer.conf is created from the detected values, wg0.conf is
# never touched, wg-quick is never restarted) and prints
# `wireguard migrate` as the next step — the subcommand adopts the
# existing peers into management. When installer.conf already
# exists, install.sh detects that adopted install and installs the
# CLI/agent/GUI on top of it instead of a fresh install
# (finish_after_migrate). An installation that already has the CLI
# installed is refused outright — updates go through update.sh
# (see refuse_if_installed).
# In remote (one-liner) mode the downloaded repo is extracted to
# ./wireguard-installer in the directory where the one-liner runs —
# never under /tmp — and it stays there, on success and on every
# abort path: it is the user's copy of the repo. Only the tarball
# itself lives briefly in a temp directory, removed by the EXIT
# trap. Re-running the one-liner replaces a previous download
# (recognised by the .wireguard-installer-downloaded marker); a
# directory of that name without the marker is never touched.
set -Eeuo pipefail
umask 077

# Progress reporting — numbered steps plus a heartbeat for long
# commands, so a silent download / npm ci / frontend build never
# looks like a crashed script. The output is plain text only, no
# carriage returns, no ANSI escapes: it stays readable (and
# grep-able) when the script is piped through a one-liner or
# captured to a log. On a TTY the same lines are printed — a
# heartbeat line is unambiguous in every mode, including when
# stdout is redirected.
# This file needs the helpers before its bootstrap (lib/ is not
# downloaded yet); lib/common.sh and update.sh carry an identical
# copy. Small duplication, consistent style.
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
# Keep the command's own output redirection INSIDE the command,
# so the heartbeat still reaches the terminal.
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

# Remote one-liner bootstrap (same pattern as docker-watchdog):
# this file is both the installer and its own bootstrap. Run from a
# local clone it uses the repo next to it; run via
#   curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/install.sh | sudo bash
# it downloads the repo tarball, extracts it to ./wireguard-installer
# in the directory where the one-liner runs (never under /tmp) and
# runs the real installer from there. One tarball = one
# consistent snapshot; nothing is fetched per-file afterwards.
# The download + extraction are the only actions before the
# existing-install checks in main() — they touch nothing outside
# the current directory and the tarball temp dir. Order: download
# -> reinstall refusal -> adopted-install detection -> peer
# adoption (install on top, never abort) -> prompts/apt/writes.
REPOSITORY="https://github.com/maralexofficial/wireguard-installer"
REF="${WG_INSTALL_REF:-main}"
ARCHIVE_URL="${WG_INSTALL_ARCHIVE_URL:-$REPOSITORY/archive/$REF.tar.gz}"
SCRIPT_DIR=""
TEMP_DIR=""
# CWD: the directory the one-liner runs in (captured before any
# cd; install.sh does not cd, but be safe). In remote mode the
# extracted tree lands in $CWD/wireguard-installer.
CWD="$(pwd -P)"
# DOWNLOAD_MARKER: written into the extracted tree at download
# time. A later one-liner run recognises its own previous download
# by this file and replaces it; a directory of the same name
# without the marker is never deleted.
DOWNLOAD_MARKER=".wireguard-installer-downloaded"
cleanup_temp_dir() {
    [[ -n "$TEMP_DIR" ]] && rm -rf -- "$TEMP_DIR"
    # Always succeed: under `set -e` a failing last command here
    # would abort the EXIT trap (on_exit) with a spurious exit 1
    # on every local-mode run, where TEMP_DIR is empty.
    return 0
}
# SUPERADMIN_OUTPUT: the one-time output of `user-cli.js
# ensure-superadmin` (username + generated initial password),
# captured at creation time and shown in the final summary
# (print_summary). SUPERADMIN_SHOWN=1 once the summary printed
# it. The password lives only in this shell variable for the
# duration of the run — never in a file, never in a log.
# on_exit: runs on EVERY exit (success or abort). It cleans the
# temp dir, and — the safety net for `set -e` — if the install
# aborted AFTER the superadmin was created but BEFORE the
# summary printed the credentials, the credentials are printed
# here instead, so the operator is never left with an account
# whose random password nobody knows.
SUPERADMIN_OUTPUT=""
SUPERADMIN_SHOWN=0
# superadmin_output_has_password: the captured ensure-superadmin
# output only contains credentials when an account was actually
# created — on an adopted install it says "Users already exist"
# instead, and that line must never be shown as credentials.
superadmin_output_has_password() {
    [[ "${SUPERADMIN_OUTPUT:-}" == *"Initial password (shown once"* ]]
}
on_exit() {
    # Preserve the script's exit status: a trap that ends
    # non-zero would change it (the `if` below is false on a
    # normal run, which made install.sh exit 1). Capture it
    # first, return it last.
    local rc=$?
    cleanup_temp_dir
    if superadmin_output_has_password && [[ "${SUPERADMIN_SHOWN:-0}" == "0" ]]; then
        echo
        echo "NOTE: the install did not reach its final summary, but the"
        echo "initial superadmin account was already created. Save these"
        echo "credentials now — they are shown only this once:"
        printf '%s\n' "$SUPERADMIN_OUTPUT"
        SUPERADMIN_SHOWN=1
    fi
    return "$rc"
}
# GUI_ANSWERED=1 when the GUI yes/no question was already asked
# (normal prompt flow); finish_after_migrate() reuses that answer
# instead of asking again.
GUI_ANSWERED=0

# A dry run changes nothing on the system (no apt, no sysctl, no
# systemd; it only writes the chosen base and .dry-run records), so
# it needs no root either — the same escape hatch the test suite
# uses for its mocked runs. A real install still requires root.
[[ "${WG_INSTALL_DRY_RUN:-0}" == "1" ]] || [[ "${WG_SKIP_ROOT_CHECK:-0}" == "1" ]] || [[ $EUID -eq 0 ]] || { echo "ERROR: Run as root."; exit 1; }

# Resolve the directory of this script, if it was run from a file
# (empty when piped in via stdin, e.g. the one-liner above).
_script_path="${BASH_SOURCE[0]:-}"
if [[ -n "$_script_path" && -f "$_script_path" ]]; then
    SCRIPT_DIR="$(cd -- "$(dirname -- "$_script_path")" && pwd -P)"
fi

# Local clone? The repo must sit next to this file.
if [[ -n "$SCRIPT_DIR" \
    && -f "$SCRIPT_DIR/lib/common.sh" \
    && -f "$SCRIPT_DIR/bin/wireguard" \
    && -f "$SCRIPT_DIR/agent/server.js" ]]; then
    : # local mode: SCRIPT_DIR stays as-is, no download.
else
    # Remote mode: download + extract, then continue with the
    # extracted tree as SCRIPT_DIR. The tarball goes to a temp
    # directory (transient, removed by the EXIT trap); the
    # extracted tree goes to ./wireguard-installer in the
    # directory where the one-liner runs, and stays there — on
    # success and on every abort path.
    command -v curl >/dev/null 2>&1 || { echo "ERROR: curl is required for remote installation."; exit 1; }
    command -v tar >/dev/null 2>&1 || { echo "ERROR: tar is required for remote installation."; exit 1; }
    [[ "$REF" =~ ^[A-Za-z0-9._/-]+$ && "$REF" != *".."* ]] || { echo "ERROR: Invalid source ref: $REF"; exit 1; }
    [[ -w "$CWD" ]] || { echo "ERROR: Current directory is not writable: $CWD"; exit 1; }
    _dest="$CWD/wireguard-installer"
    if [[ -e "$_dest" || -L "$_dest" ]]; then
        if [[ -f "$_dest/$DOWNLOAD_MARKER" ]]; then
            # Our own previous download: replace it with a fresh copy.
            rm -rf -- "$_dest"
        else
            # A directory we did not create: never delete it.
            echo "ERROR: $_dest already exists and was not created by this installer."
            echo "Move it aside or delete it before running the one-liner again."
            exit 1
        fi
    fi
    echo "Downloading wireguard-installer from GitHub ($REF)..."
    TEMP_DIR="$(mktemp -d)"
    trap 'cleanup_temp_dir' EXIT
    mkdir -p "$TEMP_DIR/source"
    run_long "Downloading wireguard-installer from GitHub ($REF)" curl --fail --silent --show-error --location "$ARCHIVE_URL" -o "$TEMP_DIR/wireguard-installer.tar.gz" \
        || { echo "ERROR: Could not download the repository archive from GitHub."; exit 1; }
    tar -xzf "$TEMP_DIR/wireguard-installer.tar.gz" --strip-components=1 -C "$TEMP_DIR/source" \
        || { echo "ERROR: Could not extract the downloaded repository archive."; exit 1; }
    for _f in lib/common.sh lib/config.sh bin/wireguard agent/server.js install.sh VERSION; do
        [[ -f "$TEMP_DIR/source/$_f" ]] || { echo "ERROR: Downloaded archive is incomplete (missing $_f)."; exit 1; }
    done
    mv "$TEMP_DIR/source" "$_dest" \
        || { echo "ERROR: Could not move the downloaded repository to $_dest."; exit 1; }
    touch "$_dest/$DOWNLOAD_MARKER"
    SCRIPT_DIR="$_dest"
fi

# Install the exit handler (replaces the remote-mode cleanup-only
# trap above — on_exit includes the temp-dir cleanup).
trap 'on_exit' EXIT

VERSION="$(cat "$SCRIPT_DIR/VERSION" 2>/dev/null || echo "0.2.11")"
DRY_RUN="${WG_INSTALL_DRY_RUN:-0}"

# shellcheck source=/dev/null
source "$SCRIPT_DIR/lib/common.sh"
# shellcheck source=/dev/null
source "$SCRIPT_DIR/lib/config.sh"
# shellcheck source=/dev/null
source "$SCRIPT_DIR/lib/agent.sh"
# shellcheck source=/dev/null
source "$SCRIPT_DIR/lib/web.sh"

# ask <prompt> <default> [env_var]: read one answer, Enter = default.
# An environment variable, when set, wins (used by tests).
# When stdin is not a terminal (scripted/CI run, piped stdin) and no
# env var is set, do NOT block on read: return the default immediately.
# Otherwise a prompt with an open, never-closing stdin pipe hangs
# forever instead of falling back to the default.
ask() {
    local prompt="$1" default="$2" env_var="${3:-}" answer=""
    if [[ -n "$env_var" && -n "${!env_var:-}" ]]; then
        printf '%s\n' "${!env_var}"
        return 0
    fi
    if [[ ! -t 0 ]]; then
        printf '%s\n' "$default"
        return 0
    fi
    read -r -p "$prompt [$default]: " answer
    [[ -z "$answer" ]] && answer="$default"
    printf '%s\n' "$answer"
}

ask_yes_no() {
    local prompt="$1" default="$2" env_var="${3:-}" answer=""
    if [[ -n "$env_var" && -n "${!env_var:-}" ]]; then
        printf '%s\n' "${!env_var}"
        return 0
    fi
    if [[ ! -t 0 ]]; then
        printf '%s\n' "$default"
        return 0
    fi
    read -r -p "$prompt (yes/no) [$default]: " answer
    [[ -z "$answer" ]] && answer="$default"
    printf '%s\n' "$answer"
}

detect_public_ip() {
    local ip=""
    if command -v curl >/dev/null 2>&1; then
        ip="$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)"
    fi
    printf '%s' "$ip"
}

# refuse_if_installed <base>: refuse a silent reinstall when an
# installation already exists at <base> (installer.conf plus the
# installed CLI). Re-running install.sh would silently re-ask every
# question and leave the running agent/GUI on the old code, so an
# existing installation is updated with update.sh instead. Returns
# 0 when no install exists (proceed), 1 on refusal. An
# adopted-but-not-installed host (installer.conf exists, no CLI
# yet — e.g. after `wireguard migrate`, or after a dry run) is NOT
# refused: install proceeds via finish_after_migrate().
refuse_if_installed() {
    local base="$1" wg_bin legacy_bin found_bin
    wg_bin="${WG_INSTALL_PREFIX:-/usr/local}/bin/wireguard"
    legacy_bin="${WG_INSTALL_PREFIX:-/usr/local}/bin/wg"
    found_bin=""
    [[ -x "$wg_bin" ]] && found_bin="$wg_bin"
    [[ -z "$found_bin" && -x "$legacy_bin" ]] && found_bin="$legacy_bin"
    if [[ -f "$base/installer.conf" && -n "$found_bin" ]]; then
        printf 'ERROR: wireguard-installer is already installed (found %s/installer.conf and %s).\n' "$base" "$found_bin"
        printf 'Re-running install.sh would silently re-ask every question and leave the running agent/GUI on the old code.\n'
        printf 'Update instead:\n'
        printf '  curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/update.sh | sudo bash\n'
        return 1
    fi
    return 0
}

# adopt_existing_config <base> <if>: adopt an existing wg0.conf
# with peers as the install base. The config is the truth: its
# Address/ListenPort/PrivateKey are parsed (never regenerated,
# never rewritten) and installer.conf is written from the detected
# values. Only endpoint, DNS, IP forwarding and the GUI choice are
# asked — answers already given (second guard: the prompt flow ran
# first) or environment variables are reused instead of asking
# again. wg0.conf is NEVER written here and wg-quick is NEVER
# restarted — the tunnels keep running. The peers themselves are
# adopted later with `wireguard migrate` (see adopt_finish).
adopt_existing_config() {
    local base="$1" iface="$2"
    local conf="$base/$iface.conf"
    local address listen_port server_private server_ip prefix network
    address="$(parse_interface_value "$conf" "Address")"
    listen_port="$(parse_interface_value "$conf" "ListenPort")"
    server_private="$(parse_interface_value "$conf" "PrivateKey")"
    if [[ -z "$address" || -z "$listen_port" || -z "$server_private" ]]; then
        echo "ERROR: Cannot adopt $conf: Address, ListenPort and PrivateKey are required in [Interface]."
        exit 1
    fi
    server_ip="${address%%/*}"
    prefix="${address##*/}"
    network="$(cidr_network "$server_ip" "$prefix")"
    WG_IF="$iface"
    BASE="$base"
    NETWORK_CIDR="$network/$prefix"
    SERVER_IP="$server_ip"
    LISTEN_PORT="$listen_port"
    WG_CONF="$conf"
    derive_paths
    if [[ -z "${ENDPOINT:-}" ]]; then
        local default_endpoint=""
        local detected=""
        detected="$(detect_public_ip)"
        if [[ -n "$detected" ]]; then
            default_endpoint="$detected:$LISTEN_PORT"
            echo "Detected public IP: $detected"
        fi
        ENDPOINT="$(ask "Endpoint (public IP or DNS, with port)" "$default_endpoint" "WG_INSTALL_ENDPOINT")"
    fi
    if [[ -z "${CLIENT_DNS:-}" ]]; then
        CLIENT_DNS="$(ask "DNS server for clients" "1.1.1.1" "WG_INSTALL_DNS")"
    fi
    if [[ -z "${IP_FORWARDING:-}" ]]; then
        local default_forwarding="no"
        grep -qi 'MASQUERADE' "$conf" && default_forwarding="yes"
        IP_FORWARDING="$(ask_yes_no "Enable IP forwarding" "$default_forwarding" "WG_INSTALL_FORWARDING")"
    fi
    if [[ -z "${GUI_ENABLED:-}" ]]; then
        GUI_ENABLED="$(ask_yes_no "Use the web GUI (the privileged agent will run)" "no" "WG_INSTALL_GUI")"
        while [[ "$GUI_ENABLED" != "yes" && "$GUI_ENABLED" != "no" ]]; do
            echo "Answer yes or no."
            GUI_ENABLED="$(ask_yes_no "Use the web GUI (the privileged agent will run)" "no")"
        done
        GUI_ANSWERED=1
    fi
    # AGENT_BIND/AGENT_PORT are consumed by save_config() in
    # lib/config.sh (called below).
    # shellcheck disable=SC2034
    AGENT_BIND="${WG_INSTALL_AGENT_BIND:-127.0.0.1}"
    # shellcheck disable=SC2034
    AGENT_PORT="${WG_INSTALL_AGENT_PORT:-51822}"
    mkdir -p "$BASE" "$CLIENTS_DIR" "$EXPORTS_DIR" "$BACKUPS_DIR"
    chmod 700 "$BASE" "$CLIENTS_DIR" "$EXPORTS_DIR" "$BACKUPS_DIR"
    save_config "$BASE/installer.conf"
    echo "Adopted existing WireGuard configuration: $conf (server $SERVER_IP, port $LISTEN_PORT, network $NETWORK_CIDR)."
    echo "wg0.conf was not changed and WireGuard was not restarted."
}

# _audit_install: best-effort audit row for a finished install
# (0.2.17, actor "installer"). Skipped in dry-run mode, where
# nothing is really installed. cli_audit lives in lib/agent.sh
# (sourced above); $BASE must point at the install base — the
# finish_after_migrate path passes it as BASE="$base".
_audit_install() {
    [[ "${DRY_RUN:-0}" == "1" ]] && return 0
    cli_audit "install" "installer" "version=$VERSION" 2>/dev/null || true
}

# adopt_finish <server_public>: shared tail of the adopt path —
# install the CLI/agent/GUI on top of the adopted config, print
# the summary, and point at `wireguard migrate` for the peer
# adoption (the next step; the peers are still unmanaged).
adopt_finish() {
    local server_public="$1"
    install_cli_agent_gui
    print_summary "$server_public"
    echo
    echo "Next step: adopt the existing peers into management:"
    echo "  wireguard migrate"
    echo "  (preview first: wireguard migrate --dry-run)"
    _audit_install
}


# install_cli_agent_gui: install the CLI, the privileged agent and
# the web GUI files. Shared by the fresh-install flow and the
# finish_after_migrate() flow (after an adopted migration). The
# files are always installed; only the service states depend on
# GUI_ENABLED.
install_cli_agent_gui() {
    # Install the CLI.
    if [[ "$DRY_RUN" == "1" ]]; then
        mkdir -p "$BASE/.dry-run"
        cp "$SCRIPT_DIR/bin/wireguard" "$BASE/.dry-run/wireguard"
        cp -r "$SCRIPT_DIR/lib" "$BASE/.dry-run/lib"
        cp "$SCRIPT_DIR/VERSION" "$BASE/.dry-run/VERSION"
        cp "$SCRIPT_DIR/update.sh" "$BASE/.dry-run/update.sh"
        echo "(dry run: CLI installed to $BASE/.dry-run/wg)"
    else
        install -d -m 755 /usr/local/lib/wireguard-installer
        cp -r "$SCRIPT_DIR/lib" /usr/local/lib/wireguard-installer/lib
        cp "$SCRIPT_DIR/VERSION" /usr/local/lib/wireguard-installer/VERSION
        install -m 755 "$SCRIPT_DIR/update.sh" /usr/local/lib/wireguard-installer/update.sh
        install -m 755 "$SCRIPT_DIR/bin/wireguard" /usr/local/bin/wireguard
        if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
            systemctl enable --now "wg-quick@$WG_IF" || echo "WARNING: Could not start wg-quick@$WG_IF yet."
        else
            echo "No systemd found; start the interface with: wg-quick up $WG_IF"
        fi
    fi

    # Install the privileged agent - ALWAYS, even when the GUI is
    # not used. The agent files and the systemd unit are installed
    # in both cases; only the SERVICE state depends on the GUI
    # choice: enabled+started when GUI_ENABLED=yes, disabled+stopped
    # when GUI_ENABLED=no. A dry run never touches systemd; it only
    # records the intended service state.
    echo "Installing the privileged agent (always installed)..."
    if [[ "$DRY_RUN" == "1" ]]; then
        mkdir -p "$BASE/.dry-run/agent"
        cp -r "$SCRIPT_DIR/agent/"* "$BASE/.dry-run/agent/"
        cp "$SCRIPT_DIR/agent/wireguard-agent.service" "$BASE/.dry-run/wireguard-agent.service"
        if [[ "$GUI_ENABLED" == "yes" ]]; then
            printf 'enabled\n' > "$BASE/.dry-run/agent-service"
            echo "(dry run: agent service would be enabled and started)"
            echo "(dry run: token and superadmin would be created on first 'wireguard gui on')"
        else
            printf 'disabled\n' > "$BASE/.dry-run/agent-service"
            echo "(dry run: agent service would be disabled and stopped)"
        fi
    else
        install -d -m 755 /usr/local/lib/wireguard-installer/agent
        cp -r "$SCRIPT_DIR/agent/"* /usr/local/lib/wireguard-installer/agent/
        # The Express backend (wireguard-gui user) requires
        # agent/lib/*, so the agent tree must be world-readable
        # (repo files are 660; with umask 077 a plain cp -r
        # installs them as 600). a+rX = dirs 755, files 644.
        chmod -R a+rX /usr/local/lib/wireguard-installer/agent
        install -m 644 "$SCRIPT_DIR/agent/wireguard-agent.service" /etc/systemd/system/wireguard-agent.service
        if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
            systemctl daemon-reload
            if [[ "$GUI_ENABLED" == "yes" ]]; then
                systemctl enable --now wireguard-agent || echo "WARNING: Could not start wireguard-agent yet."
                # First GUI activation: create the agent token (shown
                # once) and the initial superadmin account. Both are
                # also created by `wireguard gui on`; this is the same step,
                # run here because the GUI was chosen at install time.
                # The superadmin gets a RANDOM initial password
                # (0.2.11, Alex 2026-12-10) — generated by
                # ensureSuperadmin, captured here and shown ONCE in
                # the final summary below (never logged, never
                # stored). If the install aborts before the summary,
                # on_exit prints it instead.
                /usr/local/bin/wireguard agent token-create || echo "WARNING: Could not create the agent token yet; run: wireguard agent token-create"
                if SUPERADMIN_OUTPUT="$(node /usr/local/lib/wireguard-installer/agent/user-cli.js ensure-superadmin 2>&1)"; then
                    :
                else
                    echo "WARNING: Could not create the superadmin account yet."
                    SUPERADMIN_OUTPUT=""
                fi
            else
                systemctl disable --now wireguard-agent 2>/dev/null || true
                echo "Agent installed but not running (GUI is off). Enable it later with: wireguard gui on"
            fi
        else
            echo "No systemd found; the agent files are installed, but the service cannot be started here."
        fi
    fi

    # Install the web GUI (Express backend + React app) - ALWAYS,
    # like the agent files; only the SERVICE runs when the GUI is
    # enabled. web_install handles the dry-run recording itself.
    echo
    web_install "$GUI_ENABLED"
}

# print_summary <server_public>: the final installation summary.
print_summary() {
    local server_public="$1"

    echo
    echo "Installation complete."
    echo "Interface:    $WG_IF"
    echo "Server IP:    $SERVER_IP"
    echo "Network:      $NETWORK_CIDR"
    echo "Endpoint:     $ENDPOINT"
    echo "GUI:          $GUI_ENABLED"
    echo "Agent:        always installed; service runs only when the GUI is enabled"
    echo "Web GUI:      always installed; service runs only when the GUI is enabled (http://127.0.0.1:51823 by default)"
    echo "Base path:    $BASE"
    echo "Server public key: $server_public"
    echo "Manage clients with: wireguard clients"
    if [[ "$GUI_ENABLED" == "yes" ]]; then
        echo "Agent token was created above (token shown once)."
        if superadmin_output_has_password; then
            echo
            echo "Initial superadmin credentials — save them now, they are shown only this once:"
            printf '%s\n' "$SUPERADMIN_OUTPUT"
            echo "Change the password promptly (the dashboard reminds you until you do)."
            SUPERADMIN_SHOWN=1
        elif [[ -n "${SUPERADMIN_OUTPUT:-}" ]]; then
            echo "Superadmin account already existed (unchanged)."
        else
            echo "Superadmin account could not be created yet."
        fi
    fi
}

# finish_after_migrate <base> <if>: finish the installation on an
# adopted install — `wireguard migrate` (or an earlier install.sh
# adopt run) already wrote installer.conf. The adopted
# installer.conf is authoritative: it is loaded, the fresh-install
# steps (prompts, key generation, wg0.conf rewrite, sysctl) are
# skipped — the config was already handled — and only the
# GUI question is asked, unless it was already answered in the
# prompt flow (second guard). Then the CLI, agent and GUI are
# installed as usual and the summary is printed. Note: in dry-run
# mode (WG_INSTALL_DRY_RUN=1) the installation stays a dry run
# (CLI into $BASE/.dry-run, no apt, no sysctl, no systemd).
finish_after_migrate() {
    local base="$1" iface="$2" server_private server_public
    export WG_BASE="$base"
    export WG_IF_OVERRIDE="$iface"
    load_config
    if [[ "$GUI_ANSWERED" != "1" ]]; then
        GUI_ENABLED="$(ask_yes_no "Use the web GUI (the privileged agent will run)" "no" "WG_INSTALL_GUI")"
        while [[ "$GUI_ENABLED" != "yes" && "$GUI_ENABLED" != "no" ]]; do
            echo "Answer yes or no."
            GUI_ENABLED="$(ask_yes_no "Use the web GUI (the privileged agent will run)" "no")"
        done
        if [[ "$GUI_ENABLED" == "yes" ]] && ! command -v node >/dev/null 2>&1; then
            echo "WARNING: Node.js was not found, so the agent cannot run."
            echo "The GUI is set to no. Install Node.js and run: wireguard gui on"
            GUI_ENABLED="no"
        fi
    fi
    # shellcheck disable=SC2034
    AGENT_BIND="${WG_INSTALL_AGENT_BIND:-127.0.0.1}"
    # shellcheck disable=SC2034
    AGENT_PORT="${WG_INSTALL_AGENT_PORT:-51822}"
    # Record the GUI choice in the adopted config (migrate.sh wrote
    # GUI_ENABLED=no by default).
    set_config_key GUI_ENABLED "$GUI_ENABLED"
    server_private="$(awk -F' = ' '/^PrivateKey/ { print $2; exit }' "$WG_CONF")"
    server_public="$(printf '%s' "$server_private" | wg pubkey)"
    install_cli_agent_gui
    print_summary "$server_public"
    # $BASE is not set on the adopted-install path (the prompts
    # were skipped), so pass the base explicitly.
    BASE="$base" _audit_install
}

main() {
    # Checks FIRST, before any prompt, package install or write:
    # never overwrite a running WireGuard config, and never
    # re-install on top of an existing installation. The base and
    # interface used here come from the environment (or the
    # defaults) because the prompts have not run yet; a different
    # base entered interactively later is re-checked after the base
    # prompt (second guard below).
    local guard_base="${WG_INSTALL_BASE:-/etc/wireguard}"
    local guard_if="${WG_INSTALL_IF:-wg0}"
    refuse_if_installed "$guard_base" || exit 1
    if [[ -f "$guard_base/installer.conf" ]]; then
        # Adopted install (installer.conf exists, e.g. after
        # `wireguard migrate`): skip the fresh-install steps,
        # install the CLI/agent/GUI on top of it.
        progress_begin 2
        progress_step "Adopted installation detected"
        progress_done
        progress_step "Installing CLI, agent and web GUI"
        finish_after_migrate "$guard_base" "$guard_if"
        progress_done
        exit 0
    fi
    if [[ -s "$guard_base/$guard_if.conf" ]] && grep -q '^\[Peer\]' "$guard_base/$guard_if.conf"; then
        # Existing WireGuard config with peers: adopt it — install
        # on top instead of aborting. wg0.conf is never touched
        # and wg-quick is never restarted; the peers are adopted
        # later with `wireguard migrate` (see adopt_finish).
        progress_begin 2
        progress_step "Adopting the existing WireGuard configuration"
        adopt_existing_config "$guard_base" "$guard_if"
        progress_done
        progress_step "Installing CLI, agent and web GUI"
        local server_private server_public
        server_private="$(awk -F' = ' '/^PrivateKey/ { print $2; exit }' "$WG_CONF")"
        server_public="$(printf '%s' "$server_private" | wg pubkey)"
        adopt_finish "$server_public"
        progress_done
        exit 0
    fi

    progress_begin 3
    progress_step "Asking configuration"
    echo "wireguard-installer $VERSION - interactive setup"
    echo

    WG_IF="$(ask "Interface name" "wg0" "WG_INSTALL_IF")"
    NETWORK_CIDR="$(ask "Private network (CIDR)" "10.66.66.0/24" "WG_INSTALL_CIDR")"
    while ! valid_cidr "$NETWORK_CIDR"; do
        echo "Invalid CIDR, e.g. 10.66.66.0/24."
        NETWORK_CIDR="$(ask "Private network (CIDR)" "10.66.66.0/24")"
    done
    local cidr_ip="${NETWORK_CIDR%%/*}"
    local prefix="${cidr_ip%.*}"
    local cidr_prefix="${NETWORK_CIDR##*/}"
    SERVER_IP="$(ask "Server IP in that network" "$prefix.1" "WG_INSTALL_SERVER_IP")"
    while ! valid_ip "$SERVER_IP"; do
        echo "Invalid IP address."
        SERVER_IP="$(ask "Server IP in that network" "$prefix.1")"
    done
    LISTEN_PORT="$(ask "Listen port" "51820" "WG_INSTALL_PORT")"
    while ! valid_port "$LISTEN_PORT"; do
        echo "Invalid port (1-65535)."
        LISTEN_PORT="$(ask "Listen port" "51820")"
    done

    local detected=""
    detected="$(detect_public_ip)"
    local endpoint_default=""
    if [[ -n "$detected" ]]; then
        endpoint_default="$detected:$LISTEN_PORT"
        echo "Detected public IP: $detected"
    fi
    ENDPOINT="$(ask "Endpoint (public IP or DNS, with port)" "$endpoint_default" "WG_INSTALL_ENDPOINT")"
    while ! valid_endpoint "$ENDPOINT"; do
        echo "Invalid endpoint, expected host:port, e.g. example.com:51820."
        ENDPOINT="$(ask "Endpoint (public IP or DNS, with port)" "$endpoint_default")"
    done

    CLIENT_DNS="$(ask "DNS server for clients" "1.1.1.1" "WG_INSTALL_DNS")"
    while ! valid_ip "$CLIENT_DNS"; do
        echo "Invalid IP address."
        CLIENT_DNS="$(ask "DNS server for clients" "1.1.1.1")"
    done
    IP_FORWARDING="$(ask_yes_no "Enable IP forwarding" "yes" "WG_INSTALL_FORWARDING")"
    BASE="$(ask "Base install path" "/etc/wireguard" "WG_INSTALL_BASE")"
    [[ "$BASE" == /* ]] || { echo "ERROR: Base path must be absolute: $BASE"; exit 1; }
    GUI_ENABLED="$(ask_yes_no "Use the web GUI (the privileged agent will run)" "no" "WG_INSTALL_GUI")"
    GUI_ANSWERED=1
    # AGENT_BIND/AGENT_PORT are consumed by save_config() in
    # lib/config.sh (called below), which shellcheck cannot see
    # across files, so it reports them as unused.
    # shellcheck disable=SC2034
    AGENT_BIND="${WG_INSTALL_AGENT_BIND:-127.0.0.1}"
    # shellcheck disable=SC2034
    AGENT_PORT="${WG_INSTALL_AGENT_PORT:-51822}"
    while [[ "$GUI_ENABLED" != "yes" && "$GUI_ENABLED" != "no" ]]; do
        echo "Answer yes or no."
        GUI_ENABLED="$(ask_yes_no "Use the web GUI (the privileged agent will run)" "no")"
    done
    # The agent is Node.js. Without node it cannot run, so a GUI
    # choice of yes is not honoured on such a host — the agent files
    # are still installed, but the service stays off.
    if [[ "$GUI_ENABLED" == "yes" ]] && ! command -v node >/dev/null 2>&1; then
        echo "WARNING: Node.js was not found, so the agent cannot run."
        echo "The GUI is set to no. Install Node.js and run: wireguard gui on"
        GUI_ENABLED="no"
    fi

    derive_paths

    # Second guard, for the base/interface actually chosen above
    # (they may differ from the env/default values the early guard
    # used). Still before any package install, write or sysctl
    # change: nothing has been modified yet at this point.
    refuse_if_installed "$BASE" || exit 1
    if [[ -f "$BASE/installer.conf" ]]; then
        # Adopted install at the interactively chosen base.
        progress_done
        progress_step "Installing CLI, agent and web GUI"
        finish_after_migrate "$BASE" "$WG_IF"
        progress_done
        exit 0
    fi
    if [[ -s "$WG_CONF" ]] && grep -q '^\[Peer\]' "$WG_CONF"; then
        # The user chose a different base with peers: same adopt
        # path as the first guard (steps 2-3 of the fresh run).
        progress_done
        progress_step "Adopting the existing WireGuard configuration"
        adopt_existing_config "$BASE" "$WG_IF"
        progress_done
        progress_step "Installing CLI, agent and web GUI"
        local server_private server_public
        server_private="$(awk -F' = ' '/^PrivateKey/ { print $2; exit }' "$WG_CONF")"
        server_public="$(printf '%s' "$server_private" | wg pubkey)"
        adopt_finish "$server_public"
        progress_done
        exit 0
    fi
    progress_done

    progress_step "Installing WireGuard tools and writing the server configuration"
    echo
    echo "Installing WireGuard tools..."
    if [[ "$DRY_RUN" == "1" ]]; then
        echo "(dry run: skipping apt install)"
    elif command -v apt-get >/dev/null 2>&1; then
        run_long "Updating package lists" apt-get update -qq
        # sqlite3 is needed for GUI users (users.db) and the audit
        # log (audit.db) when the GUI is used.
        if [[ "$GUI_ENABLED" == "yes" ]]; then
            run_long "Installing WireGuard tools" apt-get install -y -qq wireguard wireguard-tools sqlite3
        else
            run_long "Installing WireGuard tools" apt-get install -y -qq wireguard wireguard-tools
        fi
    else
        echo "No apt-get found; please install wireguard and wireguard-tools yourself."
    fi

    install -d -m 700 "$BASE" "$CLIENTS_DIR" "$EXPORTS_DIR" "$BACKUPS_DIR"

    # Server keys.
    local server_private server_public
    if [[ -f "$WG_CONF" ]] && grep -q '^PrivateKey' "$WG_CONF"; then
        echo "Keeping existing server key in $WG_CONF."
        server_private="$(awk -F' = ' '/^PrivateKey/ { print $2; exit }' "$WG_CONF")"
    else
        server_private="$(wg genkey)"
        if [[ -f "$WG_CONF" ]]; then
            cp -a "$WG_CONF" "$BACKUPS_DIR/$WG_IF.conf.$(date +%Y%m%d-%H%M%S)"
        fi
    fi
    server_public="$(printf '%s' "$server_private" | wg pubkey)"

    save_config "$BASE/installer.conf"

    cat > "$WG_CONF" <<EOF
[Interface]
PrivateKey = $server_private
Address = $SERVER_IP/$cidr_prefix
ListenPort = $LISTEN_PORT
EOF
    if [[ "$IP_FORWARDING" == "yes" ]]; then
        local default_if=""
        default_if="$(ip route 2>/dev/null | awk '/^default/ { print $5; exit }')"
        if [[ -n "$default_if" ]]; then
            cat >> "$WG_CONF" <<EOF
PostUp = iptables -A FORWARD -i %i -j ACCEPT; iptables -A FORWARD -o %i -j ACCEPT; iptables -t nat -A POSTROUTING -o $default_if -j MASQUERADE
PostDown = iptables -D FORWARD -i %i -j ACCEPT; iptables -D FORWARD -o %i -j ACCEPT; iptables -t nat -D POSTROUTING -o $default_if -j MASQUERADE
EOF
        else
            echo "WARNING: No default route found; skipping NAT PostUp/PostDown rules."
        fi
    fi
    chmod 600 "$WG_CONF"

    if [[ "$IP_FORWARDING" == "yes" ]]; then
        if [[ "$DRY_RUN" == "1" ]]; then
            echo "(dry run: skipping sysctl IP forwarding)"
        else
            sysctl -w net.ipv4.ip_forward=1 >/dev/null
            printf 'net.ipv4.ip_forward=1\n' > /etc/sysctl.d/99-wireguard-installer.conf
        fi
    fi
    progress_done

    progress_step "Installing CLI, agent and web GUI"
    install_cli_agent_gui
    progress_done
    print_summary "$server_public"
    _audit_install
}

main "$@"
