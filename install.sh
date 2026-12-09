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
# Existing-install guard: install.sh NEVER overwrites a WireGuard
# config that already has peers. A fresh install rewrites wg0.conf
# from scratch ([Interface] only), which would silently delete every
# peer and kill all running tunnels on a host that already runs
# WireGuard. Such a host must be adopted with scripts/migrate.sh
# first — see guard_existing_peers() below and docs/LIVE-TEST.md.
# In remote (one-liner) mode the downloaded repo is KEPT on abort
# and its path is printed, because the user has no repo of their
# own: deleting it would leave them with a hint at a migrate.sh
# that does not exist. With a terminal, install.sh also offers to
# run migrate.sh --dry-run from the kept tree right away.
set -Eeuo pipefail
umask 077

# Remote one-liner bootstrap (same pattern as docker-watchdog):
# this file is both the installer and its own bootstrap. Run from a
# local clone it uses the repo next to it; run via
#   curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/install.sh | sudo bash
# it downloads the repo tarball, extracts it to a temp directory
# and runs the real installer from there. One tarball = one
# consistent snapshot; nothing is fetched per-file afterwards.
# The download + extraction are the only actions before the
# existing-config guard in main() — they touch nothing outside a
# temp directory. Order: download -> guard (with a terminal, the
# guard offers A: dry run then automatic migrate + continue, or
# B: direct migrate after a YES confirmation; without a terminal
# it aborts and prints the kept repo path) -> prompts/apt/writes.
REPOSITORY="https://github.com/maralexofficial/wireguard-installer"
REF="${WG_INSTALL_REF:-main}"
ARCHIVE_URL="${WG_INSTALL_ARCHIVE_URL:-$REPOSITORY/archive/$REF.tar.gz}"
SCRIPT_DIR=""
TEMP_DIR=""
# KEEP_TEMP_DIR=1 keeps the downloaded tree (remote mode, guard
# abort): the EXIT trap only deletes it when this is 0. On a
# successful interactive run the tree is cleaned up after the
# complete run; on abort it stays and its path is printed.
KEEP_TEMP_DIR=0
cleanup_temp_dir() {
    [[ "$KEEP_TEMP_DIR" == "1" ]] && return 0
    [[ -n "$TEMP_DIR" ]] && rm -rf -- "$TEMP_DIR"
}
# MIGRATED=1 when the guard flow adopted an existing installation
# with migrate.sh; main() then skips the fresh-install steps and
# finishes with finish_after_migrate() instead.
MIGRATED=0
# GUI_ANSWERED=1 when the GUI yes/no question was already asked
# (normal prompt flow); finish_after_migrate() reuses that answer
# instead of asking again.
GUI_ANSWERED=0
# REMOTE_MODE=1 when this file was piped in (one-liner) and the repo
# was downloaded into TEMP_DIR; 0 when run from a local clone.
REMOTE_MODE=0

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
    && -f "$SCRIPT_DIR/bin/wg" \
    && -f "$SCRIPT_DIR/agent/server.js" ]]; then
    : # local mode: SCRIPT_DIR stays as-is, no download.
else
    # Remote mode: download + extract, then continue with the
    # extracted tree as SCRIPT_DIR.
    REMOTE_MODE=1
    command -v curl >/dev/null 2>&1 || { echo "ERROR: curl is required for remote installation."; exit 1; }
    command -v tar >/dev/null 2>&1 || { echo "ERROR: tar is required for remote installation."; exit 1; }
    [[ "$REF" =~ ^[A-Za-z0-9._/-]+$ && "$REF" != *".."* ]] || { echo "ERROR: Invalid source ref: $REF"; exit 1; }
    echo "Downloading wireguard-installer from GitHub ($REF)..."
    TEMP_DIR="$(mktemp -d)"
    trap 'cleanup_temp_dir' EXIT
    mkdir -p "$TEMP_DIR/source"
    curl --fail --silent --show-error --location "$ARCHIVE_URL" -o "$TEMP_DIR/wireguard-installer.tar.gz" \
        || { echo "ERROR: Could not download the repository archive from GitHub."; exit 1; }
    tar -xzf "$TEMP_DIR/wireguard-installer.tar.gz" --strip-components=1 -C "$TEMP_DIR/source" \
        || { echo "ERROR: Could not extract the downloaded repository archive."; exit 1; }
    for _f in lib/common.sh lib/config.sh bin/wg agent/server.js scripts/migrate.sh install.sh VERSION; do
        [[ -f "$TEMP_DIR/source/$_f" ]] || { echo "ERROR: Downloaded archive is incomplete (missing $_f)."; exit 1; }
    done
    SCRIPT_DIR="$TEMP_DIR/source"
