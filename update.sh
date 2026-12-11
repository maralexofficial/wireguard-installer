#!/usr/bin/env bash
# update.sh - update an existing wireguard-installer installation in
# place. This is the only supported way to move an installed host
# from one version to another: re-running install.sh on an existing
# installation is refused, because an installer cannot tell a fresh
# install from an update and would silently re-ask every question
# and leave the running agent/GUI on the old code (systemctl
# enable --now does not restart a service that is already active).
#
# What update.sh does, in order:
#   1. Refuses when no installation exists (installer.conf missing
#      or /usr/local/bin/wireguard missing). Anything else is a first
#      install and belongs to install.sh.
#   2. Shows installed version -> new version; already up to date
#      exits 0 and changes nothing (no backup is created).
#   3. Refuses a downgrade unless --allow-downgrade is given.
#   4. Shows the plan (what is replaced, what is preserved, which
#      services restart) and asks once for confirmation (Enter =
#      proceed; --yes skips the question).
#   5. Backs up installer.conf, wg0.conf, clients/ and the previous
#      installed tree under <base>/backups/update-<timestamp>/.
#   6. Replaces only code: /usr/local/bin/wireguard, the lib/agent/web
#      trees, VERSION and update.sh itself, and the systemd units
#      when they changed. Configuration, users.db, tokens, secrets
#      and all client data (clients/, exports/, wg0.conf) are
#      preserved and never overwritten or deleted.
#      0.2.1 rename: a legacy /usr/local/bin/wg (0.2.0 CLI) is
#      removed — no shim is left at the old path, because a file
#      named `wg` there would shadow the system binary again.
#   7. Restarts wireguard-agent and wireguard-gui ONLY when they
#      are enabled/running (GUI on); when the GUI is off they stay
#      stopped/disabled. wg-quick and the WireGuard interface are
#      NEVER restarted or touched — tunnels stay up through an
#      update.
#   8. Verifies the update with a real check: `wireguard status` must
#      succeed, and when the GUI is on the agent health endpoint
#      (localhost:51822/health) must answer ok. A failed
#      verification is reported clearly with the backup path; the
#      update is NOT rolled back automatically — the user decides.
# No user data is deleted and no secret is written to any log.
#
# Remote one-liner (same pattern as install.sh):
#   curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/update.sh | sudo bash
# From a local clone it uses the repo next to it; piped in, it
# downloads the repo tarball for the ref (default main, override
# via WG_UPDATE_REF) and runs from there.
set -Eeuo pipefail
umask 077

REPOSITORY="https://github.com/maralexofficial/wireguard-installer"
BASE="${WG_UPDATE_BASE:-${WG_INSTALL_BASE:-/etc/wireguard}}"
PREFIX="${WG_UPDATE_PREFIX:-${WG_INSTALL_PREFIX:-/usr/local}}"
SYSTEMD_DIR="${WG_UPDATE_SYSTEMD_DIR:-/etc/systemd/system}"
SYSTEMCTL_BIN="${WG_UPDATE_SYSTEMCTL_BIN:-systemctl}"
REF="${WG_UPDATE_REF:-main}"
ARCHIVE_URL="${WG_UPDATE_ARCHIVE_URL:-$REPOSITORY/archive/$REF.tar.gz}"
LIB_DIR="$PREFIX/lib/wireguard-installer"
WG_BIN="$PREFIX/bin/wireguard"
# Legacy 0.2.0 CLI path: updated from it, then removed (see the
# rename step below). Never a shim — a file named `wg` in $PREFIX/bin
# would shadow the system binary again.
LEGACY_BIN="$PREFIX/bin/wg"
TEMP_DIR=""
BACKUP_DIR=""
ALLOW_DOWNGRADE=0
YES=0

info() { printf '%s\n' "$*"; }
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# Progress reporting — numbered steps plus a heartbeat for long
# commands, so a silent download / npm ci / frontend build never
# looks like a crashed script. The output is plain text only, no
# carriage returns, no ANSI escapes: it stays readable (and
# grep-able) when the script is piped through a one-liner or
# captured to a log. On a TTY the same lines are printed — a
# heartbeat line is unambiguous in every mode, including when
# stdout is redirected.
# update.sh is standalone (it resolves its source only after the
# download), so it carries its own copy; install.sh and
# lib/common.sh carry an identical one. Small duplication,
# consistent style.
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
# (see _backend_npm_ci / _frontend_build below), so the heartbeat
# still reaches the terminal.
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

