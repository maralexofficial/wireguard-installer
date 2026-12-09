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
# WireGuard config that already has peers and it NEVER migrates:
# a fresh install rewrites wg0.conf from scratch ([Interface]
# only), which would silently delete every peer and kill all
# running tunnels on a host that already runs WireGuard. Such a
# host is migrated separately with scripts/migrate.sh first (its
# own one-liner, see docs/LIVE-TEST.md); the guard below aborts
# with a hard error pointing at it. After a standalone migrate,
# installer.conf exists, and install.sh detects that adopted
# install and installs the CLI/agent/GUI on top of it instead of
# a fresh install (finish_after_migrate). An installation that
# already has the CLI installed is refused outright — updates go
# through update.sh (see refuse_if_installed).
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
# -> reinstall refusal -> adopted-install detection -> peer guard
# (hard abort) -> prompts/apt/writes.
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
}
# GUI_ANSWERED=1 when the GUI yes/no question was already asked
# (normal prompt flow); finish_after_migrate() reuses that answer
# instead of asking again.
GUI_ANSWERED=0
# REMOTE_MODE=1 when this file was piped in (one-liner) and the repo
# was downloaded into $PWD/wireguard-installer; 0 when run from a
# local clone.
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
    REMOTE_MODE=1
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
    curl --fail --silent --show-error --location "$ARCHIVE_URL" -o "$TEMP_DIR/wireguard-installer.tar.gz" \
        || { echo "ERROR: Could not download the repository archive from GitHub."; exit 1; }
    tar -xzf "$TEMP_DIR/wireguard-installer.tar.gz" --strip-components=1 -C "$TEMP_DIR/source" \
        || { echo "ERROR: Could not extract the downloaded repository archive."; exit 1; }
    for _f in lib/common.sh lib/config.sh bin/wireguard agent/server.js scripts/migrate.sh install.sh VERSION; do
        [[ -f "$TEMP_DIR/source/$_f" ]] || { echo "ERROR: Downloaded archive is incomplete (missing $_f)."; exit 1; }
    done
    mv "$TEMP_DIR/source" "$_dest" \
        || { echo "ERROR: Could not move the downloaded repository to $_dest."; exit 1; }
    touch "$_dest/$DOWNLOAD_MARKER"
    SCRIPT_DIR="$_dest"
fi

VERSION="$(cat "$SCRIPT_DIR/VERSION" 2>/dev/null || echo "0.2.1")"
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
# yet — e.g. after a standalone scripts/migrate.sh run) is NOT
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

# abort_on_existing_peers <conf>: refuse to overwrite a WireGuard
# config that already has peers (exit status 1, message on stdout).
# It prints only the error itself — no migrate hint. The hint
# lives in print_migrate_hint() and is printed only by the guard
# abort, directly after these two lines. A config that is missing, empty, or interface-only is
# fine: a fresh install may create it, and an interface-only
# config keeps its PrivateKey (see the server-key block in main()).
abort_on_existing_peers() {
    local conf="$1"
    if [[ -s "$conf" ]] && grep -q '^\[Peer\]' "$conf"; then
        printf 'ERROR: Existing WireGuard configuration with peers detected: %s\n' "$conf"
        printf 'install.sh will not overwrite it.\n'
        return 1
    fi
    return 0
}

# print_migrate_hint: where to migrate. Migration is a separate
# step with its own one-liner; install.sh never migrates. In
# remote mode the hint is the migrate one-liner (it downloads the
# repo the same way install.sh does); in a local clone it is the
# repo's scripts/migrate.sh, preview first with --dry-run. In
# remote mode the kept download path is printed too: the tree
# stays in $PWD/wireguard-installer on every abort path.
print_migrate_hint() {
    printf 'This host already runs WireGuard. Migrate it first:\n'
    if [[ "$REMOTE_MODE" == "1" ]]; then
        printf '  curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/scripts/migrate.sh | sudo bash\n'
        printf 'Then run the install one-liner again.\n'
        printf 'The downloaded repository is kept at: %s\n' "$SCRIPT_DIR"
    else
        printf '  scripts/migrate.sh --dry-run\n'
        printf '  scripts/migrate.sh\n'
        printf 'Then run install.sh again.\n'
    fi
}

# guard_existing_peers <conf> <base> <if>: the guard call used by
# main(). Returns 0 when the install may proceed (no peers in the
# config), 1 when it must abort. A config with peers is a hard
# abort, in every mode: no question, no automatic migration.
# Migration is a separate step (scripts/migrate.sh, its own
# one-liner); the abort message points at it. A config that is
# missing, empty, or interface-only is fine: a fresh install may
# create it, and an interface-only config keeps its PrivateKey
# (see the server-key block in main()).
guard_existing_peers() {
    local conf="$1"
    if abort_on_existing_peers "$conf"; then
        return 0
    fi
    print_migrate_hint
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
                # The superadmin uses fixed example credentials
                # (superadmin / superadmin, superadmin@local) — see
                # agent/lib/users.js; they MUST be changed on first
                # login, and the agent logs them once at first start.
                /usr/local/bin/wireguard agent token-create || echo "WARNING: Could not create the agent token yet; run: wireguard agent token-create"
                node /usr/local/lib/wireguard-installer/agent/user-cli.js ensure-superadmin || echo "WARNING: Could not create the superadmin account yet."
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
        echo "Agent token and superadmin account were created above (token shown once)."
        echo "Change the superadmin password on first login."
    fi
}

# finish_after_migrate <base> <if>: finish the installation on an
# adopted install — a standalone scripts/migrate.sh run already
# wrote installer.conf and migrated the config. The adopted
# installer.conf is authoritative: it is loaded, the fresh-install
# steps (prompts, key generation, wg0.conf rewrite, sysctl) are
# skipped — migration already handled the config — and only the
# GUI question is asked, unless it was already answered in the
# prompt flow (second guard). Then the CLI, agent and GUI are
# installed as usual and the summary is printed. Note: in dry-run
# mode (WG_INSTALL_DRY_RUN=1) the installation stays a dry run
# (CLI into $BASE/.dry-run, no apt, no sysctl, no systemd); the
# migration itself already ran for real, separately.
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
    refuse_if_installed "$guard_base" || exit 1
    if [[ -f "$guard_base/installer.conf" ]]; then
        # Adopted install (a standalone scripts/migrate.sh run
        # wrote installer.conf): skip the peer guard and the
        # fresh-install steps, install on top of it.
        finish_after_migrate "$guard_base" "$guard_if"
        exit 0
    fi
    guard_existing_peers "$guard_base/$guard_if.conf" "$guard_base" "$guard_if" || exit 1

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
        finish_after_migrate "$BASE" "$WG_IF"
        exit 0
    fi
    guard_existing_peers "$WG_CONF" "$BASE" "$WG_IF" || exit 1

    echo
    echo "Installing WireGuard tools..."
    if [[ "$DRY_RUN" == "1" ]]; then
        echo "(dry run: skipping apt install)"
    elif command -v apt-get >/dev/null 2>&1; then
        apt-get update -qq
        # sqlite3 is needed for GUI users (users.db) and the audit
        # log (audit.db) when the GUI is used.
        if [[ "$GUI_ENABLED" == "yes" ]]; then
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

    install_cli_agent_gui
    print_summary "$server_public"
}

main "$@"