fi

VERSION="$(cat "$SCRIPT_DIR/VERSION" 2>/dev/null || echo "0.1.0")"
DRY_RUN="${WG_INSTALL_DRY_RUN:-0}"

# shellcheck source=/dev/null
source "$SCRIPT_DIR/lib/common.sh"
# shellcheck source=/dev/null
source "$SCRIPT_DIR/lib/config.sh"
# shellcheck source=/dev/null
source "$SCRIPT_DIR/lib/storage_sqlite.sh"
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

# migrate_cmd: how to invoke migrate.sh from here. In a local
# clone it is the relative repo path; in remote mode it is the
# absolute path inside the downloaded tree — a relative path would
# be meaningless once the user is back at their own shell, and the
# downloaded tree is the only copy of migrate.sh they have.
migrate_cmd() {
    if [[ "$REMOTE_MODE" == "1" ]]; then
        printf '%s' "$SCRIPT_DIR/scripts/migrate.sh"
    else
        printf '%s' "scripts/migrate.sh"
    fi
}

# abort_on_existing_peers <conf>: refuse to overwrite a WireGuard
# config that already has peers (exit status 1, message on stdout).
# A config that is missing, empty, or interface-only is fine: a
# fresh install may create it, and an interface-only config keeps
# its PrivateKey (see the server-key block in main()).
abort_on_existing_peers() {
    local conf="$1" migrate
    migrate="$(migrate_cmd)"
    if [[ -s "$conf" ]] && grep -q '^\[Peer\]' "$conf"; then
        printf 'ERROR: Existing WireGuard configuration with peers detected: %s\n' "$conf"
        printf 'install.sh will not overwrite it. To adopt this installation, run:\n'
        printf '  %s --dry-run\n' "$migrate"
        printf '  %s\n' "$migrate"
        return 1
    fi
    return 0
}

# migrate_path_a <base> <if>: dry run first (recommended). The
# dry run only prints what would happen and writes nothing. If it
# succeeds (exit 0), migration runs for real right away (with
# --yes, so no second prompt) and the installation continues
# automatically afterwards — choosing A means wanting that
# automatic continuation, so there is deliberately no second
# question after the dry run. Returns 0 and sets MIGRATED=1 on
# success, 1 on abort/failure (tree stays kept, path printed).
migrate_path_a() {
    local base="$1" iface="$2" rc=0
    printf 'Running migrate.sh --dry-run ...\n'
    bash "$SCRIPT_DIR/scripts/migrate.sh" --base "$base" --interface "$iface" --dry-run || rc=$?
    if [[ "$rc" -ne 0 ]]; then
        printf 'ERROR: migrate.sh --dry-run failed (exit %s). Stopping here; nothing was changed.\n' "$rc"
        printf 'The downloaded repository is kept at: %s\n' "$SCRIPT_DIR"
        return 1
    fi
    printf 'Dry run OK. Migrating for real now ...\n'
    rc=0
    bash "$SCRIPT_DIR/scripts/migrate.sh" --base "$base" --interface "$iface" --yes || rc=$?
    if [[ "$rc" -ne 0 ]]; then
        printf 'ERROR: migrate.sh failed (exit %s). Stopping here.\n' "$rc"
        printf 'The downloaded repository is kept at: %s\n' "$SCRIPT_DIR"
        return 1
    fi
    printf 'Migration complete. Continuing with the installation ...\n'
    MIGRATED=1
    return 0
}