# _backend_npm_ci: backend `npm ci` in $LIB_DIR/web/server, with
# npm's own output discarded (the redirect is inside this subshell,
# so the run_long heartbeat still reaches the terminal).
_backend_npm_ci() {
    (cd "$LIB_DIR/web/server" && npm ci --omit=dev --no-audit --no-fund >/dev/null 2>&1)
}

# _frontend_build: frontend `npm ci && npm run build` in the update
# source, with npm's own output discarded (same as above).
_frontend_build() {
    (cd "$SOURCE_ROOT/web/frontend" && npm ci --no-audit --no-fund >/dev/null 2>&1 && npm run build >/dev/null 2>&1)
}

usage() {
    cat <<EOF
Usage:
  sudo ./update.sh [--ref <ref>] [--allow-downgrade] [--yes]

Update an existing wireguard-installer installation in place.

Options:
  --ref <ref>        Git ref to update from (default: main, or \$WG_UPDATE_REF)
  --allow-downgrade  Allow updating to an older version than the installed one
  --yes              Skip the one confirmation prompt
  --help             Show this help
EOF
}

# config_value <key> <default>: one key from installer.conf.
config_value() {
    local value=""
    if [[ -f "$BASE/installer.conf" ]]; then
        value="$(grep -E "^${1}=" "$BASE/installer.conf" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
    fi
    printf '%s' "${value:-$2}"
}

# version_cmp A B: prints -1 if A < B, 0 if equal, 1 if A > B
# (sort -V, the same comparison install.sh documents).
version_cmp() {
    local a="$1" b="$2" first
    if [[ "$a" == "$b" ]]; then printf '%s' '0'; return 0; fi
    first="$(printf '%s\n%s\n' "$a" "$b" | sort -V | head -n 1)"
    if [[ "$first" == "$a" ]]; then printf '%s' '-1'; else printf '%s' '1'; fi
}

# _has_systemctl: 0 when systemctl exists and systemd is running.
# WG_UPDATE_FORCE_SYSTEMCTL=1 overrides the systemd check (tests
# only, where systemctl is a mock).
_has_systemctl() {
    command -v "$SYSTEMCTL_BIN" >/dev/null 2>&1 \
        && { [[ -d /run/systemd/system ]] || [[ "${WG_UPDATE_FORCE_SYSTEMCTL:-0}" == "1" ]]; }
}

cleanup_temp_dir() {
    [[ -n "$TEMP_DIR" ]] && rm -rf -- "$TEMP_DIR"
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --ref) [[ -n "${2:-}" ]] || fail "--ref needs a value."; REF="$2"; shift 2 ;;
        --allow-downgrade) ALLOW_DOWNGRADE=1; shift ;;
        --yes) YES=1; shift ;;
        --help|-h) usage; exit 0 ;;
        *) fail "Unknown option: $1. See update.sh --help." ;;
    esac
done

# A real update touches system paths, so it needs root — the same
# escape hatch the test suite uses for its mocked runs.
[[ "${WG_SKIP_ROOT_CHECK:-0}" == "1" ]] || [[ $EUID -eq 0 ]] || { echo "ERROR: Run as root."; exit 1; }

# 1. An update requires an existing installation. Anything else is a
# first install and belongs to install.sh. A legacy 0.2.0 install
# (CLI at /usr/local/bin/wg) counts as installed and is migrated.
progress_begin 8
progress_step "Checking for an existing installation"
if [[ ! -f "$BASE/installer.conf" ]] || { [[ ! -x "$WG_BIN" ]] && [[ ! -x "$LEGACY_BIN" ]]; }; then
    fail "No wireguard-installer installation found (needs $BASE/installer.conf and $WG_BIN or the legacy $LEGACY_BIN). Run install.sh for a first installation:
  curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/install.sh | sudo bash"
