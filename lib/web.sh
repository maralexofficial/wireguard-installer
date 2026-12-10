#!/usr/bin/env bash
# lib/web.sh - install and manage the web GUI (Express backend +
# React frontend). The GUI files are ALWAYS installed by
# install.sh, like the agent files; only the SERVICE runs when the
# GUI is enabled (GUI_ENABLED=yes). The backend runs unprivileged
# as the wireguard-gui user and talks to the privileged agent on
# localhost only. It needs read access to two secret files under
# <base> — the agent token and the identity secret — granted here
# via group + chmod 640; the files stay mode 600 for everyone else.
# shellcheck shell=bash

WEB_INSTALL_DIR="${WG_WEB_INSTALL_DIR:-/usr/local/lib/wireguard-installer/web}"
WEB_SYSTEMD_DIR="${WG_WEB_SYSTEMD_DIR:-/etc/systemd/system}"
WEB_USER="${WG_WEB_USER:-wireguard-gui}"

# _web_dir: where the GUI code lives. Installed location first,
# then the checkout next to this repo (development / tests).
_web_dir() {
    if [[ -d "$WEB_INSTALL_DIR" && -f "$WEB_INSTALL_DIR/server/server.js" ]]; then
        printf '%s' "$WEB_INSTALL_DIR"
        return 0
    fi
    local here
    here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
    if [[ -f "$here/web/server/server.js" ]]; then
        printf '%s' "$here/web"
        return 0
    fi
    printf '%s' "$WEB_INSTALL_DIR"
}

# _web_installed: 0 when the GUI is installed at the system path
# (the only case where `wireguard gui on/off` should touch its service).
_web_installed() {
    [[ -f "$WEB_INSTALL_DIR/server/server.js" ]]
}

_web_has_systemctl() {
    command -v systemctl >/dev/null 2>&1 \
        && { [[ -d /run/systemd/system ]] || [[ "${WG_AGENT_FORCE_SYSTEMCTL:-0}" == "1" ]]; }
}

# _web_ensure_revocations_file: the GUI backend (wireguard-gui)
# must WRITE <base>/express-session-revocations.json on every
# logout, password change and password reset (see
# web/server/lib/revocations.js) — but BASE is 710 (group
# traverse-only, no write), so the backend can never CREATE the
# file itself. Without it, saveRevocations throws EACCES AFTER
# the agent already changed the password, and Express answers
# 500 — live on node1 2026-12-10 (0.2.4): the password change
# succeeded in users.db, the GUI showed "Request failed (500)."
# (nginx replaces the JSON body with the static 500.html page),
# and the old session stayed valid. So the file is pre-created
# HERE (root, at install / GUI-on / update time), owned by the
# backend user, mode 600; an existing file keeps its content and
# only gets its owner/mode fixed. Best effort, never fatal: a
# missing backend user (tests) just skips the chown.
_web_ensure_revocations_file() {
    local file="$BASE/express-session-revocations.json"
    if [[ ! -f "$file" ]]; then
        printf '%s\n' '{"tokens":{},"users":{}}' > "$file" 2>/dev/null || return 0
    fi
    if getent passwd "$WEB_USER" >/dev/null 2>&1; then
        chown "$WEB_USER:$WEB_USER" "$file" 2>/dev/null || true
    fi
    chmod 600 "$file" 2>/dev/null || true
}

# _web_ensure_sessions_file: the GUI backend (wireguard-gui)
# must WRITE <base>/express-sessions.json on every login,
# logout and session revoke (see web/server/lib/sessions.js) —
# but BASE is 710 (group traverse-only, no write), so the
# backend can never CREATE the file itself. Same trap as the
# revocations file (0.2.5): pre-create it HERE (root, at install
# / GUI-on / update time), owned by the backend user, mode 600;
# an existing file keeps its content and only gets its owner/mode
# fixed. Best effort, never fatal.
_web_ensure_sessions_file() {
    local file="$BASE/express-sessions.json"
    if [[ ! -f "$file" ]]; then
        printf '%s\n' '{"sessions":[]}' > "$file" 2>/dev/null || return 0
    fi
    if getent passwd "$WEB_USER" >/dev/null 2>&1; then
        chown "$WEB_USER:$WEB_USER" "$file" 2>/dev/null || true
    fi
    chmod 600 "$file" 2>/dev/null || true
}