# migrate_path_b <base> <if> <tty_fd>: migrate directly. A clear
# warning comes first, then one unambiguous confirmation (literal
# YES) — without it, nothing runs. On confirmation, migration runs
# for real (with --yes) and the installation continues
# automatically afterwards. Returns 0 and sets MIGRATED=1 on
# success, 1 on abort/failure (tree stays kept, path printed).
migrate_path_b() {
    local base="$1" iface="$2" tty_fd="$3" rc=0 confirm=""
    printf 'WARNING: Direct migration changes your existing installation.\n'
    printf 'It writes installer.conf, client directories and, if chosen, the database.\n'
    printf 'Your whole %s is first backed up to %s/backups/migration-<timestamp>/.\n' "$base" "$base"
    printf 'WireGuard is NOT restarted by default, and peers, keys and extra IPs are kept.\n'
    printf 'Still, this is a real change — it can only be undone from the backup.\n'
    if ! read -r -p "Type YES to migrate now: " confirm <&"$tty_fd" 2>/dev/null; then
        printf 'Aborting.\n'
        printf 'The downloaded repository is kept at: %s\n' "$SCRIPT_DIR"
        return 1
    fi
    if [[ "$confirm" != "YES" ]]; then
        printf 'Aborting (no confirmation given).\n'
        printf 'The downloaded repository is kept at: %s\n' "$SCRIPT_DIR"
        return 1
    fi
    printf 'Migrating now ...\n'
    bash "$SCRIPT_DIR/scripts/migrate.sh" --base "$base" --interface "$iface" --yes || rc=$?
    if [[ "$rc" -ne 0 ]]; then
        printf 'ERROR: migrate.sh failed (exit %s). Stopping here.\n' "$rc"
        printf 'The downloaded repository is kept at: %s\n' "$SCRIPT_DIR"
        return 1
    fi
    printf 'Migration complete. Continuing with the installation ...\n'
    MIGRATED=1
    return 0
}