fi
[[ -f "$LIB_DIR/VERSION" ]] || fail "Installed VERSION file is missing: $LIB_DIR/VERSION"
OLD_VERSION="$(tr -d '[:space:]' < "$LIB_DIR/VERSION")"
[[ "$OLD_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Installed version is not a plain MAJOR.MINOR.PATCH version: $OLD_VERSION"
progress_done

# Resolve the update source: an explicit source directory (test
# hook), the checkout this script runs from, or a GitHub tarball.
progress_step "Resolving the update source"
SOURCE_ROOT=""
SCRIPT_PATH="${BASH_SOURCE[0]:-}"
if [[ -n "${WG_UPDATE_SOURCE_DIR:-}" ]]; then
    SOURCE_ROOT="$WG_UPDATE_SOURCE_DIR"
    [[ -d "$SOURCE_ROOT" ]] || fail "Update source directory does not exist: $SOURCE_ROOT"
elif [[ -n "$SCRIPT_PATH" && -f "$SCRIPT_PATH" ]]; then
    _script_dir="$(cd -- "$(dirname -- "$SCRIPT_PATH")" && pwd -P)"
    _lib_real="$(cd -- "$LIB_DIR" && pwd -P)"
    # When update.sh runs from the installed tree itself, that copy
    # is the installed version, not an update source.
    if [[ "$_script_dir" != "$_lib_real" ]] \
        && [[ -f "$_script_dir/bin/wireguard" && -f "$_script_dir/lib/common.sh" \
        && -f "$_script_dir/agent/server.js" && -f "$_script_dir/VERSION" ]]; then
        SOURCE_ROOT="$_script_dir"
    fi
fi

if [[ -z "$SOURCE_ROOT" ]]; then
    command -v curl >/dev/null 2>&1 || fail "curl is required for online updates."
    command -v tar >/dev/null 2>&1 || fail "tar is required for online updates."
    [[ "$REF" =~ ^[A-Za-z0-9._/-]+$ && "$REF" != *".."* ]] || fail "Invalid source ref: $REF"
    [[ -n "${WG_UPDATE_ARCHIVE_URL:-}" ]] || ARCHIVE_URL="$REPOSITORY/archive/$REF.tar.gz"
    info "Downloading wireguard-installer from GitHub ($REF)..."
    TEMP_DIR="$(mktemp -d)"
    trap 'cleanup_temp_dir' EXIT
    mkdir -p "$TEMP_DIR/source"
    run_long "Downloading wireguard-installer from GitHub ($REF)" curl --fail --silent --show-error --location "$ARCHIVE_URL" -o "$TEMP_DIR/wireguard-installer.tar.gz" \
        || fail "Could not download the repository archive from GitHub."
    tar -xzf "$TEMP_DIR/wireguard-installer.tar.gz" --strip-components=1 -C "$TEMP_DIR/source" \
        || fail "Could not extract the downloaded repository archive."
    SOURCE_ROOT="$TEMP_DIR/source"
fi

for _f in bin/wireguard lib/common.sh lib/config.sh agent/server.js agent/wireguard-agent.service web/server/server.js web/wireguard-gui.service install.sh update.sh uninstall.sh VERSION; do
    [[ -f "$SOURCE_ROOT/$_f" ]] || fail "Update source is incomplete (missing $_f)."
done
NEW_VERSION="$(tr -d '[:space:]' < "$SOURCE_ROOT/VERSION")"
[[ "$NEW_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Update source version is not a plain MAJOR.MINOR.PATCH version: $NEW_VERSION"
progress_done

# 2/3. Version decision before anything is changed or backed up.
progress_step "Checking versions"
info "Installed version: $OLD_VERSION; update source version: $NEW_VERSION."
COMPARISON="$(version_cmp "$NEW_VERSION" "$OLD_VERSION")"
if [[ "$COMPARISON" == "0" ]]; then
    info "wireguard-installer $OLD_VERSION is already up to date. Nothing to do."
    exit 0
fi
if [[ "$COMPARISON" == "-1" && "$ALLOW_DOWNGRADE" != "1" ]]; then
    fail "Refusing downgrade from $OLD_VERSION to $NEW_VERSION. Pass --allow-downgrade to update anyway."
fi
if [[ "$COMPARISON" == "-1" ]]; then
    info "Downgrading from $OLD_VERSION to $NEW_VERSION as explicitly requested."
else
    info "Updating wireguard-installer from $OLD_VERSION to $NEW_VERSION."
fi
progress_done

WG_IF="$(config_value WG_IF wg0)"
GUI_ENABLED="$(config_value GUI_ENABLED no)"
AGENT_PORT="$(config_value AGENT_PORT 51822)"

# 4. Show the plan, ask once for confirmation (Enter = proceed).
progress_step "Update plan and confirmation"
info ""
info "Update plan:"
info "  Version:   $OLD_VERSION -> $NEW_VERSION"
if [[ -x "$LEGACY_BIN" ]]; then
    info "  Rename:    CLI moves from $LEGACY_BIN to $WG_BIN;"
    info "             the legacy binary is removed (no shim — a file"
    info "             named wg there would shadow the system binary again)."
fi
info "  Replaced:  $WG_BIN, $LIB_DIR/lib, $LIB_DIR/agent, $LIB_DIR/web,"
info "             $LIB_DIR/VERSION, $LIB_DIR/update.sh, systemd units (when changed)"
info "  Preserved: installer.conf, users.db, agent-token (+ hash),"
info "             agent-identity-secret, express-session-secret, smtp-password,"
info "             clients/, exports/, wg0.conf (never touched)"
if [[ "$GUI_ENABLED" == "yes" ]]; then
    info "  Services:  wireguard-agent and wireguard-gui restart (only if enabled/running)"
else
    info "  Services:  none restart (GUI is off; agent and GUI stay stopped/disabled)"
fi
info "  Interface: wg-quick@$WG_IF is NEVER restarted; tunnels stay up."
if [[ "$YES" == "0" ]]; then
    _tty_fd=""
    if [[ -t 0 ]]; then
        _tty_fd="0"
    elif [[ -r /dev/tty ]] && { exec 3</dev/tty; } 2>/dev/null; then
        _tty_fd="3"
    else
        fail "No terminal for the confirmation question. Pass --yes to update without asking."
    fi
    _answer=""
    if ! read -r -p "Proceed with the update? [Y/n]: " _answer <&"$_tty_fd"; then
        [[ "$_tty_fd" == "3" ]] && exec 3<&-
        fail "Update aborted (could not read an answer)."
    fi
    [[ "$_tty_fd" == "3" ]] && exec 3<&-
    if [[ -n "$_answer" && "$_answer" != "y" && "$_answer" != "Y" && "$_answer" != "yes" && "$_answer" != "YES" ]]; then
        info "Update aborted."
        exit 1
    fi
fi
progress_done

# 5. Backup before replacing anything. Backup failure aborts before
# any replacement.
progress_step "Creating a backup"
BACKUP_DIR="$BASE/backups/update-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP_DIR" || fail "Could not create the backup directory: $BACKUP_DIR"
cp -a "$BASE/installer.conf" "$BACKUP_DIR/installer.conf" || fail "Could not back up installer.conf."
[[ -f "$BASE/$WG_IF.conf" ]] && cp -a "$BASE/$WG_IF.conf" "$BACKUP_DIR/$WG_IF.conf" || true
[[ -d "$BASE/clients" ]] && cp -a "$BASE/clients" "$BACKUP_DIR/clients" || true
mkdir -p "$BACKUP_DIR/previous-tree" || fail "Could not create the backup directory: $BACKUP_DIR"
cp -a "$LIB_DIR/." "$BACKUP_DIR/previous-tree/" || fail "Could not back up the previous installed tree."
info "Backup created: $BACKUP_DIR"
progress_done

# 6. Replace only code. Configuration, users, tokens, secrets and
# all client data live in $BASE and are never touched here.
progress_step "Replacing code"
install -m 755 "$SOURCE_ROOT/bin/wireguard" "$WG_BIN"
# 0.2.1 rename: remove the legacy CLI — but ONLY when it really is
# the CLI script (header marker). A file named `wg` that is not
# the CLI (e.g. a system binary placed there) must never be
# deleted; leaving it is safe, because nothing named `wg` shadows
# anything anymore once the CLI is called `wireguard`.
if [[ -e "$LEGACY_BIN" ]]; then
    if head -c 2048 "$LEGACY_BIN" 2>/dev/null | grep -q 'wireguard-installer CLI'; then
        rm -f "$LEGACY_BIN"
        info "Removed legacy CLI: $LEGACY_BIN"
    else
        echo "WARNING: $LEGACY_BIN is not the wireguard-installer CLI; leaving it in place."
    fi
fi
rm -rf "${LIB_DIR:?}/lib" && cp -r "$SOURCE_ROOT/lib" "$LIB_DIR/lib"
rm -rf "${LIB_DIR:?}/agent" && cp -r "$SOURCE_ROOT/agent" "$LIB_DIR/agent"
# The Express backend (wireguard-gui user) requires agent/lib/*,
# so the agent tree must be world-readable (repo files are 660;
# with umask 077 a plain cp -r installs them as 600).
chmod -R a+rX "$LIB_DIR/agent"
cp "$SOURCE_ROOT/VERSION" "$LIB_DIR/VERSION"
install -m 755 "$SOURCE_ROOT/update.sh" "$LIB_DIR/update.sh"
# Web GUI (backend + frontend dist). The GitHub tarball contains
# neither node_modules nor the built frontend dist (both are
# gitignored), so those two are handled specially:
# - backend: replace the code, then re-run `npm ci --omit=dev`
#   in $LIB_DIR/web/server so the installed deps always match
#   the new lock file. A kept node_modules alone is NOT enough:
#   the live install (2026-12-09) had no node_modules at all and
#   the GUI service crash-looped with MODULE_NOT_FOUND for
#   express. A failed npm ci is only a warning (the kept
#   node_modules may still work); WG_UPDATE_SKIP_BACKEND_NPM_CI=1
#   skips it (tests only).
# - frontend dist: the source's dist wins when present; otherwise
#   it is built from the new sources (like install.sh does); when
#   no build is possible the installed dist is kept with a warning.
install -d -m 755 "$LIB_DIR/web/server"
find "$LIB_DIR/web/server" -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} + 2>/dev/null || true
cp -r "$SOURCE_ROOT/web/server/." "$LIB_DIR/web/server/"
if [[ "${WG_UPDATE_SKIP_BACKEND_NPM_CI:-0}" != "1" ]] && command -v npm >/dev/null 2>&1; then
    if run_long "Installing backend dependencies (npm ci)" _backend_npm_ci; then
        info "Backend dependencies installed (npm ci)."
    else
        echo "WARNING: Could not install the web backend dependencies; run 'npm ci --omit=dev' in $LIB_DIR/web/server."
    fi
elif [[ "${WG_UPDATE_SKIP_BACKEND_NPM_CI:-0}" != "1" ]]; then
    echo "WARNING: npm was not found, so the web backend dependencies were not re-installed; run 'npm ci --omit=dev' in $LIB_DIR/web/server."
fi
if [[ -d "$SOURCE_ROOT/web/frontend/dist" ]]; then
    rm -rf "${LIB_DIR:?}/web/frontend"
    install -d -m 755 "$LIB_DIR/web/frontend"
    cp -r "$SOURCE_ROOT/web/frontend/dist" "$LIB_DIR/web/frontend/dist"
elif [[ "${WG_UPDATE_SKIP_FRONTEND_BUILD:-0}" != "1" ]] && command -v npm >/dev/null 2>&1 && command -v node >/dev/null 2>&1; then
    if run_long "Building the React frontend (npm ci + build)" _frontend_build \
        && [[ -f "$SOURCE_ROOT/web/frontend/dist/index.html" ]]; then
        rm -rf "${LIB_DIR:?}/web/frontend"
        install -d -m 755 "$LIB_DIR/web/frontend"
        cp -r "$SOURCE_ROOT/web/frontend/dist" "$LIB_DIR/web/frontend/dist"
        info "Frontend rebuilt from the new sources."
    else
        echo "WARNING: Could not build the React frontend; keeping the installed dist."
    fi
elif [[ ! -f "$LIB_DIR/web/frontend/dist/index.html" ]]; then
    echo "WARNING: No frontend dist in the update source and none installed; the web GUI has no frontend until one is built."
else
    echo "WARNING: No frontend dist in the update source and no build possible; keeping the installed dist."
fi
# Deterministic modes for the whole installed web tree (same
# reason as install.sh: the backend runs as the unprivileged
# wireguard-gui user; a plain cp -r / npm ci under umask 077
# leaves files unreadable — live finding 2026-12-09).
chmod -R a+rX "$LIB_DIR/web"
# Session revocations: the backend must be able to WRITE
# <base>/express-session-revocations.json on every logout,
# password change and password reset — but BASE is 710 (group
# traverse-only), so the file must already exist owned by the
# backend user. Installs predating 0.2.5 never created it, and
# every password change / logout answered 500 AFTER the change
# already succeeded (live on node1, 0.2.4, 2026-12-10). Create
# it here when missing (content is the empty revocation list)
# and fix owner/mode when present. Mirrors
# _web_ensure_revocations_file in lib/web.sh (install / GUI-on
# path); kept inline because update.sh is standalone.
_rev_file="$BASE/express-session-revocations.json"
if [[ ! -f "$_rev_file" ]]; then
    printf '%s\n' '{"tokens":{},"users":{}}' > "$_rev_file" 2>/dev/null || true
fi
if getent passwd "${WG_WEB_USER:-wireguard-gui}" >/dev/null 2>&1; then
    chown "${WG_WEB_USER:-wireguard-gui}:${WG_WEB_USER:-wireguard-gui}" "$_rev_file" 2>/dev/null || true
fi
chmod 600 "$_rev_file" 2>/dev/null || true
unset _rev_file
# Session registry (0.2.10): the backend must be able to WRITE
# <base>/express-sessions.json on every login, logout and session
# revoke — same BASE 710 trap as the revocations file. Installs
# predating 0.2.10 never created it; without it every login
# still works (recording is best-effort) but no session is ever
# listed. Create it here when missing (content is the empty
# registry) and fix owner/mode when present. Mirrors
# _web_ensure_sessions_file in lib/web.sh (install / GUI-on
# path); kept inline because update.sh is standalone.
_ses_file="$BASE/express-sessions.json"
if [[ ! -f "$_ses_file" ]]; then
    printf '%s\n' '{"sessions":[]}' > "$_ses_file" 2>/dev/null || true
fi
if getent passwd "${WG_WEB_USER:-wireguard-gui}" >/dev/null 2>&1; then
    chown "${WG_WEB_USER:-wireguard-gui}:${WG_WEB_USER:-wireguard-gui}" "$_ses_file" 2>/dev/null || true
fi
chmod 600 "$_ses_file" 2>/dev/null || true
unset _ses_file
# Re-apply the executable bits on the installed entry points (a
# snapshot push writes every file as 0644).
chmod 755 "$WG_BIN" "$LIB_DIR/update.sh"
_units_changed=0
for _unit in wireguard-agent wireguard-gui; do
    _src=""
    if [[ "$_unit" == "wireguard-agent" ]]; then _src="$SOURCE_ROOT/agent/wireguard-agent.service";
    else _src="$SOURCE_ROOT/web/wireguard-gui.service"; fi
    if [[ ! -f "$SYSTEMD_DIR/$_unit.service" ]] || ! cmp -s "$_src" "$SYSTEMD_DIR/$_unit.service"; then
        install -m 644 "$_src" "$SYSTEMD_DIR/$_unit.service"
        _units_changed=1
    fi
done
progress_done

# 7. Restart the agent and the GUI ONLY when they are
# enabled/running. Never touch wg-quick or the interface.
progress_step "Restarting services"
declare -a RESTARTED=()
if _has_systemctl; then
    [[ "$_units_changed" == "1" ]] && "$SYSTEMCTL_BIN" daemon-reload
    for _unit in wireguard-agent wireguard-gui; do
        if "$SYSTEMCTL_BIN" is-enabled --quiet "$_unit" 2>/dev/null \
            || "$SYSTEMCTL_BIN" is-active --quiet "$_unit" 2>/dev/null; then
            "$SYSTEMCTL_BIN" restart "$_unit" || echo "WARNING: Could not restart $_unit."
            RESTARTED+=("$_unit")
        fi
    done
    if [[ ${#RESTARTED[@]} -gt 0 ]]; then
        info "Restarted services: ${RESTARTED[*]}"
    else
        info "No service restarted (agent and GUI are disabled/stopped)."
    fi
else
    info "No systemd found; services cannot be restarted here."
fi
progress_done

# 8. Verify with a real check. A failed verification is a failed
# update: files are already replaced, so the backup path is
# printed for a manual restore instead of silently continuing.
#
# Both checks RETRY for a bounded time: a service that was just
# restarted is not ready instantly. Live on 2026-12-10 the agent
# health check ran once, right after the restart, and failed
# because the agent was not up yet — minutes later it answered ok
# and the update turned out fine. A single check would report a
# good update as failed; retrying (up to _VERIFY_RETRIES seconds,
# one attempt per second) waits for the service instead.
# _VERIFY_RETRIES is env-overridable for tests
# (WG_UPDATE_VERIFY_RETRIES).
_VERIFY_RETRIES="${WG_UPDATE_VERIFY_RETRIES:-30}"
wait_for_ok() {
    local _label="$1" _max="$2"
    shift 2
    local _t=0
    while true; do
        if "$@" >/dev/null 2>&1; then
            return 0
        fi
        _t=$((_t + 1))
        if [[ $_t -ge $_max ]]; then
            return 1
        fi
        if [[ $_t -eq 1 ]]; then
            info "Waiting for $_label... (up to ${_max}s)"
        fi
        sleep 1
    done
}
_status_ok() {
    WG_BASE="$BASE" WG_LIB_DIR="$LIB_DIR/lib" timeout 5 "$WG_BIN" status
}
_health_ok() {
    curl -fsS --max-time 2 "$1" 2>/dev/null | grep -q '"status":"ok"'
}
progress_step "Verifying the update"
# Bound each `wireguard status` attempt with `timeout`: a hung
# status (e.g. the old self-recursion deadlock, where the CLI
# re-invoked itself and blocked on its own lock) must fail fast
# instead of hanging the update forever.
if ! wait_for_ok "wireguard status" "$_VERIFY_RETRIES" _status_ok; then
    fail "Update verification failed: 'wireguard status' did not succeed. Files were already replaced; the backup is at $BACKUP_DIR."
fi
info "Verification: wireguard status OK."
if [[ "$GUI_ENABLED" == "yes" ]]; then
    _health_url="${WG_UPDATE_AGENT_HEALTH_URL:-http://127.0.0.1:$AGENT_PORT/health}"
    if ! command -v curl >/dev/null 2>&1; then
        fail "Update verification failed: curl is required to check the agent health endpoint. Files were already replaced; the backup is at $BACKUP_DIR."
    fi
    if wait_for_ok "agent health" "$_VERIFY_RETRIES" _health_ok "$_health_url"; then
        info "Verification: agent health OK."
    else
        fail "Update verification failed: the agent health endpoint ($_health_url) did not answer ok. Files were already replaced; the backup is at $BACKUP_DIR."
    fi
fi
progress_done

info ""
info "Updated wireguard-installer from $OLD_VERSION to $NEW_VERSION."
info "Backup: $BACKUP_DIR"

# Audit row for the finished update (0.2.17, actor "updater").
# Best effort, never fails the update. update.sh is
# standalone, so it sources the freshly installed agent lib
# (lib/agent.sh + lib/common.sh are pure function definitions
# — common.sh only sets three progress counters) instead of
# duplicating cli_audit's INSERT. The canonical writer stays
# cli_audit in lib/agent.sh.
if [[ -f "$LIB_DIR/lib/common.sh" && -f "$LIB_DIR/lib/agent.sh" ]]; then
    # shellcheck source=/dev/null
    source "$LIB_DIR/lib/common.sh" 2>/dev/null || true
    # shellcheck source=/dev/null
    source "$LIB_DIR/lib/agent.sh" 2>/dev/null || true
    cli_audit "update" "updater" "from=$OLD_VERSION to=$NEW_VERSION" 2>/dev/null || true
fi