# _web_grant_secret_access: the backend user must read installer.conf
# (loadConfig at startup), the agent token and the identity secret.
# Group wireguard-gui + 640 keeps them unreadable for everyone else.
# BASE itself is 700 on fresh installs, so the group also gets
# traverse-only access (710: group x, no directory listing) —
# without it every file grant below is a no-op. Private keys stay
# 600 root and unreadable by the backend user, by design. Skipped
# silently when a file does not exist yet (created later by `wg
# agent token-create` / `wireguard gui on` — grant again then via
# web_install/web_enable). The agent ALSO grants the token and the
# identity secret at creation time (lib/agent.sh), so a grant can
# never go stale when a token is created after the install-time
# grant ran.
_web_grant_secret_access() {
    local plain="${AGENT_TOKEN_FILE%.hash}"
    if ! getent group "$WEB_USER" >/dev/null 2>&1; then
        return 0
    fi
    # Traverse-only for the group on BASE (no listing).
    chgrp "$WEB_USER" "$BASE" 2>/dev/null || true
    chmod 710 "$BASE" 2>/dev/null || true
    # installer.conf: read by the backend at startup.
    if [[ -f "$BASE/installer.conf" ]]; then
        chgrp "$WEB_USER" "$BASE/installer.conf" 2>/dev/null || true
        chmod 640 "$BASE/installer.conf" 2>/dev/null || true
    fi
    for f in "$plain" "$AGENT_IDENTITY_SECRET_FILE"; do
        if [[ -f "$f" ]]; then
            chgrp "$WEB_USER" "$f" 2>/dev/null || true
            chmod 640 "$f" 2>/dev/null || true
        fi
    done
    # Session secret: created by the installer (or by Express on
    # first start) so the backend can sign login cookies.
    if [[ ! -f "$BASE/express-session-secret" ]]; then
        openssl rand -hex 32 > "$BASE/express-session-secret" 2>/dev/null || true
    fi
    if [[ -f "$BASE/express-session-secret" ]]; then
        chgrp "$WEB_USER" "$BASE/express-session-secret" 2>/dev/null || true
        chmod 640 "$BASE/express-session-secret" 2>/dev/null || true
    fi
    # Session revocations: the backend must be able to WRITE this
    # file (see _web_ensure_revocations_file) — BASE 710 alone
    # would leave every password change and logout at 500.
    _web_ensure_revocations_file
    # Session registry: the backend must be able to WRITE this
    # file on every login, logout and session revoke (see
    # _web_ensure_sessions_file) — same BASE 710 trap.
    _web_ensure_sessions_file
}

# _web_backend_npm_ci <dir>: backend `npm ci` in a directory,
# npm's own output discarded (the redirect is inside this subshell,
# so the run_long heartbeat still reaches the terminal).
_web_backend_npm_ci() {
    (cd "$1" && npm ci --omit=dev --no-audit --no-fund >/dev/null 2>&1)
}

# _web_frontend_build <dir>: frontend `npm ci && npm run build`
# in a directory, npm's own output discarded (same as above).
_web_frontend_build() {
    (cd "$1" && npm ci --no-audit --no-fund >/dev/null 2>&1 && npm run build >/dev/null 2>&1)
}