# guard_existing_peers <conf> <base> <if>: the guard call used by
# main(). Returns 0 when the install may proceed (fresh install,
# or an existing install adopted via path A/B below), 1 when it
# must abort. When the guard fires in remote mode, the downloaded
# tree is KEPT on every abort path (KEEP_TEMP_DIR=1, so the EXIT
# trap leaves it) and its path is printed — the user has no repo
# of their own, and deleting the tree would leave them with a hint
# at a migrate.sh that does not exist. With a terminal, the user
# is asked directly how to proceed:
#   A) Dry run first (recommended), then automatic migrate +
#      continue the installation (no second question).
#   B) Migrate directly, after a warning and one YES confirmation,
#      then continue the installation automatically.
#   N) Abort (default).
# The question is only asked when stdin is a terminal or /dev/tty
# can be opened (e.g. the piped one-liner, where stdin is the curl
# pipe and must never be read for an answer), so scripted runs
# never block on a prompt: without a terminal it aborts with
# exit 1 and the kept path. In local mode the repo is already
# there, so the plain abort message above suffices and nothing
# is kept or offered. On a successful interactive run the tree is
# cleaned up by the EXIT trap after the complete run.
guard_existing_peers() {
    local conf="$1" base="$2" iface="$3"
    if abort_on_existing_peers "$conf"; then
        return 0
    fi
    if [[ "$REMOTE_MODE" != "1" ]]; then
        return 1
    fi
    # Remote mode: the downloaded tree is kept on every abort path
    # (KEEP_TEMP_DIR=1, so the EXIT trap leaves it) and its path is
    # printed — the user has no repo of their own, and deleting the
    # tree would leave them with a hint at a migrate.sh that does
    # not exist. With a terminal, the user is asked directly how to
    # proceed (paths A/B/N below). Without a terminal the run aborts
    # here with the kept path, never blocking on a prompt.
    KEEP_TEMP_DIR=1
    local tty_fd=""
    if [[ -t 0 ]]; then
        tty_fd="0"
    elif [[ -r /dev/tty ]] && exec 3</dev/tty 2>/dev/null; then
        tty_fd="3"
    else
        printf 'The downloaded repository is kept at: %s\n' "$SCRIPT_DIR"
        printf 'Run: %s --dry-run\n' "$SCRIPT_DIR/scripts/migrate.sh"
        return 1
    fi
    printf 'An existing WireGuard installation was found. How do you want to proceed?\n'
    printf '  A) Dry run first (recommended): migrate.sh --dry-run shows what would\n'
    printf '     happen. If it succeeds, migration runs for real and the installation\n'
    printf '     (agent + GUI) continues automatically — no second question.\n'
    printf '  B) Migrate directly: migrate.sh runs now, then the installation continues\n'
    printf '     automatically. You confirm once, after a warning.\n'
    printf '  N) Abort (default): stop here. The downloaded repo stays at %s.\n' "$SCRIPT_DIR"
    local choice="" rc=0
    if ! read -r -p "Choice [A/B/N] (default N): " choice <&"$tty_fd" 2>/dev/null; then
        [[ "$tty_fd" == "3" ]] && exec 3<&-
        printf 'The downloaded repository is kept at: %s\n' "$SCRIPT_DIR"
        printf 'Run: %s --dry-run\n' "$SCRIPT_DIR/scripts/migrate.sh"
        return 1
    fi
    case "$choice" in
        [aA])
            migrate_path_a "$base" "$iface" || rc=$?
            ;;
        [bB])
            migrate_path_b "$base" "$iface" "$tty_fd" || rc=$?
            ;;
        *)
            printf 'Aborting.\n'
            printf 'The downloaded repository is kept at: %s\n' "$SCRIPT_DIR"
            printf 'Run: %s --dry-run\n' "$SCRIPT_DIR/scripts/migrate.sh"
            rc=1
            ;;
    esac
    [[ "$tty_fd" == "3" ]] && exec 3<&-
    if [[ "$rc" -eq 0 ]]; then
        # Successful migrate: the tree is cleaned up by the EXIT
        # trap after the complete run, not on abort.
        KEEP_TEMP_DIR=0
        return 0
    fi
    return 1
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
        cp "$SCRIPT_DIR/bin/wg" "$BASE/.dry-run/wg"
        cp -r "$SCRIPT_DIR/lib" "$BASE/.dry-run/lib"
        cp "$SCRIPT_DIR/VERSION" "$BASE/.dry-run/VERSION"
        echo "(dry run: CLI installed to $BASE/.dry-run/wg)"
    else
        install -d -m 755 /usr/local/lib/wireguard-installer
        cp -r "$SCRIPT_DIR/lib" /usr/local/lib/wireguard-installer/lib
        cp "$SCRIPT_DIR/VERSION" /usr/local/lib/wireguard-installer/VERSION
        install -m 755 "$SCRIPT_DIR/bin/wg" /usr/local/bin/wg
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
            echo "(dry run: token and superadmin would be created on first 'wg gui on')"
        else
            printf 'disabled\n' > "$BASE/.dry-run/agent-service"
            echo "(dry run: agent service would be disabled and stopped)"
        fi
    else
        install -d -m 755 /usr/local/lib/wireguard-installer/agent
        cp -r "$SCRIPT_DIR/agent/"* /usr/local/lib/wireguard-installer/agent/
        chmod 755 /usr/local/lib/wireguard-installer/agent
        install -m 644 "$SCRIPT_DIR/agent/wireguard-agent.service" /etc/systemd/system/wireguard-agent.service
        if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
            systemctl daemon-reload
            if [[ "$GUI_ENABLED" == "yes" ]]; then
                systemctl enable --now wireguard-agent || echo "WARNING: Could not start wireguard-agent yet."
                # First GUI activation: create the agent token (shown
                # once) and the initial superadmin account. Both are
                # also created by `wg gui on`; this is the same step,
                # run here because the GUI was chosen at install time.
                # The superadmin uses fixed example credentials
                # (superadmin / superadmin, superadmin@local) — see
                # agent/lib/users.js; they MUST be changed on first
                # login, and the agent logs them once at first start.
                /usr/local/bin/wg agent token-create || echo "WARNING: Could not create the agent token yet; run: wg agent token-create"
                node /usr/local/lib/wireguard-installer/agent/user-cli.js ensure-superadmin || echo "WARNING: Could not create the superadmin account yet."
            else
                systemctl disable --now wireguard-agent 2>/dev/null || true
                echo "Agent installed but not running (GUI is off). Enable it later with: wg gui on"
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
    echo "Storage mode: $STORAGE_MODE"
    echo "GUI:          $GUI_ENABLED"
    echo "Agent:        always installed; service runs only when the GUI is enabled"
    echo "Web GUI:      always installed; service runs only when the GUI is enabled (http://127.0.0.1:51823 by default)"
    echo "Base path:    $BASE"
    echo "Server public key: $server_public"
    echo "Manage clients with: wg clients"
    if [[ "$GUI_ENABLED" == "yes" ]]; then
        echo "Agent token and superadmin account were created above (token shown once)."
        echo "Change the superadmin password on first login."
    fi
}

# finish_after_migrate <base> <if>: finish the installation after
# the guard flow adopted an existing installation. The adopted
# installer.conf (written by migrate.sh) is authoritative: it is
# loaded, the fresh-install steps (prompts, key generation, wg0.conf
# rewrite, sysctl, sqlite_init) are skipped — migration already
# handled the config — and only the GUI question is asked, unless
# it was already answered in the prompt flow (second guard). Then
# the CLI, agent and GUI are installed as usual and the summary
# is printed. Note: in dry-run mode (WG_INSTALL_DRY_RUN=1) the
# migration the user explicitly chose via path A/B still ran for
# real — it only touches the chosen base — while the rest of the
# installation stays a dry run (CLI into $BASE/.dry-run, no apt,
# no sysctl, no systemd).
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
            echo "The GUI is set to no. Install Node.js and run: wg gui on"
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
}

main() {
    # Guard FIRST, before any prompt, download, package install or
    # write: never overwrite a running WireGuard config. The base
    # and interface used here come from the environment (or the
    # defaults) because the prompts have not run yet; a different
    # base entered interactively later is re-checked after the base
    # prompt (second call below, after derive_paths).
    local guard_base="${WG_INSTALL_BASE:-/etc/wireguard}"
    local guard_if="${WG_INSTALL_IF:-wg0}"
    guard_existing_peers "$guard_base/$guard_if.conf" "$guard_base" "$guard_if" || exit 1
    if [[ "$MIGRATED" == "1" ]]; then
        finish_after_migrate "$guard_base" "$guard_if"
        exit 0
    fi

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
    STORAGE_MODE="$(ask "Storage mode (file/sqlite)" "file" "WG_INSTALL_STORAGE")"
    while [[ "$STORAGE_MODE" != "file" && "$STORAGE_MODE" != "sqlite" ]]; do
        echo "Storage mode must be file or sqlite."
        STORAGE_MODE="$(ask "Storage mode (file/sqlite)" "file")"
    done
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
        echo "The GUI is set to no. Install Node.js and run: wg gui on"
        GUI_ENABLED="no"
    fi

    derive_paths

    # Second guard, for the base/interface actually chosen above
    # (they may differ from the env/default values the early guard
    # used). Still before any package install, write or sysctl
    # change: nothing has been modified yet at this point.
    guard_existing_peers "$WG_CONF" "$BASE" "$WG_IF" || exit 1
    if [[ "$MIGRATED" == "1" ]]; then
        finish_after_migrate "$BASE" "$WG_IF"
        exit 0
    fi

    # SQLite is opt-in and must prove itself before it is activated.
    if [[ "$STORAGE_MODE" == "sqlite" ]]; then
        echo "Checking SQLite storage..."
        local reason=""
        reason="$(sqlite_check "$DB_PATH" 2>&1 || true)"
        if [[ -n "$reason" ]]; then
            echo "WARNING: SQLite is unavailable: $reason"
            echo "Falling back to file storage. The installation continues."
            STORAGE_MODE="file"
            rm -f "$DB_PATH"
        else
            echo "SQLite check passed."
        fi
    fi

    echo
    echo "Installing WireGuard tools..."
    if [[ "$DRY_RUN" == "1" ]]; then
        echo "(dry run: skipping apt install)"
    elif command -v apt-get >/dev/null 2>&1; then
        apt-get update -qq
        # sqlite3 is needed for SQLite storage AND for GUI users
        # (users.db), even in file storage mode.
        if [[ "$STORAGE_MODE" == "sqlite" || "$GUI_ENABLED" == "yes" ]]; then
            apt-get install -y -qq wireguard wireguard-tools sqlite3
        else
            apt-get install -y -qq wireguard wireguard-tools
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

    if [[ "$STORAGE_MODE" == "sqlite" ]]; then
        sqlite_init
    fi

    install_cli_agent_gui
    print_summary "$server_public"
}

main "$@"