# web_install <gui_enabled>: install the GUI files + unit, grant
# secret access, and set the service state. In a dry run nothing
# is installed; the intended state is recorded under .dry-run.
web_install() {
    local gui_enabled="${1:-no}"
    local dir
    dir="$(_web_dir)"
    echo "Installing the web GUI (Express backend + React app, always installed)..."
    if [[ "${DRY_RUN:-0}" == "1" ]]; then
        mkdir -p "$BASE/.dry-run/web/server"
        cp -r "$dir/server/"* "$BASE/.dry-run/web/server/" 2>/dev/null || true
        # Backend dependencies would be installed with npm ci (the
        # tarball ships no node_modules); record that, like the
        # service-state files below.
        printf 'npm-ci\n' > "$BASE/.dry-run/web/backend-deps"
        echo "(dry run: backend dependencies would be installed with npm ci)"
        cp "$dir/wireguard-gui.service" "$BASE/.dry-run/wireguard-gui.service" 2>/dev/null || true
        if [[ -d "$dir/frontend/dist" ]]; then
            mkdir -p "$BASE/.dry-run/web/frontend"
            cp -r "$dir/frontend/dist" "$BASE/.dry-run/web/frontend/dist"
        fi
        if [[ "$gui_enabled" == "yes" ]]; then
            printf 'enabled\n' > "$BASE/.dry-run/web-service"
            echo "(dry run: web GUI service would be enabled and started)"
        else
            printf 'disabled\n' > "$BASE/.dry-run/web-service"
            echo "(dry run: web GUI service would be disabled and stopped)"
        fi
        return 0
    fi
    # Unprivileged backend user (idempotent).
    if ! getent group "$WEB_USER" >/dev/null 2>&1; then
        groupadd --system "$WEB_USER" 2>/dev/null || true
    fi
    if ! id -u "$WEB_USER" >/dev/null 2>&1; then
        useradd --system --no-create-home --home-dir /nonexistent \
            --shell /usr/sbin/nologin --gid "$WEB_USER" "$WEB_USER" 2>/dev/null || true
    fi
    install -d -m 755 "$WEB_INSTALL_DIR/server"
    cp -r "$dir/server/"* "$WEB_INSTALL_DIR/server/"
    chmod 755 "$WEB_INSTALL_DIR/server"
    # Backend dependencies: the tarball ships no node_modules
    # (gitignored), so install them now — without express, `node
    # server.js` dies with MODULE_NOT_FOUND and the GUI service
    # crash-loops (live finding 2026-12-09). Same pattern as the
    # frontend build below.
    if command -v npm >/dev/null 2>&1; then
        run_long "Installing backend dependencies (npm ci)" _web_backend_npm_ci "$WEB_INSTALL_DIR/server" \
            || echo "WARNING: Could not install the web backend dependencies; run 'npm ci --omit=dev' in $WEB_INSTALL_DIR/server and re-run the installer."
    else
        echo "WARNING: npm was not found, so the web backend dependencies were not installed; install Node.js and run 'npm ci --omit=dev' in $WEB_INSTALL_DIR/server."
    fi
    # Frontend: build it when no dist exists yet (needs node+npm).
    if [[ ! -f "$dir/frontend/dist/index.html" ]]; then
        if command -v npm >/dev/null 2>&1; then
            run_long "Building the React frontend (npm ci + build)" _web_frontend_build "$dir/frontend" \
                || echo "WARNING: Could not build the React frontend; run 'npm run build' in $dir/frontend and re-run the installer."
        else
            echo "WARNING: npm was not found, so the React frontend was not built; install Node.js and build $dir/frontend."
        fi
    fi
    if [[ -d "$dir/frontend/dist" ]]; then
        install -d -m 755 "$WEB_INSTALL_DIR/frontend"
        cp -r "$dir/frontend/dist" "$WEB_INSTALL_DIR/frontend/dist"
    fi
    # Deterministic modes for the whole installed web tree: the
    # backend runs as the unprivileged wireguard-gui user and must
    # read every file. Repo files are 660; with umask 077 a plain
    # cp -r installs them as 600 and the service dies with
    # ERR_INVALID_PACKAGE_CONFIG on its own package.json (live
    # finding 2026-12-09). npm ci runs under the same umask, so
    # this must come AFTER it. a+rX = dirs 755, files 644
    # (preserving existing +x).
    chmod -R a+rX "$WEB_INSTALL_DIR"
    install -m 644 "$dir/wireguard-gui.service" "$WEB_SYSTEMD_DIR/wireguard-gui.service"
    _web_grant_secret_access
    if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
        systemctl daemon-reload
        if [[ "$gui_enabled" == "yes" ]]; then
            systemctl enable --now wireguard-gui || echo "WARNING: Could not start wireguard-gui yet."
        else
            systemctl disable --now wireguard-gui 2>/dev/null || true
            echo "Web GUI installed but not running (GUI is off). Enable it later with: wireguard gui on"
        fi
    else
        echo "No systemd found; the web GUI files are installed, but the service cannot be started here."
    fi
}

# web_enable: start the GUI service (only when it is installed).
# Also re-grants secret access — the token/secret may have been
# created after the install.
web_enable() {
    _web_installed || return 0
    _web_grant_secret_access
    if ! _web_has_systemctl; then
        return 0
    fi
    systemctl enable --now wireguard-gui 2>/dev/null || true
}

# web_disable: stop the GUI service (only when it is installed).
web_disable() {
    _web_installed || return 0
    if ! _web_has_systemctl; then
        return 0
    fi
    systemctl disable --now wireguard-gui 2>/dev/null || true
}

# web_status: installed / service state. Never prints a token.
web_status() {
    local dir installed
    dir="$(_web_dir)"
    if [[ -f "$dir/server/server.js" ]]; then
        installed="yes ($dir)"
    else
        installed="no"
    fi
    printf 'Web GUI installed: %s\n' "$installed"
    if _web_has_systemctl; then
        if systemctl is-active --quiet wireguard-gui 2>/dev/null; then
            printf 'Web GUI service: active'
        else
            printf 'Web GUI service: inactive'
        fi
        if systemctl is-enabled --quiet wireguard-gui 2>/dev/null; then
            printf ' (enabled)\n'
        else
            printf ' (disabled)\n'
        fi
    else
        printf 'Web GUI service: unknown (no systemd)\n'
    fi
    printf 'Web GUI listen:  %s:%s\n' "${GUI_BIND:-127.0.0.1}" "${GUI_PORT:-51823}"
}

# web_cmd <status|start|stop|restart>: dispatch for `wireguard web ...`.
web_cmd() {
    case "${1:-}" in
        status) web_status ;;
        start)
            _web_installed || { log_error "Web GUI is not installed."; return 1; }
            systemctl start wireguard-gui
            ;;
        stop)
            _web_installed || { log_error "Web GUI is not installed."; return 1; }
            systemctl stop wireguard-gui
            ;;
        restart)
            _web_installed || { log_error "Web GUI is not installed."; return 1; }
            systemctl restart wireguard-gui
            ;;
        *) log_error "Unknown web command: ${1:-} (expected status|start|stop|restart)"; return 1 ;;
    esac
}
