#!/usr/bin/env bash
# tests/run.sh - Phase 1 + Phase 2 test suite.
# Runs syntax checks, shellcheck when available, node --check on the
# agent, and dry-run behaviour tests with mocked wg / wg-quick /
# systemctl / ip / curl / journalctl in a temp PATH and a temp base
# directory. The agent API tests start the real agent against the
# mocks. No real WireGuard interface is used.
# Usage: tests/run.sh
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ORIGINAL_PATH="$PATH"
PASS=0
FAIL=0
FAILED_TESTS=()

pass() { PASS=$((PASS + 1)); printf '[PASS] %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); FAILED_TESTS+=("$1"); printf '[FAIL] %s\n' "$1"; }

# A checkout may lose the executable bit on the entry points (a GitHub
# snapshot push writes every file as 0644, and a plain clone can too):
# restore it so the suite also runs from a 0644 checkout (e.g. GitHub
# Actions). Harmless when the bits are already set. `a+x`, not `+x`:
# a bare `+x` is masked by the umask (007 here), so it would not
# restore the other-execute bit the non-root installer tests need
# on the mocks — the mocks are run as UID 1000, which is in no
# group here, so they must be world-executable.
chmod a+x "$ROOT/install.sh" "$ROOT/update.sh" "$ROOT/uninstall.sh" "$ROOT/bin/wireguard" \
    "$ROOT/tests/run.sh" \
    "$ROOT/tests/mocks/"* 2>/dev/null || true

assert_contains() { # assert_contains <haystack> <needle> <name>
    if printf '%s' "$1" | grep -Fq -- "$2"; then pass "$3"; else fail "$3 (missing: $2)"; fi
}
assert_not_contains() {
    if printf '%s' "$1" | grep -Fq -- "$2"; then fail "$3 (unexpected: $2)"; else pass "$3"; fi
}
assert_file() { # assert_file <path> <name>
    if [[ -f "$1" ]]; then pass "$2"; else fail "$2 (missing file: $1)"; fi
}
assert_no_file() {
    if [[ ! -e "$1" ]]; then pass "$2"; else fail "$2 (unexpected file: $1)"; fi
}
assert_exit() { # assert_exit <actual> <expected> <name>
    if [[ "$1" == "$2" ]]; then pass "$3"; else fail "$3 (exit $1, expected $2)"; fi
}

# setup_env: fresh temp base + config + server config.
setup_env() {
    TMP="$(mktemp -d)"
    BASE="$TMP/wg"
    MOCK_STATE="$TMP/mock-state"
    mkdir -p "$BASE" "$MOCK_STATE"
    export WG_BASE="$BASE"
    export WG_INSTALLER_CONF="$BASE/installer.conf"
    export WG_SKIP_ROOT_CHECK=1
    export WG_LOCK_FILE="$TMP/wg.lock"
    export WG_MOCK_STATE="$MOCK_STATE"
    export PATH="$ROOT/tests/mocks:$ORIGINAL_PATH"
    cat > "$BASE/installer.conf" <<EOF
WG_IF=wg0
BASE=$BASE
NETWORK_CIDR=10.66.66.0/24
SERVER_IP=10.66.66.1
LISTEN_PORT=51820
ENDPOINT=203.0.113.10:51820
CLIENT_DNS=1.1.1.1
IP_FORWARDING=yes
EOF
    chmod 600 "$BASE/installer.conf"
    local server_private
    server_private="$(wg genkey)"
    cat > "$BASE/wg0.conf" <<EOF
[Interface]
PrivateKey = $server_private
Address = 10.66.66.1/32
ListenPort = 51820
EOF
    chmod 600 "$BASE/wg0.conf"
    mkdir -p "$BASE/clients" "$BASE/exports" "$BASE/backups"
}

teardown_env() {
    rm -rf "${TMP:-}"
    unset TMP BASE MOCK_STATE WG_INSTALLER_CONF WG_BASE WG_SKIP_ROOT_CHECK WG_LOCK_FILE WG_MOCK_STATE
    export PATH="$ORIGINAL_PATH"
}

# ensure_superadmin: create the initial superadmin (if no users
# exist yet) and leave its GENERATED initial password in
# $SUPER_PASS. The password is random since 0.2.11 (Alex
# 2026-12-10) — there is no default password anymore, so tests
# must read it from the CLI output (the last line, "Initial
# password (shown once ...)"), exactly like an operator would.
# When users already exist, nothing is created and $SUPER_PASS
# is left untouched.
SUPER_PASS=""
ensure_superadmin() {
    local out
    out="$(node "$ROOT/agent/user-cli.js" ensure-superadmin 2>&1)"
    if [[ "$out" == *"Initial password (shown once"* ]]; then
        SUPER_PASS="$(printf '%s' "$out" | tail -n 1)"
    fi
}

wg_cli() {
    "$ROOT/bin/wireguard" "$@"
}

# --- syntax and lint -------------------------------------------------------

test_syntax() {
    local f rc=0
    while IFS= read -r -d '' f; do
        if ! bash -n "$f"; then
            fail "bash -n: $f"
            rc=1
        fi
    done < <(find "$ROOT/bin" "$ROOT/lib" "$ROOT/tests" "$ROOT/install.sh" "$ROOT/update.sh" "$ROOT/uninstall.sh" -type f -name '*.sh' -print0; find "$ROOT/bin" "$ROOT/install.sh" "$ROOT/update.sh" "$ROOT/uninstall.sh" "$ROOT/tests/run.sh" -type f -print0)
    # Also check the extensionless entry points explicitly.
    for f in "$ROOT/bin/wireguard" "$ROOT/install.sh" "$ROOT/update.sh" "$ROOT/uninstall.sh"; do
        bash -n "$f" || { fail "bash -n: $f"; rc=1; }
    done
    for f in "$ROOT/tests/mocks/"*; do
        bash -n "$f" || { fail "bash -n: $f"; rc=1; }
    done
    [[ "$rc" -eq 0 ]] && pass "bash -n on all scripts"
}

test_shellcheck() {
    if ! command -v shellcheck >/dev/null 2>&1; then
        printf '[SKIP] shellcheck not installed (not counted as pass/fail)\n'
        return 0
    fi
    local out rc=0
    out="$(shellcheck -S warning "$ROOT/bin/wireguard" "$ROOT/install.sh" "$ROOT/update.sh" "$ROOT/uninstall.sh" "$ROOT/lib/"*.sh "$ROOT/tests/run.sh" 2>&1 || true)"
    if [[ -n "$out" ]]; then
        printf '%s\n' "$out"
        fail "shellcheck warnings/errors"
    else
        pass "shellcheck clean"
    fi
}

# --- file mode --------------------------------------------------------------

test_file_add_list() {
    setup_env
    local out
    out="$(wg_cli add alice 2>&1)"
    assert_contains "$out" "Client successfully created." "file: add alice"
    assert_contains "$out" "Tunnel IP: 10.66.66.2" "file: first client gets .2"
    assert_file "$BASE/exports/alice.conf" "file: export profile exists"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Client: alice" "file: wg0.conf contains alice"
    assert_contains "$(cat "$BASE/wg0.conf")" "AllowedIPs = 10.66.66.2/32" "file: wg0.conf contains alice IP"
    out="$(wg_cli list 2>&1)"
    assert_contains "$out" "alice" "file: list shows alice"
    assert_contains "$out" "10.66.66.2" "file: list shows alice IP"
    teardown_env
}

test_file_auto_name_and_ip() {
    setup_env
    wg_cli add >/dev/null 2>&1
    wg_cli add >/dev/null 2>&1
    local out
    out="$(wg_cli list 2>&1)"
    assert_contains "$out" "client001" "file: auto name client001"
    assert_contains "$out" "client002" "file: auto name client002"
    assert_contains "$out" "10.66.66.3" "file: second client gets .3"
    teardown_env
}

test_file_duplicate_and_invalid() {
    setup_env
    wg_cli add alice >/dev/null 2>&1
    local out rc
    out="$(wg_cli add alice 2>&1)"; rc=$?
    assert_contains "$out" "already exists" "file: duplicate name rejected"
    out="$(wg_cli add 'bad name!' 2>&1)"; rc=$?
    assert_contains "$out" "Invalid client name" "file: invalid name rejected"
    assert_no_file "$BASE/clients/bad name!" "file: invalid client not created"
    teardown_env
}

test_file_revoke() {
    setup_env
    wg_cli add alice >/dev/null 2>&1
    local out
    out="$(printf 'no\n' | wg_cli revoke alice 2>&1)"
    assert_contains "$out" "Operation cancelled" "file: revoke without YES cancels"
    assert_contains "$(wg_cli list 2>&1)" "alice" "file: client survives cancelled revoke"
    out="$(printf 'YES\n' | wg_cli revoke alice 2>&1)"
    assert_contains "$out" "successfully revoked" "file: revoke with YES succeeds"
    assert_not_contains "$(wg_cli list 2>&1)" "alice" "file: revoked client gone from list"
    assert_not_contains "$(cat "$BASE/wg0.conf")" "# Client: alice" "file: revoked client gone from wg0.conf"
    assert_no_file "$BASE/exports/alice.conf" "file: revoked export removed"
    teardown_env
}

test_file_sync_and_doctor() {
    setup_env
    wg_cli add alice >/dev/null 2>&1
    # Simulate drift: truncate wg0.conf back to the interface section.
    awk '/^# Client: alice/{exit} {print}' "$BASE/wg0.conf" > "$BASE/wg0.conf.drift"
    mv "$BASE/wg0.conf.drift" "$BASE/wg0.conf"
    local out rc
    out="$(wg_cli doctor 2>&1)"; rc=$?
    assert_contains "$out" "missing from" "file: doctor detects drift"
    wg_cli sync >/dev/null 2>&1
    assert_contains "$(cat "$BASE/wg0.conf")" "# Client: alice" "file: sync restores peer"
    out="$(wg_cli doctor 2>&1)"; rc=$?
    assert_contains "$out" "No issues found" "file: doctor clean after sync"
    teardown_env
}

test_file_backup() {
    setup_env
    wg_cli add alice >/dev/null 2>&1
    local count=0 f
    for f in "$BASE/backups"/wg0.conf.*; do
        [[ -e "$f" ]] && count=$((count + 1))
    done
    if [[ "$count" -ge 1 ]]; then pass "file: backup taken before change"; else fail "file: backup taken before change"; fi
    teardown_env
}




# --- installer ---------------------------------------------------------------

test_installer_dry_run_file() {
    local tmp install_base out
    tmp="$(mktemp -d)"
    install_base="$tmp/install"
    export WG_INSTALL_DRY_RUN=1
    export WG_INSTALL_IF=wg0 WG_INSTALL_CIDR=10.66.66.0/24
    export WG_INSTALL_SERVER_IP=10.66.66.1 WG_INSTALL_PORT=51820
    export WG_INSTALL_ENDPOINT=203.0.113.10:51820 WG_INSTALL_DNS=1.1.1.1
    export WG_INSTALL_FORWARDING=yes WG_INSTALL_BASE="$install_base"
    export PATH="$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(bash "$ROOT/install.sh" 2>&1)"
    assert_contains "$out" "Installation complete." "installer: dry run completes (file)"
    assert_contains "$out" "[1/3] Asking configuration..." "installer: step [1/3] shown"
    assert_contains "$out" "[2/3] Installing WireGuard tools and writing the server configuration..." "installer: step [2/3] shown"
    assert_contains "$out" "[3/3] Installing CLI, agent and web GUI..." "installer: step [3/3] shown"
    assert_contains "$out" "[3/3] done (" "installer: step [3/3] reports done"
    assert_file "$install_base/installer.conf" "installer: installer.conf written"
    assert_file "$install_base/wg0.conf" "installer: wg0.conf written"
    assert_file "$install_base/.dry-run/wireguard" "installer: CLI installed in dry run"
    assert_contains "$(cat "$install_base/installer.conf")" "BASE=$install_base" "installer: base path recorded"
    rm -rf "$tmp"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE
}

# Regression test for the CI failure 2026-12-09: install.sh died at its
# inline root check for any non-root user (GitHub Actions runs as
# non-root), even with WG_SKIP_ROOT_CHECK=1, so all 58 installer tests
# failed there while the suite was green locally as root. The root
# check must honour the variable, like lib/common.sh already does.
# Only runs as root with setpriv available; otherwise skipped.
test_installer_nonroot_skip() {
    if [[ "$EUID" -ne 0 ]] || ! command -v setpriv >/dev/null 2>&1; then
        printf '[SKIP] installer non-root test needs root + setpriv\n'
        return 0
    fi
    local tmp copy install_base out rc
    tmp="$(mktemp -d)"
    copy="$tmp/repo"
    install_base="$tmp/install"
    # mktemp creates 0700 dirs: UID 1000 could neither traverse into
    # $tmp nor create the install base below it. Open it up for the
    # test user (the whole tree is removed at the end of the test).
    chmod 777 "$tmp"
    mkdir -p "$copy"
    cp -a "$ROOT/install.sh" "$ROOT/update.sh" "$ROOT/uninstall.sh" "$ROOT/bin" "$ROOT/lib" \
        "$ROOT/tests" "$ROOT/agent" "$ROOT/web" \
        "$ROOT/VERSION" "$ROOT/README.md" "$ROOT/CHANGELOG.md" "$copy/"
    chmod -R a+rX "$copy"
    # Mock state for the non-root user: the mock defaults to
    # /tmp/wg-mock-state, which a root suite run leaves root-owned
    # 700 — UID 1000 could not write its state there.
    mkdir -p "$tmp/mock-state"
    chmod 777 "$tmp/mock-state"
    # With the skip variable the dry-run install completes as UID 1000.
    # The mocks come from the COPY ($copy/tests/mocks), not $ROOT:
    # /home/hatch is 2770 root:nogroup here, so UID 1000 cannot
    # traverse into the original tree at all.
    out="$(setpriv --reuid=1000 --regid=1000 --clear-groups env \
        PATH="$copy/tests/mocks:/usr/bin:/bin" \
        WG_MOCK_STATE="$tmp/mock-state" \
        WG_INSTALL_DRY_RUN=1 WG_INSTALL_IF=wg0 WG_INSTALL_CIDR=10.66.66.0/24 \
        WG_INSTALL_SERVER_IP=10.66.66.1 WG_INSTALL_PORT=51820 \
        WG_INSTALL_ENDPOINT=203.0.113.10:51820 WG_INSTALL_DNS=1.1.1.1 \
        WG_INSTALL_FORWARDING=yes WG_INSTALL_BASE="$install_base" \
        WG_SKIP_ROOT_CHECK=1 \
        bash "$copy/install.sh" < /dev/null 2>&1)"
    assert_contains "$out" "Installation complete." "installer: non-root dry run completes with skip"
    assert_file "$install_base/installer.conf" "installer: non-root dry run writes installer.conf"
    # Without the variable the same user is still refused at the root check.
    out="$(setpriv --reuid=1000 --regid=1000 --clear-groups env \
        PATH="$copy/tests/mocks:/usr/bin:/bin" \
        bash "$copy/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_contains "$out" "ERROR: Run as root." "installer: non-root without skip is refused"
    # A dry run changes nothing on the system, so it needs no root
    # either — this is the case the CI installer tests exercise
    # (they all run with WG_INSTALL_DRY_RUN=1 and no skip variable).
    out="$(setpriv --reuid=1000 --regid=1000 --clear-groups env \
        PATH="$copy/tests/mocks:/usr/bin:/bin" \
        WG_MOCK_STATE="$tmp/mock-state" \
        WG_INSTALL_DRY_RUN=1 WG_INSTALL_IF=wg0 WG_INSTALL_CIDR=10.66.66.0/24 \
        WG_INSTALL_SERVER_IP=10.66.66.1 WG_INSTALL_PORT=51820 \
        WG_INSTALL_ENDPOINT=203.0.113.10:51820 WG_INSTALL_DNS=1.1.1.1 \
        WG_INSTALL_FORWARDING=yes WG_INSTALL_BASE="$install_base" \
        bash "$copy/install.sh" < /dev/null 2>&1)"
    assert_contains "$out" "Installation complete." "installer: non-root dry run completes without skip"
    rm -rf "$tmp"
}

# Regression test for the live node1 bug (2026-12-09): resolve_lib_dir()
# in bin/wireguard checked [[ -d "$here/lib" ]] — true on every installed
# system, because /usr/local/lib always exists — and resolved the lib
# dir to /usr/local/lib instead of /usr/local/lib/wireguard-installer/lib,
# so `wg` died with "line 34: /usr/local/lib/common.sh: No such file".
# It must check for the file ($here/lib/common.sh) instead.
test_cli_installed_lib_dir() {
    local tmp prefix out
    tmp="$(mktemp -d)"
    prefix="$tmp/prefix"
    mkdir -p "$prefix/bin" "$prefix/lib/wireguard-installer/lib"
    cp "$ROOT/bin/wireguard" "$prefix/bin/wireguard"
    cp "$ROOT/lib/"*.sh "$prefix/lib/wireguard-installer/lib/"
    cp "$ROOT/VERSION" "$prefix/lib/wireguard-installer/VERSION"
    chmod +x "$prefix/bin/wireguard"
    # $prefix/lib exists (it holds wireguard-installer/) but has no
    # common.sh directly in it — exactly like /usr/local/lib on a
    # real host. The old -d check resolved to $prefix/lib and died;
    # the fixed -f check falls through to WG_LIB_DIR.
    out="$(WG_LIB_DIR="$prefix/lib/wireguard-installer/lib" WG_BASE="$tmp/base" \
        bash "$prefix/bin/wireguard" --help 2>&1)"
    assert_contains "$out" "Usage:" "cli: installed layout resolves lib dir past a bare lib/ dir"
    rm -rf "$tmp"
}


# --- migration (`wireguard migrate`) ----------------------------------------
# Fixture: the REAL v1 layout as verified live on node1 2026-12-09.
# wg0.conf has NO "# Client:" markers — peers carry plain comments
# ("# Samsung Galaxy S22" -> .2, "# Laptop" -> .3). Client dirs are
# android-s22 (profile file named client.conf, with an extra
# AllowedIPs 10.255.250.1/32 that migration PRESERVES verbatim —
# migration migrates everything as-is; Alex deletes that dead IP
# himself as a separate manual step) and laptop (laptop.conf). No
# installer.conf, no tunnel-ip, exports/ empty.
# backups/ holds an old wg0.conf copy with a removed
# "# Client: eduardo" peer (.4) that must NEVER be imported.
# server_private.key / server_public.key exist as separate files.
setup_v1_env() {
    TMP="$(mktemp -d)"
    BASE="$TMP/wg"
    MOCK_STATE="$TMP/mock-state"
    mkdir -p "$BASE/clients/android-s22" "$BASE/clients/laptop" "$BASE/exports" "$BASE/backups" "$MOCK_STATE"
    export WG_BASE="$BASE"
    export WG_INSTALLER_CONF="$BASE/installer.conf"
    export WG_SKIP_ROOT_CHECK=1
    export WG_LOCK_FILE="$TMP/wg.lock"
    export WG_MOCK_STATE="$MOCK_STATE"
    export PATH="$ROOT/tests/mocks:$ORIGINAL_PATH"
    V1_SERVER_PRIV="$(wg genkey)"
    V1_SERVER_PUB="$(printf '%s' "$V1_SERVER_PRIV" | wg pubkey)"
    V1_A_PRIV="$(wg genkey)"; V1_A_PUB="$(printf '%s' "$V1_A_PRIV" | wg pubkey)"
    V1_L_PRIV="$(wg genkey)"; V1_L_PUB="$(printf '%s' "$V1_L_PRIV" | wg pubkey)"
    cat > "$BASE/wg0.conf" <<EOF
[Interface]
PrivateKey = $V1_SERVER_PRIV
Address = 10.66.66.1/24
ListenPort = 51820

# Samsung Galaxy S22
[Peer]
PublicKey = $V1_A_PUB
AllowedIPs = 10.66.66.2/32

# Laptop
[Peer]
PublicKey = $V1_L_PUB
AllowedIPs = 10.66.66.3/32
EOF
    chmod 600 "$BASE/wg0.conf"
    printf '%s\n' "$V1_SERVER_PRIV" > "$BASE/server_private.key"
    printf '%s\n' "$V1_SERVER_PUB" > "$BASE/server_public.key"
    printf 'v1 script reference\n' > "$BASE/wg-client.sh"
    printf '%s\n' "$V1_A_PRIV" > "$BASE/clients/android-s22/private.key"
    printf '%s\n' "$V1_A_PUB" > "$BASE/clients/android-s22/public.key"
    cat > "$BASE/clients/android-s22/client.conf" <<EOF
[Interface]
PrivateKey = $V1_A_PRIV
Address = 10.66.66.2/32

[Peer]
PublicKey = $V1_SERVER_PUB
Endpoint = 203.0.113.10:51820
AllowedIPs = 10.66.66.1/32, 10.255.250.1/32
PersistentKeepalive = 25
EOF
    printf '%s\n' "$V1_L_PRIV" > "$BASE/clients/laptop/private.key"
    printf '%s\n' "$V1_L_PUB" > "$BASE/clients/laptop/public.key"
    cat > "$BASE/clients/laptop/laptop.conf" <<EOF
[Interface]
PrivateKey = $V1_L_PRIV
Address = 10.66.66.3/32

[Peer]
PublicKey = $V1_SERVER_PUB
Endpoint = 203.0.113.10:51820
AllowedIPs = 10.66.66.1/32
PersistentKeepalive = 25
EOF
    chmod 600 "$BASE/clients/android-s22/"* "$BASE/clients/laptop/"*
    chmod 700 "$BASE/clients/android-s22" "$BASE/clients/laptop"
    cat > "$BASE/backups/wg0.conf.20261208-200314" <<EOF
[Interface]
PrivateKey = $V1_SERVER_PRIV
Address = 10.66.66.1/24
ListenPort = 51820

# Client: eduardo
[Peer]
PublicKey = AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
AllowedIPs = 10.66.66.4/32
EOF
}

migrate_cmd() {
    "$ROOT/bin/wireguard" migrate --base "$BASE" --yes "$@"
}

# test_web_install_backend_deps: regression test for the live
# node1 bug (2026-12-09): the installer copied the Express
# backend but never installed its npm dependencies (the tarball
# ships no node_modules), so `node server.js` died with
# MODULE_NOT_FOUND and wireguard-gui crash-looped. web_install
# must run `npm ci` for the backend. Proved twice from a source
# tree WITHOUT node_modules (the tarball case): once with a mock
# npm (the installer really invokes it, in the installed server
# dir), once with real npm (the installed backend then starts and
# answers /api/health).
#
# The second part also covers the two permission bugs found live
# the same evening (journal 21:54 CET): installed files were 600
# (repo files are 660, umask 077, plain `cp -r`) so the
# unprivileged wireguard-gui user could not read its own
# package.json (ERR_INVALID_PACKAGE_CONFIG), and BASE was 700 so
# it could not read installer.conf at all. The installed web
# tree must be world-readable (dirs 755, files 644), BASE must
# be 710 traverse-only for the GUI group, installer.conf and the
# three secrets 640 group. The installer step therefore runs as
# ROOT under umask 077 (like install.sh) and the server is
# started as an unprivileged user (UID 1000, group `nogroup`
# standing in for wireguard-gui — the group exists on every
# Debian host, so the test creates nothing) against a BASE set
# up exactly like the installer leaves it (mode 700,
# installer.conf 600 root-owned) — that single run catches all
# four bugs: package.json, frontend dist, BASE/installer.conf,
# and agent/lib/identity.js.
# test_cli_renamed_no_shadow: the CLI is now `wireguard`, not `wg`
# (0.2.1 rename). The old name shadowed the system binary in PATH,
# so a bare `wg show` re-invoked the CLI script itself and the
# child deadlocked on the flock held by its parent (live on node1,
# 2026-12-09). With the CLI installed as `wireguard` and a (mock)
# system `wg` anywhere in PATH, `wireguard status` and
# `wireguard sync` must complete promptly instead of hanging —
# no self-recursion, no flock self-deadlock.
test_cli_renamed_no_shadow() {
    setup_env
    local cli_dir out rc
    cli_dir="$TMP/cli"
    mkdir -p "$cli_dir"
    cp "$ROOT/bin/wireguard" "$cli_dir/wireguard"
    chmod 755 "$cli_dir/wireguard"
    export WG_LIB_DIR="$ROOT/lib"
    # CLI first in PATH, mock system wg after it.
    out="$(PATH="$cli_dir:$ROOT/tests/mocks:/usr/bin:/bin" timeout 15 wireguard status 2>&1)"; rc=$?
    assert_exit "$rc" 0 "renamed cli: wireguard status exits promptly (no self-recursion)"
    assert_contains "$out" "interface: wg0" "renamed cli: wireguard status shows the interface (mock system wg)"
    assert_not_contains "$out" "Cannot acquire lock" "renamed cli: no lock contention from a re-invoked CLI"
    # Mock system wg FIRST in PATH (the other shadowing direction).
    out="$(PATH="$ROOT/tests/mocks:$cli_dir:/usr/bin:/bin" timeout 15 wireguard status 2>&1)"; rc=$?
    assert_exit "$rc" 0 "renamed cli: wireguard status works with system wg first in PATH"
    assert_contains "$out" "interface: wg0" "renamed cli: status still shows the interface"
    # sync calls `wg show` for the server key and syncconf/set to
    # apply — it must complete, not hang on its own lock.
    out="$(PATH="$cli_dir:$ROOT/tests/mocks:/usr/bin:/bin" timeout 15 wireguard sync 2>&1)"; rc=$?
    assert_exit "$rc" 0 "renamed cli: wireguard sync completes promptly"
    unset WG_LIB_DIR
    export PATH="$ORIGINAL_PATH"
    teardown_env
}

test_web_install_backend_deps() {
    if [[ "$EUID" -ne 0 ]] || ! command -v setpriv >/dev/null 2>&1; then
        printf '[SKIP] web backend deps test needs root + setpriv\n'
        return 0
    fi
    if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
        printf '[SKIP] web backend deps test needs node + npm\n'
        return 0
    fi
    if ! getent group nogroup >/dev/null 2>&1; then
        printf '[SKIP] web backend deps test needs the nogroup group\n'
        return 0
    fi
    local tmp slice base prefix prefix2 systemd_dir mockbin home out gui_pid testgrp
    tmp="$(mktemp -d)"
    chmod 777 "$tmp"
    slice="$tmp/slice"; base="$tmp/base"; prefix="$tmp/prefix"; prefix2="$tmp/prefix2"
    systemd_dir="$tmp/systemd"; mockbin="$tmp/mockbin"; home="$tmp/home"
    testgrp="nogroup"
    mkdir -p "$slice" "$base" "$prefix" "$prefix2" "$systemd_dir" "$mockbin" "$home"
    chmod 777 "$slice" "$base" "$prefix" "$prefix2" "$systemd_dir" "$mockbin" "$home"
    # Repo slice WITHOUT node_modules (the tarball case): lib + web
    # (server code, frontend dist, unit) but no node_modules.
    cp -r "$ROOT/lib" "$slice/lib"
    mkdir -p "$slice/web" "$slice/web/frontend"
    cp -r "$ROOT/web/server" "$slice/web/server"
    rm -rf "$slice/web/server/node_modules"
    cp -r "$ROOT/web/frontend/dist" "$slice/web/frontend/dist"
    cp "$ROOT/web/wireguard-gui.service" "$slice/web/wireguard-gui.service"
    chmod -R a+rX "$slice"
    # Driver: source the slice libs like bin/wireguard does, then run the
    # installer step. web_install reads WG_WEB_INSTALL_DIR /
    # WG_WEB_SYSTEMD_DIR (test overrides) and WG_BASE.
    cat > "$tmp/driver.sh" <<'DRIVER_EOF'
#!/usr/bin/env bash
# umask 077 like install.sh/update.sh: the installer installs
# every file as 600 root-owned unless the code sets modes
# explicitly — exactly the production case this test reproduces.
umask 077
source "$SLICE/lib/common.sh"
source "$SLICE/lib/config.sh"
load_config
derive_paths
source "$SLICE/lib/web.sh"
web_install no
DRIVER_EOF
    chmod 755 "$tmp/driver.sh"
    # Mock npm (tests only): record the call + cwd, fake a
    # successful `npm ci` by creating node_modules/express.
    cat > "$mockbin/npm" <<'MOCK_EOF'
#!/usr/bin/env bash
printf 'npm %s (cwd=%s)\n' "$*" "$PWD" >> "$MOCK_NPM_LOG"
mkdir -p node_modules/express
printf '{"name":"express","version":"mock"}\n' > node_modules/express/package.json
exit 0
MOCK_EOF
    chmod 755 "$mockbin/npm"
    # 1) Mock npm: web_install must invoke `npm ci` in the
    #    installed server dir.
    setpriv --reuid=1000 --regid=1000 --clear-groups env \
        PATH="$mockbin:$ROOT/tests/mocks:/usr/bin:/bin" \
        HOME="$home" WG_BASE="$base" DRY_RUN=0 SLICE="$slice" \
        WG_WEB_INSTALL_DIR="$prefix/web" WG_WEB_SYSTEMD_DIR="$systemd_dir" \
        WG_MOCK_STATE="$tmp/mock-state" \
        MOCK_NPM_LOG="$tmp/mock-npm.log" \
        bash "$tmp/driver.sh" >>"$tmp/driver-mock.log" 2>&1
    assert_contains "$(cat "$tmp/mock-npm.log" 2>/dev/null || true)" "npm ci --omit=dev --no-audit --no-fund (cwd=$prefix/web/server)" "web install: backend npm ci invoked in the installed server dir"
    assert_file "$prefix/web/server/node_modules/express/package.json" "web install: mock npm ci created express in the installed server dir"
    assert_file "$prefix/web/server/server.js" "web install: backend copied"
    assert_file "$systemd_dir/wireguard-gui.service" "web install: unit installed to the override dir"
    # 2) Real npm: from the same node_modules-free slice, the
    #    installed backend must start and answer /api/health —
    #    as an UNPRIVILEGED user (the wireguard-gui user in
    #    production), against a BASE left exactly as the
    #    installer leaves it (mode 700, installer.conf 600).
    #    The installer step itself runs as ROOT under umask 077
    #    (like install.sh): the installed files are root-owned
    #    600 unless web_install sets modes explicitly — so the
    #    unprivileged server below can only read them through
    #    the deterministic 644/755 modes, never via ownership.
    PATH="/opt/hatch-image/bin:$ROOT/tests/mocks:/usr/bin:/bin" \
        HOME="$home" WG_BASE="$base" DRY_RUN=0 SLICE="$slice" \
        WG_WEB_INSTALL_DIR="$prefix2/web" WG_WEB_SYSTEMD_DIR="$systemd_dir" \
        WG_MOCK_STATE="$tmp/mock-state" \
        bash "$tmp/driver.sh" >>"$tmp/driver-real.log" 2>&1
    assert_file "$prefix2/web/server/node_modules/express/package.json" "web install: real npm ci installed express"
    # Deterministic modes: dirs 755, files 644 (a+rX in
    # web_install), asserted exactly for our own files (npm may
    # keep +x on some files inside node_modules, so those are
    # asserted world-readable instead of exactly 644).
    if [[ -z "$(find "$prefix2/web" -path '*/node_modules' -prune -o -type f ! -perm 644 -print 2>/dev/null)" ]]; then pass "web install: installed web tree files are 644"; else fail "web install: installed web tree files are 644"; fi
    if [[ -z "$(find "$prefix2/web" -path '*/node_modules' -prune -o -type d ! -perm 755 -print 2>/dev/null)" ]]; then pass "web install: installed web tree dirs are 755"; else fail "web install: installed web tree dirs are 755"; fi
    if [[ -z "$(find "$prefix2/web" -type f ! -perm -004 2>/dev/null)" ]]; then pass "web install: installed web tree files (incl. node_modules) are world-readable"; else fail "web install: installed web tree files (incl. node_modules) are world-readable"; fi
    if [[ -z "$(find "$prefix2/web" -type d ! -perm -005 2>/dev/null)" ]]; then pass "web install: installed web tree dirs are world-traversable"; else fail "web install: installed web tree dirs are world-traversable"; fi
    # The backend requires ../../agent/lib/* (relative paths), so
    # the installed layout needs the agent dir next to web/ — like
    # a real install, which always installs both (the agent has no
    # npm dependencies, stdlib only). Copied as root under
    # umask 077 (repo modes 660 -> 600), then the same a+rX the
    # installer applies to its agent tree — without it the
    # unprivileged backend cannot require agent/lib/*.
    (umask 077; cp -r "$ROOT/agent" "$prefix2/agent")
    chmod -R a+rX "$prefix2/agent"
    if [[ -z "$(find "$prefix2/agent" -type f ! -perm 644 2>/dev/null)" ]]; then pass "web install: installed agent tree files are 644"; else fail "web install: installed agent tree files are 644"; fi
    if [[ -z "$(find "$prefix2/agent" -type d ! -perm 755 2>/dev/null)" ]]; then pass "web install: installed agent tree dirs are 755"; else fail "web install: installed agent tree dirs are 755"; fi
    # BASE exactly as the installer leaves it: mode 700,
    # installer.conf 600 root-owned (umask 077).
    chmod 700 "$base"
    cat > "$base/installer.conf" <<EOF
WG_IF=wg0
BASE=$base
NETWORK_CIDR=10.66.66.0/24
SERVER_IP=10.66.66.1
LISTEN_PORT=51820
ENDPOINT=203.0.113.10:51820
CLIENT_DNS=1.1.1.1
IP_FORWARDING=yes
GUI_ENABLED=yes
AGENT_BIND=127.0.0.1
AGENT_PORT=51822
GUI_BIND=127.0.0.1
GUI_PORT=51897
EOF
    chmod 600 "$base/installer.conf"
    # Token + identity secret as root. WG_WEB_USER points the
    # agent-side grant (lib/agent.sh) at the test group, so the
    # token is created 640 group nogroup — a grant that ran
    # before token creation would be stale otherwise.
    WG_WEB_USER="$testgrp" WG_BASE="$base" wg_cli agent token-create >/dev/null 2>&1
    # Grant driver: run the REAL _web_grant_secret_access from
    # the slice libs as root (this is what web_install and
    # `wireguard gui on` run). It must grant BASE traverse-only (710),
    # installer.conf 640, and the three secrets 640, all group
    # nogroup — and create the session secret (the GUI user
    # cannot create files under a 700 BASE).
    cat > "$tmp/grant-driver.sh" <<'GRANT_EOF'
#!/usr/bin/env bash
source "$SLICE/lib/common.sh"
source "$SLICE/lib/config.sh"
load_config
derive_paths
source "$SLICE/lib/web.sh"
_web_grant_secret_access
GRANT_EOF
    chmod 755 "$tmp/grant-driver.sh"
    WG_BASE="$base" WG_WEB_USER="$testgrp" SLICE="$slice" bash "$tmp/grant-driver.sh" >>"$tmp/grant-driver.log" 2>&1
    assert_contains "$(stat -c '%a %G' "$base")" "710 $testgrp" "web install: BASE is 710 traverse-only for the GUI group"
    assert_contains "$(stat -c '%a %G' "$base/installer.conf")" "640 $testgrp" "web install: installer.conf is 640 for the GUI group"
    assert_contains "$(stat -c '%a %G' "$base/agent-token")" "640 $testgrp" "web install: agent token is 640 for the GUI group"
    assert_contains "$(stat -c '%a %G' "$base/agent-identity-secret")" "640 $testgrp" "web install: identity secret is 640 for the GUI group"
    assert_contains "$(stat -c '%a %G' "$base/express-session-secret")" "640 $testgrp" "web install: session secret is 640 for the GUI group"
    # Start the installed backend as an unprivileged user: UID
    # 1000, primary group nogroup (65534) — the stand-in for
    # wireguard-gui. It may read only via the world-readable
    # trees and the group grants above.
    gui_pid=""
    # Absolute node path: the restricted PATH below has no node
    # dir on the GitHub runner (same trap as
    # test_agent_resolves_real_wg — node lives in the hosted
    # tool cache there, not in /usr/bin:/bin).
    local node_bin
    node_bin="$(command -v node)"
    setpriv --reuid=1000 --regid=65534 --clear-groups env \
        PATH="/usr/bin:/bin" WG_BASE="$base" \
        "$node_bin" "$prefix2/web/server/server.js" >>"$tmp/gui2.log" 2>&1 &
    gui_pid=$!
    out=""
    local _
    # NOTE: plain `curl` here would hit tests/mocks/curl (ipify
    # only, fails everything else) — the suite PATH puts the mocks
    # first. Use the real curl explicitly.
    for _ in $(seq 1 50); do
        out="$(/usr/bin/curl -fsS "http://127.0.0.1:51897/api/health" 2>/dev/null || true)"
        if [[ "$out" == *'"status":"ok"'* ]]; then break; fi
        sleep 0.1
    done
    assert_contains "$out" '"status":"ok"' "web install: installed backend (no pre-existing node_modules, unprivileged user, BASE 700) answers /api/health"
    out="$(/usr/bin/curl -fsS "http://127.0.0.1:51897/" 2>/dev/null || true)"
    assert_contains "$out" 'id="root"' "web install: unprivileged backend serves the React frontend"
    if [[ -n "$gui_pid" ]]; then kill "$gui_pid" 2>/dev/null || true; wait "$gui_pid" 2>/dev/null || true; fi
    rm -rf "$tmp"
}

test_migrate_dry_run() {
    setup_v1_env
    local before out rc
    before="$(find "$BASE" -type f | sort)"
    out="$(migrate_cmd --dry-run 2>&1)"; rc=$?
    assert_exit "$rc" "0" "migrate: dry run exits 0"
    assert_contains "$out" "android-s22" "migrate: dry run lists android-s22"
    assert_contains "$out" "10.66.66.2" "migrate: dry run lists .2"
    assert_contains "$out" "10.66.66.0/24" "migrate: dry run reports detected CIDR"
    assert_contains "$out" "51820" "migrate: dry run reports detected port"
    assert_contains "$out" "wg-quick strip OK" "migrate: dry run validates config"
    assert_not_contains "$out" "10.255.250.1" "migrate: dry run claims no IP removal"
    assert_no_file "$BASE/installer.conf" "migrate: dry run writes no installer.conf"
    assert_no_file "$BASE/clients/android-s22/tunnel-ip" "migrate: dry run writes no tunnel-ip"
    if [[ "$(find "$BASE" -type f | sort)" == "$before" ]]; then pass "migrate: dry run writes nothing"; else fail "migrate: dry run writes nothing"; fi
    teardown_env
}

test_migrate_file() {
    setup_v1_env
    local out rc conf_before
    out="$(migrate_cmd 2>&1)"; rc=$?
    assert_exit "$rc" "0" "migrate: file migration exits 0"
    assert_file "$BASE/installer.conf" "migrate: installer.conf created"
    assert_contains "$(cat "$BASE/installer.conf")" "NETWORK_CIDR=10.66.66.0/24" "migrate: installer.conf has detected CIDR"
    assert_contains "$(cat "$BASE/installer.conf")" "SERVER_IP=10.66.66.1" "migrate: installer.conf has detected server IP"
    assert_contains "$(cat "$BASE/installer.conf")" "LISTEN_PORT=51820" "migrate: installer.conf has detected port"
    assert_contains "$(cat "$BASE/installer.conf")" "ENDPOINT=203.0.113.10:51820" "migrate: installer.conf has detected endpoint"
    assert_contains "$(cat "$BASE/wg0.conf")" "$V1_SERVER_PRIV" "migrate: server private key preserved in wg0.conf"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Samsung Galaxy S22" "migrate: wg0.conf comment peer preserved"
    assert_file "$BASE/clients/android-s22/tunnel-ip" "migrate: android tunnel-ip created"
    assert_contains "$(cat "$BASE/clients/android-s22/tunnel-ip")" "10.66.66.2" "migrate: android tunnel-ip is .2"
    assert_file "$BASE/clients/laptop/tunnel-ip" "migrate: laptop tunnel-ip created"
    assert_not_contains "$out" "Removed dead AllowedIPs" "migrate: no IP removal is reported"
    assert_contains "$(cat "$BASE/exports/android-s22.conf")" "10.255.250.1/32" "migrate: export preserves extra IP"
    assert_contains "$(cat "$BASE/exports/android-s22.conf")" "AllowedIPs = 10.66.66.1/32, 10.255.250.1/32" "migrate: export keeps server IP and extra IP"
    assert_contains "$(cat "$BASE/clients/android-s22/client.conf")" "10.255.250.1/32" "migrate: stored client profile preserves extra IP"
    assert_contains "$(cat "$BASE/clients/android-s22/client.conf")" "AllowedIPs = 10.66.66.1/32, 10.255.250.1/32" "migrate: stored client profile keeps both IPs"
    assert_file "$BASE/clients/android-s22/allowed-ips" "migrate: allowed-ips file created"
    assert_contains "$(cat "$BASE/clients/android-s22/allowed-ips")" "10.255.250.1/32" "migrate: allowed-ips file preserves extra IP"
    assert_contains "$(cat "$BASE/clients/android-s22/allowed-ips")" "10.66.66.1/32" "migrate: allowed-ips file keeps server IP"
    assert_file "$BASE/exports/laptop.conf" "migrate: laptop export generated (exports was empty)"
    assert_no_file "$BASE/clients/eduardo" "migrate: backup peer eduardo is NOT imported"
    assert_not_contains "$(wg_cli list 2>&1)" "eduardo" "migrate: eduardo not listed"
    assert_not_contains "$(wg_cli list 2>&1)" "10.66.66.4" "migrate: eduardo IP .4 not listed"
    assert_contains "$(cat "$BASE/wg-client.sh")" "v1 script reference" "migrate: wg-client.sh untouched"
    local backup_count=0 f
    for f in "$BASE/backups"/migration-*/wg0.conf; do [[ -e "$f" ]] && backup_count=$((backup_count + 1)); done
    if [[ "$backup_count" -ge 1 ]]; then pass "migrate: full backup taken"; else fail "migrate: full backup taken"; fi
    conf_before="$(cat "$BASE/installer.conf")"
    out="$(migrate_cmd 2>&1)"; rc=$?
    assert_exit "$rc" "0" "migrate: second run exits 0"
    assert_contains "$out" "Already migrated" "migrate: second run reports already migrated"
    if [[ "$(cat "$BASE/installer.conf")" == "$conf_before" ]]; then pass "migrate: second run is a no-op"; else fail "migrate: second run is a no-op"; fi
    teardown_env
}

test_migrate_other_extra_ip_preserved() {
    setup_v1_env
    # Migration migrates EVERYTHING as-is: every extra AllowedIPs
    # entry survives — 10.255.250.1/32 as well as 192.168.99.1/32.
    sed -i 's/AllowedIPs = 10.66.66.1\/32, 10.255.250.1\/32/AllowedIPs = 10.66.66.1\/32, 10.255.250.1\/32, 192.168.99.1\/32/' "$BASE/clients/android-s22/client.conf"
    local out rc
    out="$(migrate_cmd 2>&1)"; rc=$?
    assert_exit "$rc" "0" "migrate: other extra IP migration exits 0"
    assert_contains "$(cat "$BASE/exports/android-s22.conf")" "10.255.250.1/32" "migrate: extra IPs export preserves 10.255.250.1"
    assert_contains "$(cat "$BASE/exports/android-s22.conf")" "192.168.99.1/32" "migrate: other extra IP export keeps it"
    assert_contains "$(cat "$BASE/exports/android-s22.conf")" "10.66.66.1/32" "migrate: other extra IP export keeps server IP"
    assert_contains "$(cat "$BASE/clients/android-s22/allowed-ips")" "192.168.99.1/32" "migrate: other extra IP kept in allowed-ips"
    assert_contains "$(cat "$BASE/clients/android-s22/allowed-ips")" "10.255.250.1/32" "migrate: extra IPs allowed-ips preserves 10.255.250.1"
    assert_contains "$(cat "$BASE/clients/android-s22/client.conf")" "10.255.250.1/32" "migrate: extra IPs profile preserves 10.255.250.1"
    assert_contains "$(cat "$BASE/clients/android-s22/client.conf")" "192.168.99.1/32" "migrate: other extra IP profile keeps it"
    teardown_env
}



test_migrate_mismatch() {
    setup_v1_env
    printf 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n' > "$BASE/clients/laptop/public.key"
    local out rc
    out="$(migrate_cmd 2>&1)"; rc=$?
    assert_exit "$rc" "1" "migrate: public key mismatch exits non-zero"
    assert_contains "$out" "public key mismatch" "migrate: mismatch reported"
    assert_contains "$out" "laptop" "migrate: skipped client named"
    assert_file "$BASE/clients/android-s22/tunnel-ip" "migrate: other client still migrated"
    assert_no_file "$BASE/clients/laptop/tunnel-ip" "migrate: mismatched client gets no tunnel-ip"
    assert_file "$BASE/installer.conf" "migrate: installer.conf still written for the rest"
    teardown_env
}

test_migrate_broken_config() {
    setup_v1_env
    local before out rc
    sed -i '/^PrivateKey/d' "$BASE/wg0.conf"
    before="$(cat "$BASE/wg0.conf")"
    out="$(migrate_cmd 2>&1)"; rc=$?
    assert_exit "$rc" "1" "migrate: broken config exits non-zero"
    assert_no_file "$BASE/installer.conf" "migrate: broken config writes no installer.conf"
    # Nothing was changed: the (broken) config is exactly as it was,
    # so the running tunnel state is untouched.
    if [[ "$(cat "$BASE/wg0.conf")" == "$before" ]]; then pass "migrate: broken config leaves wg0.conf unchanged"; else fail "migrate: broken config leaves wg0.conf unchanged"; fi
    teardown_env
}

test_migrate_adopt() {
    setup_v1_env
    local pub out rc
    pub="$(printf '%s' "$(wg genkey)" | wg pubkey)"
    cat >> "$BASE/wg0.conf" <<EOF

# Printer
[Peer]
PublicKey = $pub
AllowedIPs = 10.66.66.9/32
EOF
    out="$(migrate_cmd --adopt 10.66.66.9=printer 2>&1)"; rc=$?
    assert_exit "$rc" "0" "migrate: adopt exits 0"
    assert_file "$BASE/clients/printer/tunnel-ip" "migrate: adopted client gets tunnel-ip"
    assert_contains "$(cat "$BASE/clients/printer/tunnel-ip")" "10.66.66.9" "migrate: adopted tunnel IP is .9"
    assert_contains "$(cat "$BASE/clients/printer/public.key")" "$pub" "migrate: adopted public key from wg0.conf"
    assert_no_file "$BASE/clients/printer/private.key" "migrate: adopted client gets NO invented private key"
    assert_contains "$(cat "$BASE/exports/printer.conf")" "device private key" "migrate: adopted export is a device-held template"
    teardown_env
    # Without --adopt the same peer stays unmanaged and verbatim.
    setup_v1_env
    pub="$(printf '%s' "$(wg genkey)" | wg pubkey)"
    cat >> "$BASE/wg0.conf" <<EOF

# Printer
[Peer]
PublicKey = $pub
AllowedIPs = 10.66.66.9/32
EOF
    out="$(migrate_cmd 2>&1)"; rc=$?
    assert_exit "$rc" "0" "migrate: non-adopted run exits 0"
    assert_no_file "$BASE/clients/printer" "migrate: non-adopted peer gets no client dir"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Printer" "migrate: non-adopted peer stays verbatim in wg0.conf"
    teardown_env
}

# test_migrate_adopts_dir_peers: the real node1 layout — plain
# comments ("# Samsung Galaxy S22", "# Laptop") above the peer
# blocks, matching client dirs android-s22 / laptop by public key.
# Migration adopts them AUTOMATICALLY as managed clients named
# after the client dir: wg0.conf gains exactly the "# Client:"
# marker lines and is otherwise byte-identical (peers, keys, IPs
# and the extra AllowedIPs 10.255.250.1/32 untouched), and `wg
# list` shows both as managed clients with no unmanaged peer left.
# A peer WITHOUT a matching client dir stays unmanaged verbatim.
test_migrate_adopts_dir_peers() {
    setup_v1_env
    local before out rc list_out
    before="$(cat "$BASE/wg0.conf")"
    out="$(migrate_cmd 2>&1)"; rc=$?
    assert_exit "$rc" "0" "migrate: auto-adopt exits 0"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Client: android-s22" "migrate: android-s22 marker added to wg0.conf"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Client: laptop" "migrate: laptop marker added to wg0.conf"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Samsung Galaxy S22" "migrate: original S22 comment preserved below the marker"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Laptop" "migrate: original Laptop comment preserved below the marker"
    # Exactly the two marker lines were added: strip them and the
    # config must be byte-identical to the pre-migration one.
    if diff <(printf '%s\n' "$before") <(grep -v '^# Client: ' "$BASE/wg0.conf") >/dev/null 2>&1; then
        pass "migrate: wg0.conf identical except the marker lines"
    else
        fail "migrate: wg0.conf identical except the marker lines"
    fi
    list_out="$(wg_cli list 2>&1)"
    assert_contains "$list_out" "android-s22" "migrate: adopted android-s22 listed as managed client"
    assert_contains "$list_out" "10.66.66.2" "migrate: adopted android-s22 listed with its IP"
    assert_contains "$list_out" "laptop" "migrate: adopted laptop listed as managed client"
    assert_contains "$list_out" "10.66.66.3" "migrate: adopted laptop listed with its IP"
    assert_not_contains "$list_out" "Unmanaged peer" "migrate: no unmanaged peer remains after adoption"
    assert_contains "$(cat "$BASE/clients/android-s22/client.conf")" "10.255.250.1/32" "migrate: adopted client profile keeps the extra IP"
    teardown_env
    # A peer with no matching client dir stays unmanaged verbatim.
    setup_v1_env
    local pub
    pub="$(printf '%s' "$(wg genkey)" | wg pubkey)"
    cat >> "$BASE/wg0.conf" <<EOF

# Printer
[Peer]
PublicKey = $pub
AllowedIPs = 10.66.66.9/32
EOF
    out="$(migrate_cmd 2>&1)"; rc=$?
    assert_exit "$rc" "0" "migrate: auto-adopt run with unmatched peer exits 0"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Printer" "migrate: unmatched peer comment stays verbatim"
    assert_not_contains "$(cat "$BASE/wg0.conf")" "# Client: printer" "migrate: unmatched peer gets no marker"
    assert_no_file "$BASE/clients/printer" "migrate: unmatched peer gets no client dir"
    list_out="$(wg_cli list 2>&1)"
    assert_contains "$list_out" "Unmanaged peer" "migrate: unmatched peer still listed as unmanaged"
    assert_contains "$list_out" "10.66.66.9" "migrate: unmatched peer listed with its IP"
    assert_contains "$list_out" "android-s22" "migrate: adopted peers still listed alongside the unmatched one"
    teardown_env
}

# test_migrate_force_readopts: on an already-migrated install
# (installer.conf exists) the peers are still unmanaged when the
# migration ran with the old code. Restoring wg0.conf from the
# migration backup simulates that state; `wireguard migrate
# --force` must then adopt the still-unmanaged peers — this is how
# node1 gets fixed after the push, without a re-install.
test_migrate_force_readopts() {
    setup_v1_env
    local out rc backup_conf list_out
    out="$(migrate_cmd 2>&1)"; rc=$?
    assert_exit "$rc" "0" "migrate: force-readopt first run exits 0"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Client: android-s22" "migrate: force-readopt first run adopts android-s22"
    # Simulate the old-code migration: wg0.conf without markers,
    # installer.conf already present.
    backup_conf="$(ls "$BASE/backups"/migration-*/wg0.conf | head -n 1)"
    assert_file "$backup_conf" "migrate: force-readopt migration backup exists"
    cp -a "$backup_conf" "$BASE/wg0.conf"
    assert_not_contains "$(cat "$BASE/wg0.conf")" "# Client: " "migrate: force-readopt wg0.conf restored without markers"
    assert_file "$BASE/installer.conf" "migrate: force-readopt installer.conf still present"
    out="$(migrate_cmd --force 2>&1)"; rc=$?
    assert_exit "$rc" "0" "migrate: --force re-run exits 0"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Client: android-s22" "migrate: --force re-adopts android-s22"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Client: laptop" "migrate: --force re-adopts laptop"
    list_out="$(wg_cli list 2>&1)"
    assert_contains "$list_out" "android-s22" "migrate: --force re-run lists android-s22 as managed"
    assert_contains "$list_out" "laptop" "migrate: --force re-run lists laptop as managed"
    assert_not_contains "$list_out" "Unmanaged peer" "migrate: --force re-run leaves no unmanaged peer"
    teardown_env
}

# test_migrate_adopts_after_install_adopt: install.sh adopts an
# existing config by writing installer.conf WITHOUT adopting the
# peers (that is `wireguard migrate`'s job). Plain `wireguard
# migrate` (no --force) must then still proceed: "already
# migrated" only means every peer already carries a marker.
# Only a fully-adopted install refuses a plain re-run.
test_migrate_adopts_after_install_adopt() {
    setup_v1_env
    local out rc
    # Simulate install.sh's adopt: installer.conf exists, wg0.conf
    # still has no "# Client:" markers.
    cat > "$BASE/installer.conf" <<EOF
WG_IF=wg0
BASE=$BASE
NETWORK_CIDR=10.66.66.0/24
SERVER_IP=10.66.66.1
LISTEN_PORT=51820
ENDPOINT=203.0.113.10:51820
CLIENT_DNS=1.1.1.1
IP_FORWARDING=no
GUI_ENABLED=no
AGENT_BIND=127.0.0.1
AGENT_PORT=51822
EOF
    assert_not_contains "$(cat "$BASE/wg0.conf")" "# Client: " "migrate adopt: fixture has no markers yet"
    out="$("$ROOT/bin/wireguard" migrate --base "$BASE" --yes 2>&1)"; rc=$?
    assert_exit "$rc" 0 "migrate adopt: plain migrate after install adopt exits 0"
    assert_not_contains "$out" "Already migrated" "migrate adopt: plain migrate does not refuse"
    assert_contains "$out" "Migration complete" "migrate adopt: plain migrate completes"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Client: android-s22" "migrate adopt: android-s22 adopted"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Client: laptop" "migrate adopt: laptop adopted"
    # And now a plain re-run IS refused: every peer has a marker.
    out="$("$ROOT/bin/wireguard" migrate --base "$BASE" --yes 2>&1)"; rc=$?
    assert_exit "$rc" 0 "migrate adopt: plain re-run after full adoption exits 0"
    assert_contains "$out" "Already migrated" "migrate adopt: plain re-run reports already migrated"
    teardown_env
}

# --- update.sh ---------------------------------------------------------------

# setup_update_env: a fake installed tree at $PREFIX (bin/wireguard,
# lib/agent/web, VERSION = current tree VERSION, systemd units) plus a base dir with
# installer.conf, wg0.conf and preserved data (users.db, tokens,
# secrets). update.sh is driven with env overrides only — it never
# touches the real /usr/local or /etc/wireguard in tests.
setup_update_env() {
    TMP="$(mktemp -d)"
    BASE="$TMP/wg"
    PREFIX="$TMP/usr-local"
    SYSTEMD_DIR="$TMP/systemd"
    MOCK_STATE="$TMP/mock-state"
    mkdir -p "$BASE/clients" "$BASE/exports" "$BASE/backups" "$MOCK_STATE"
    # NOTE: the leaf directories below are NOT pre-created: `cp -r
    # <src> <dst>` nests the copy (dst/src) when <dst> already
    # exists, so the destination must not exist yet.
    mkdir -p "$PREFIX/bin" "$PREFIX/lib/wireguard-installer" \
        "$PREFIX/lib/wireguard-installer/web" \
        "$PREFIX/lib/wireguard-installer/web/frontend"
    mkdir -p "$SYSTEMD_DIR"
    export WG_BASE="$BASE"
    export WG_INSTALLER_CONF="$BASE/installer.conf"
    export WG_SKIP_ROOT_CHECK=1
    export WG_LOCK_FILE="$TMP/wg.lock"
    export WG_MOCK_STATE="$MOCK_STATE"
    export WG_UPDATE_FORCE_SYSTEMCTL=1
    export WG_UPDATE_SKIP_BACKEND_NPM_CI=1
    export WG_UPDATE_BASE="$BASE"
    export WG_UPDATE_PREFIX="$PREFIX"
    export WG_UPDATE_SYSTEMD_DIR="$SYSTEMD_DIR"
    export WG_UPDATE_SYSTEMCTL_BIN=systemctl
    # update.sh uses curl for real (tarball download, agent health
    # check); the tests/mocks curl only fakes ipify detection and
    # fails everything else, so real curl must win in these tests.
    mkdir -p "$TMP/realbin"
    ln -s /usr/bin/curl "$TMP/realbin/curl"
    export PATH="$TMP/realbin:$ROOT/tests/mocks:$ORIGINAL_PATH"
    cat > "$BASE/installer.conf" <<EOF
WG_IF=wg0
BASE=$BASE
NETWORK_CIDR=10.66.66.0/24
SERVER_IP=10.66.66.1
LISTEN_PORT=51820
ENDPOINT=203.0.113.10:51820
CLIENT_DNS=1.1.1.1
IP_FORWARDING=yes
GUI_ENABLED=no
AGENT_PORT=51822
EOF
    chmod 600 "$BASE/installer.conf"
    local server_private
    server_private="$(wg genkey)"
    cat > "$BASE/wg0.conf" <<EOF
[Interface]
PrivateKey = $server_private
Address = 10.66.66.1/24
ListenPort = 51820
EOF
    chmod 600 "$BASE/wg0.conf"
    cp "$ROOT/bin/wireguard" "$PREFIX/bin/wireguard"; chmod 755 "$PREFIX/bin/wireguard"
    cp -r "$ROOT/lib" "$PREFIX/lib/wireguard-installer/lib"
    cp -r "$ROOT/agent" "$PREFIX/lib/wireguard-installer/agent"
    cp -r "$ROOT/web/server" "$PREFIX/lib/wireguard-installer/web/server"
    cp -r "$ROOT/web/frontend/dist" "$PREFIX/lib/wireguard-installer/web/frontend/dist"
    cp "$ROOT/VERSION" "$PREFIX/lib/wireguard-installer/VERSION"
    cp "$ROOT/update.sh" "$PREFIX/lib/wireguard-installer/update.sh"
    chmod 755 "$PREFIX/lib/wireguard-installer/update.sh"
    cp "$ROOT/agent/wireguard-agent.service" "$SYSTEMD_DIR/wireguard-agent.service"
    cp "$ROOT/web/wireguard-gui.service" "$SYSTEMD_DIR/wireguard-gui.service"
    printf 'users-db-content\n' > "$BASE/users.db"
    printf 'token-hash-content\n' > "$BASE/agent-token.hash"
    printf 'plain-token-content\n' > "$BASE/agent-token"
    printf 'identity-secret-content\n' > "$BASE/agent-identity-secret"
    printf 'session-secret-content\n' > "$BASE/express-session-secret"
    printf 'smtp-password-content\n' > "$BASE/smtp-password"
    chmod 600 "$BASE/users.db" "$BASE/agent-token.hash" "$BASE/agent-token" \
        "$BASE/agent-identity-secret" "$BASE/express-session-secret" "$BASE/smtp-password"
}

teardown_update_env() {
    rm -rf "${TMP:-}"
    unset TMP BASE PREFIX SYSTEMD_DIR MOCK_STATE WG_INSTALLER_CONF WG_BASE WG_SKIP_ROOT_CHECK WG_LOCK_FILE WG_MOCK_STATE
    unset WG_UPDATE_FORCE_SYSTEMCTL WG_UPDATE_BASE WG_UPDATE_PREFIX WG_UPDATE_SYSTEMD_DIR WG_UPDATE_SYSTEMCTL_BIN WG_UPDATE_SOURCE_DIR WG_UPDATE_SKIP_FRONTEND_BUILD WG_UPDATE_SKIP_BACKEND_NPM_CI WG_UPDATE_AGENT_HEALTH_URL WG_UPDATE_VERIFY_RETRIES WG_INSTALL_PREFIX
    export PATH="$ORIGINAL_PATH"
}

# make_update_source <version>: a copy of the repo as the update
# source (no .git, no node_modules — like the GitHub tarball), with
# its VERSION set to <version> and a marker in the frontend dist
# so replacement of the dist can be proven.
make_update_source() {
    local version="$1" src
    src="$TMP/source-$version"
    mkdir -p "$src"
    tar --exclude=.git --exclude=node_modules -cf - -C "$ROOT" . | tar -xf - -C "$src" \
        || { fail "update: could not build test source tree"; return 1; }
    printf '%s\n' "$version" > "$src/VERSION"
    printf 'new-dist-marker-%s\n' "$version" > "$src/web/frontend/dist/index.html"
    printf '%s\n' "$src"
}

update_cmd() {
    bash "$ROOT/update.sh" --yes "$@"
}

test_update_refuses_without_install() {
    setup_update_env
    rm -f "$BASE/installer.conf" "$PREFIX/bin/wireguard" "$PREFIX/bin/wg"
    local out rc
    out="$(update_cmd 2>&1)"; rc=$?
    assert_exit "$rc" 1 "update: refuses without an installation (exit 1)"
    assert_contains "$out" "No wireguard-installer installation found" "update: refusal names the missing installation"
    assert_contains "$out" "install.sh" "update: refusal points at install.sh"
    teardown_update_env
}

test_update_noop_when_current() {
    setup_update_env
    export WG_UPDATE_SOURCE_DIR="$ROOT"
    local out rc
    out="$(update_cmd 2>&1)"; rc=$?
    assert_exit "$rc" 0 "update: no-op when versions are equal (exit 0)"
    assert_contains "$out" "already up to date" "update: no-op reports already up to date"
    if [[ -z "$(ls -A "$BASE/backups" 2>/dev/null)" ]]; then pass "update: no-op leaves backups empty"; else fail "update: no-op leaves backups empty"; fi
    assert_contains "$(cat "$PREFIX/lib/wireguard-installer/VERSION")" "$(cat "$ROOT/VERSION")" "update: no-op keeps the installed version"
    teardown_update_env
}

test_update_downgrade_refused_and_allowed() {
    setup_update_env
    printf '0.2.0\n' > "$PREFIX/lib/wireguard-installer/VERSION"
    local src out rc
    src="$(make_update_source 0.1.0)"
    export WG_UPDATE_SOURCE_DIR="$src"
    out="$(update_cmd 2>&1)"; rc=$?
    assert_exit "$rc" 1 "update: downgrade refused without --allow-downgrade (exit 1)"
    assert_contains "$out" "Refusing downgrade from 0.2.0 to 0.1.0" "update: downgrade refusal names both versions"
    assert_contains "$(cat "$PREFIX/lib/wireguard-installer/VERSION")" "0.2.0" "update: refused downgrade keeps the installed version"
    out="$(update_cmd --allow-downgrade 2>&1)"; rc=$?
    assert_exit "$rc" 0 "update: downgrade allowed with --allow-downgrade (exit 0)"
    assert_contains "$out" "Downgrading from 0.2.0 to 0.1.0" "update: allowed downgrade is reported"
    assert_contains "$(cat "$PREFIX/lib/wireguard-installer/VERSION")" "0.1.0" "update: allowed downgrade installs the older version"
    teardown_update_env
}

test_update_upgrades_and_preserves() {
    setup_update_env
    # Installed version is the OLD release; the source below is the
    # current tree version, so this is a real upgrade.
    printf '0.1.0\n' > "$PREFIX/lib/wireguard-installer/VERSION"
    local src out rc conf_before users_before wgconf_before
    src="$(make_update_source 0.2.0)"
    export WG_UPDATE_SOURCE_DIR="$src"
    export WG_UPDATE_SKIP_FRONTEND_BUILD=1
    conf_before="$(sha256sum "$BASE/installer.conf" | cut -d' ' -f1)"
    users_before="$(sha256sum "$BASE/users.db" | cut -d' ' -f1)"
    wgconf_before="$(sha256sum "$BASE/wg0.conf" | cut -d' ' -f1)"
    out="$(update_cmd 2>&1)"; rc=$?
    assert_exit "$rc" 0 "update: upgrade exits 0"
    assert_contains "$out" "Updating wireguard-installer from 0.1.0 to 0.2.0" "update: upgrade shows old -> new version"
    assert_contains "$out" "Preserved:" "update: upgrade lists what is preserved"
    assert_contains "$out" "NEVER restarted" "update: upgrade promises no wg-quick restart"
    assert_contains "$out" "Verification: wireguard status OK" "update: upgrade verifies with wireguard status"
    assert_contains "$(cat "$PREFIX/lib/wireguard-installer/VERSION")" "0.2.0" "update: upgrade installs the new version"
    assert_contains "$(cat "$PREFIX/lib/wireguard-installer/web/frontend/dist/index.html")" "new-dist-marker-0.2.0" "update: frontend dist replaced from the source"
    assert_file "$PREFIX/lib/wireguard-installer/update.sh" "update: update.sh itself installed"
    [[ "$(sha256sum "$BASE/installer.conf" | cut -d' ' -f1)" == "$conf_before" ]] && pass "update: installer.conf preserved byte-identical" || fail "update: installer.conf preserved byte-identical"
    [[ "$(sha256sum "$BASE/users.db" | cut -d' ' -f1)" == "$users_before" ]] && pass "update: users.db preserved byte-identical" || fail "update: users.db preserved byte-identical"
    [[ "$(sha256sum "$BASE/wg0.conf" | cut -d' ' -f1)" == "$wgconf_before" ]] && pass "update: wg0.conf preserved byte-identical" || fail "update: wg0.conf preserved byte-identical"
    assert_contains "$(cat "$BASE/agent-token")" "plain-token-content" "update: agent token preserved"
    assert_contains "$(cat "$BASE/agent-identity-secret")" "identity-secret-content" "update: identity secret preserved"
    assert_contains "$(cat "$BASE/smtp-password")" "smtp-password-content" "update: smtp password preserved"
    local backup_dir
    backup_dir="$(ls -d "$BASE"/backups/update-* 2>/dev/null | head -n 1)"
    assert_file "$backup_dir/installer.conf" "update: backup contains installer.conf"
    assert_file "$backup_dir/wg0.conf" "update: backup contains wg0.conf"
    assert_file "$backup_dir/previous-tree/VERSION" "update: backup contains the previous tree"
    assert_contains "$(cat "$backup_dir/previous-tree/VERSION")" "0.1.0" "update: backup has the previous version"
    if [[ -d "$backup_dir/clients" ]]; then pass "update: backup contains clients/"; else fail "update: backup contains clients/"; fi
    assert_not_contains "$(cat "$MOCK_STATE/calls.log" 2>/dev/null || true)" "restart wireguard-agent" "update: GUI off restarts no agent service"
    assert_not_contains "$(cat "$MOCK_STATE/calls.log" 2>/dev/null || true)" "restart wireguard-gui" "update: GUI off restarts no GUI service"
    assert_not_contains "$(cat "$MOCK_STATE/calls.log" 2>/dev/null || true)" "wg-quick" "update: wg-quick never touched"
    teardown_update_env
}

# test_update_renames_legacy_binary: a 0.2.0 install has the CLI
# at $PREFIX/bin/wg. Updating to 0.2.1 must install the new
# /usr/local/bin/wireguard AND delete the legacy binary (no shim
# left at the old path), and the update plan must say so.
test_update_renames_legacy_binary() {
    setup_update_env
    # Simulate a 0.2.0 install: only the legacy binary exists.
    mv "$PREFIX/bin/wireguard" "$PREFIX/bin/wg"
    printf '0.2.0\n' > "$PREFIX/lib/wireguard-installer/VERSION"
    local src out rc
    src="$(make_update_source "$(cat "$ROOT/VERSION")")"
    export WG_UPDATE_SOURCE_DIR="$src"
    export WG_UPDATE_SKIP_FRONTEND_BUILD=1
    out="$(update_cmd 2>&1)"; rc=$?
    assert_exit "$rc" 0 "update rename: upgrade from legacy install exits 0"
    assert_contains "$out" "Rename:" "update rename: plan mentions the rename"
    assert_contains "$out" "Removed legacy CLI" "update rename: legacy binary removal reported"
    assert_file "$PREFIX/bin/wireguard" "update rename: new wireguard binary installed"
    assert_no_file "$PREFIX/bin/wg" "update rename: legacy wg binary deleted (no shim)"
    assert_contains "$(cat "$PREFIX/lib/wireguard-installer/VERSION")" "$(cat "$ROOT/VERSION")" "update rename: version updated"
    assert_contains "$out" "Verification: wireguard status OK" "update rename: verification runs with the new binary"
    teardown_update_env
}

test_update_frontend_dist_kept_without_source_dist() {
    setup_update_env
    printf '0.1.0\n' > "$PREFIX/lib/wireguard-installer/VERSION"
    local src out rc dist_before
    src="$(make_update_source 0.2.0)"
    rm -rf "$src/web/frontend/dist"
    export WG_UPDATE_SOURCE_DIR="$src"
    export WG_UPDATE_SKIP_FRONTEND_BUILD=1
    dist_before="$(sha256sum "$PREFIX/lib/wireguard-installer/web/frontend/dist/index.html" | cut -d' ' -f1)"
    out="$(update_cmd 2>&1)"; rc=$?
    assert_exit "$rc" 0 "update: no-source-dist upgrade exits 0"
    [[ "$(sha256sum "$PREFIX/lib/wireguard-installer/web/frontend/dist/index.html" | cut -d' ' -f1)" == "$dist_before" ]] && pass "update: installed dist kept when the source has none" || fail "update: installed dist kept when the source has none"
    assert_contains "$out" "keeping the installed dist" "update: kept dist is reported"
    teardown_update_env
}

# start_health_stub <port>: a tiny HTTP server answering
# {"status":"ok"} on /health, for the agent health verification.
# Prints the server PID; the caller must kill it. Stdio goes to
# /dev/null so a $(...) capture of the PID cannot block on the
# server holding the pipe open.
start_health_stub() {
    local port="$1"
    node -e "require('http').createServer((q,r)=>{r.setHeader('Content-Type','application/json');r.end(JSON.stringify({status:'ok',version:'0.2.0'}))}).listen($port,'127.0.0.1')" >/dev/null 2>&1 &
    printf '%s' "$!"
}

# start_slow_health_stub <port> <delay_ms>: like start_health_stub,
# but the server only starts listening after <delay_ms> — the agent
# is still starting when the update verification begins.
start_slow_health_stub() {
    local port="$1" delay="$2"
    node -e "setTimeout(()=>{require('http').createServer((q,r)=>{r.setHeader('Content-Type','application/json');r.end(JSON.stringify({status:'ok',version:'0.2.0'}))}).listen($port,'127.0.0.1')},$delay)" >/dev/null 2>&1 &
    printf '%s' "$!"
}

test_update_restarts_services_when_gui_on() {
    if ! command -v node >/dev/null 2>&1; then
        printf '[SKIP] update GUI-on test needs node for the health stub\n'
        return 0
    fi
    setup_update_env
    printf '0.1.0\n' > "$PREFIX/lib/wireguard-installer/VERSION"
    sed -i 's/^GUI_ENABLED=no/GUI_ENABLED=yes/' "$BASE/installer.conf"
    printf 'enabled active\n' > "$MOCK_STATE/systemctl-state-wireguard-agent"
    printf 'enabled active\n' > "$MOCK_STATE/systemctl-state-wireguard-gui"
    local src out rc stub_pid
    src="$(make_update_source 0.2.0)"
    export WG_UPDATE_SOURCE_DIR="$src"
    export WG_UPDATE_SKIP_FRONTEND_BUILD=1
    export WG_UPDATE_AGENT_HEALTH_URL="http://127.0.0.1:51991/health"
    stub_pid="$(start_health_stub 51991)"
    sleep 1
    out="$(update_cmd 2>&1)"; rc=$?
    kill "$stub_pid" 2>/dev/null || true
    wait "$stub_pid" 2>/dev/null || true
    assert_exit "$rc" 0 "update: GUI-on upgrade exits 0"
    assert_contains "$(cat "$MOCK_STATE/calls.log")" "restart wireguard-agent" "update: GUI on restarts the agent service"
    assert_contains "$(cat "$MOCK_STATE/calls.log")" "restart wireguard-gui" "update: GUI on restarts the GUI service"
    assert_contains "$out" "Verification: agent health OK" "update: GUI-on upgrade verifies the agent health endpoint"
    teardown_update_env
}

test_update_health_failure_reported() {
    setup_update_env
    printf '0.1.0\n' > "$PREFIX/lib/wireguard-installer/VERSION"
    sed -i 's/^GUI_ENABLED=no/GUI_ENABLED=yes/' "$BASE/installer.conf"
    printf 'enabled active\n' > "$MOCK_STATE/systemctl-state-wireguard-agent"
    printf 'enabled active\n' > "$MOCK_STATE/systemctl-state-wireguard-gui"
    local src out rc
    src="$(make_update_source 0.2.0)"
    export WG_UPDATE_SOURCE_DIR="$src"
    export WG_UPDATE_SKIP_FRONTEND_BUILD=1
    # No health stub listens on this port: the agent is (simulated)
    # down after the restart, so verification must fail clearly.
    # Only 3 retries here: the default 30 would make this test
    # wait ~30s for an agent that never comes up.
    export WG_UPDATE_VERIFY_RETRIES=3
    export WG_UPDATE_AGENT_HEALTH_URL="http://127.0.0.1:51992/health"
    out="$(update_cmd 2>&1)"; rc=$?
    assert_exit "$rc" 1 "update: failed health verification exits 1"
    assert_contains "$out" "did not answer ok" "update: health failure is reported"
    assert_contains "$out" "backups/update-" "update: health failure points at the backup"
    assert_contains "$(cat "$PREFIX/lib/wireguard-installer/VERSION")" "0.2.0" "update: files stay replaced after a failed verification (no silent rollback)"
    teardown_update_env
}

test_update_health_retries_until_agent_ready() {
    if ! command -v node >/dev/null 2>&1; then
        printf '[SKIP] update health-retry test needs node for the health stub\n'
        return 0
    fi
    setup_update_env
    printf '0.1.0\n' > "$PREFIX/lib/wireguard-installer/VERSION"
    sed -i 's/^GUI_ENABLED=no/GUI_ENABLED=yes/' "$BASE/installer.conf"
    printf 'enabled active\n' > "$MOCK_STATE/systemctl-state-wireguard-agent"
    printf 'enabled active\n' > "$MOCK_STATE/systemctl-state-wireguard-gui"
    local src out rc stub_pid
    src="$(make_update_source 0.2.0)"
    export WG_UPDATE_SOURCE_DIR="$src"
    export WG_UPDATE_SKIP_FRONTEND_BUILD=1
    export WG_UPDATE_AGENT_HEALTH_URL="http://127.0.0.1:51993/health"
    # The agent is still starting when verification begins: the
    # endpoint only answers 8s after the test starts, long after
    # the update reaches the verification step. The update must
    # wait for it (and say so) instead of failing on the first
    # miss — this is the live 0.2.2 race from 2026-12-10.
    stub_pid="$(start_slow_health_stub 51993 8000)"
    out="$(update_cmd 2>&1)"; rc=$?
    kill "$stub_pid" 2>/dev/null || true
    wait "$stub_pid" 2>/dev/null || true
    assert_exit "$rc" 0 "update: slow-starting agent still verifies OK"
    assert_contains "$out" "Waiting for agent health" "update: verification waits and says so"
    assert_contains "$out" "Verification: agent health OK" "update: agent health OK after the wait"
    teardown_update_env
}

# test_update_backend_npm_ci: after replacing the web backend,
# update.sh must re-run `npm ci` for it in the INSTALLED server
# dir, so an update never leaves a backend without deps (live
# finding 2026-12-09: the GUI crash-looped with MODULE_NOT_FOUND
# for express). Proved with a mock npm (records the call + cwd)
# so the test needs no registry.
test_update_backend_npm_ci() {
    setup_update_env
    printf '0.1.0\n' > "$PREFIX/lib/wireguard-installer/VERSION"
    local src out rc mockbin
    src="$(make_update_source 0.2.0)"
    export WG_UPDATE_SOURCE_DIR="$src"
    export WG_UPDATE_SKIP_FRONTEND_BUILD=1
    export WG_UPDATE_SKIP_BACKEND_NPM_CI=0
    # Mock npm (tests only): record the call + cwd, fake a
    # successful `npm ci` by creating node_modules/express.
    mockbin="$TMP/mockbin-npm"
    mkdir -p "$mockbin"
    cat > "$mockbin/npm" <<'MOCK_EOF'
#!/usr/bin/env bash
printf 'npm %s (cwd=%s)\n' "$*" "$PWD" >> "$MOCK_NPM_LOG"
mkdir -p node_modules/express
printf '{"name":"express","version":"mock"}\n' > node_modules/express/package.json
exit 0
MOCK_EOF
    chmod 755 "$mockbin/npm"
    export MOCK_NPM_LOG="$TMP/mock-npm.log"
    export PATH="$mockbin:$TMP/realbin:$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(update_cmd 2>&1)"; rc=$?
    assert_exit "$rc" 0 "update: backend npm ci run exits 0"
    assert_contains "$(cat "$TMP/mock-npm.log" 2>/dev/null || true)" "npm ci --omit=dev --no-audit --no-fund (cwd=$PREFIX/lib/wireguard-installer/web/server)" "update: backend npm ci invoked in the installed server dir"
    assert_contains "$out" "Backend dependencies installed" "update: backend npm ci reported"
    assert_file "$PREFIX/lib/wireguard-installer/web/server/node_modules/express/package.json" "update: mock npm ci created express in the installed server dir"
    teardown_update_env
}

# test_update_prompt_visible_on_pty: the update confirmation
# question must actually REACH the user. It used to be swallowed
# (read -p prints to stderr, and the read line ended in
# 2>/dev/null), so a piped update hung on an invisible question.
# Run the real upgrade under a pty, answer the question with an
# empty line (Enter = proceed), and assert the prompt text is in
# the output and the update completes.
test_update_prompt_visible_on_pty() {
    if ! command -v script >/dev/null 2>&1; then
        printf '[SKIP] `script` not installed (not counted as pass/fail)\n'
        return 0
    fi
    setup_update_env
    printf '0.1.0\n' > "$PREFIX/lib/wireguard-installer/VERSION"
    local src out rc
    src="$(make_update_source "$(cat "$ROOT/VERSION")")"
    export WG_UPDATE_SOURCE_DIR="$src"
    export WG_UPDATE_SKIP_FRONTEND_BUILD=1
    out="$(printf '\n' | timeout 60 script -qec "bash $ROOT/update.sh" /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 0 "update prompt: empty answer proceeds (exit 0)"
    assert_contains "$out" "Proceed with the update? [Y/n]:" "update prompt: confirmation question is visible"
    assert_contains "$out" "[1/8] Checking for an existing installation..." "update prompt: step [1/8] shown"
    assert_contains "$out" "[4/8] Update plan and confirmation..." "update prompt: step [4/8] shown"
    assert_contains "$out" "[8/8] Verifying the update..." "update prompt: step [8/8] shown"
    assert_contains "$out" "[8/8] done (" "update prompt: step [8/8] reports done"
    assert_contains "$out" "Verification: wireguard status OK" "update prompt: update completes after the answer"
    teardown_update_env
}

test_installer_refuses_reinstall() {
    setup_update_env
    local out rc
    export WG_INSTALL_PREFIX="$PREFIX"
    export WG_INSTALL_DRY_RUN=1
    export WG_INSTALL_IF=wg0 WG_INSTALL_CIDR=10.66.66.0/24
    export WG_INSTALL_SERVER_IP=10.66.66.1 WG_INSTALL_PORT=51820
    export WG_INSTALL_ENDPOINT=203.0.113.10:51820 WG_INSTALL_DNS=1.1.1.1
    export WG_INSTALL_FORWARDING=yes WG_INSTALL_BASE="$BASE"
    out="$(bash "$ROOT/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 1 "installer reinstall: refuses an existing installation (exit 1)"
    assert_contains "$out" "already installed" "installer reinstall: refusal names the existing installation"
    assert_contains "$out" "update.sh" "installer reinstall: refusal points at update.sh"
    assert_contains "$out" "curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/update.sh | sudo bash" "installer reinstall: refusal shows the update one-liner"
    assert_not_contains "$out" "Installation complete." "installer reinstall: no install after refusal"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE
    teardown_update_env
}



# --- CLI surface --------------------------------------------------------------

test_cli_surface() {
    setup_env
    local out
    out="$(wg_cli --help 2>&1)"
    assert_contains "$out" "wireguard server start" "cli: help lists server commands"
    assert_contains "$out" "wireguard doctor" "cli: help lists doctor"
    assert_contains "$out" "wireguard migrate" "cli: help lists migrate"
    out="$(wg_cli --version 2>&1)"
    assert_contains "$out" "wireguard-installer 0.2.21" "cli: version is 0.2.21"
    out="$(wg_cli migrate --help 2>&1)"
    assert_contains "$out" "wireguard migrate" "cli: migrate --help works without a config"
    assert_contains "$out" "--dry-run" "cli: migrate --help lists --dry-run"
    out="$(wg_cli server show 2>&1)"
    assert_contains "$out" "Server IP:" "cli: server show prints server IP"
    assert_not_contains "$out" "PrivateKey" "cli: server show never prints private keys"
    out="$(wg_cli status 2>&1)"
    assert_contains "$out" "interface: wg0" "cli: status shows interface (mock)"
    out="$(wg_cli bogus 2>&1)"; local rc=$?
    assert_contains "$out" "Unknown command" "cli: unknown command rejected"
    teardown_env
}

# --- agent (Phase 2) ---------------------------------------------------------

test_node_check() {
    if ! command -v node >/dev/null 2>&1; then
        fail "node --check: node is not installed (required for the agent)"
        return 0
    fi
    local f rc=0
    for f in "$ROOT/agent/server.js" "$ROOT/agent/user-cli.js" "$ROOT/agent/lib/"*.js "$ROOT/tests/agent_http.js" "$ROOT/tests/agent_identity.js" "$ROOT/tests/gui_http.js" "$ROOT/tests/smtp_mock.js" "$ROOT/tests/totp_code.js" "$ROOT/tests/json_field.js" "$ROOT/web/server/server.js" "$ROOT/web/server/app.js" "$ROOT/web/server/lib/"*.js "$ROOT/web/server/routes/"*.js; do
        if ! node --check "$f"; then
            fail "node --check: $f"
            rc=1
        fi
    done
    [[ "$rc" -eq 0 ]] && pass "node --check on agent + GUI server JS files"
}

# test_agent_api: start the real agent (mocked wg/systemctl/journalctl,
# temp BASE) and exercise the HTTP API end to end,
# including the Dual-Check identity model: forged booleans, missing
# and expired signatures, wrong role, role claimed in the token vs
# the database, must-change-password gate, and password-change
# revocation of old identity tokens. Roles are the new model
# (user/manager/developer/superadmin); the agent checks
# PERMISSIONS, never roles.
test_agent_api() {
    if ! command -v node >/dev/null 2>&1; then fail "agent api: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "agent api: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\n' >> "$BASE/installer.conf"
    local port=51899
    local token new_token out status body
    local super_id dev_id mgr_id usr_id super_idt dev_idt mgr_idt usr_idt
    local created_name server_key users_before users_after reset_token
    local agent_pid=""

    # api <method> <path> [token] [identity] [body]: one HTTP call.
    api() { node "$ROOT/tests/agent_http.js" "$port" "$1" "$2" "${3:-}" "${4:-}" "${5:-}"; }
    # sign <uid> <username> <role> [ttl]: an identity token, the way
    # Express signs it (HMAC with the shared secret).
    sign() { node "$ROOT/tests/agent_identity.js" "$BASE/agent-identity-secret" "$1" "$2" "$3" "${4:-}"; }
    # split <output>: STATUS = first line, BODY = the rest.
    split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | tail -n +2)"
    }
    start_agent() {
        WG_AGENT_CLI="$ROOT/bin/wireguard" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_agent() {
        if [[ -n "${agent_pid:-}" ]]; then
            kill "$agent_pid" 2>/dev/null || true
            wait "$agent_pid" 2>/dev/null || true
            agent_pid=""
        fi
    }

    # Token + identity secret (created together), users, agent up.
    token="$(wg_cli agent token-create 2>/dev/null | tail -n 1)"
    assert_file "$BASE/agent-token.hash" "agent: token hash created"
    assert_file "$BASE/agent-identity-secret" "agent: identity secret created"
    ensure_superadmin
    wg_cli user create dev --role developer --password 'DevPass123' --email 'dev@example.com' >/dev/null 2>&1
    wg_cli user create mgr --role manager --password 'MgrPass123' --email 'mgr@example.com' >/dev/null 2>&1
    wg_cli user create usr --role user --password 'UsrPass123' --email 'usr@example.com' >/dev/null 2>&1
    super_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='superadmin';")"
    dev_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='dev';")"
    mgr_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='mgr';")"
    usr_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='usr';")"
    super_idt="$(sign "$super_id" superadmin superadmin)"
    dev_idt="$(sign "$dev_id" dev developer)"
    mgr_idt="$(sign "$mgr_id" mgr manager)"
    usr_idt="$(sign "$usr_id" usr user)"
    if ! start_agent; then fail "agent: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi

    # /health needs no token; everything else needs token + identity.
    out="$(api GET /health)"; split "$out"
    assert_exit "$status" 200 "agent: /health 200 without token"
    out="$(api GET /api/v1/clients)"; split "$out"
    assert_exit "$status" 401 "agent: no token -> 401"
    out="$(api GET /api/v1/clients 'deadbeef')"; split "$out"
    assert_exit "$status" 401 "agent: wrong token -> 401"
    out="$(api GET /api/v1/clients "$token")"; split "$out"
    assert_exit "$status" 403 "agent: token but no identity -> 403"

    # Forged booleans and signatures are rejected, never trusted.
    out="$(api GET /api/v1/clients "$token" 'allowed=true')"; split "$out"
    assert_exit "$status" 403 "agent: forged 'allowed=true' -> 403"
    out="$(api GET /api/v1/clients "$token" '{"allowed":true}')"; split "$out"
    assert_exit "$status" 403 "agent: forged JSON flag -> 403"
    openssl rand -hex 32 > "$TMP/wrong-secret"
    local forged
    forged="$(node "$ROOT/tests/agent_identity.js" "$TMP/wrong-secret" "$dev_id" dev developer)"
    out="$(api GET /api/v1/clients "$token" "$forged")"; split "$out"
    assert_exit "$status" 403 "agent: wrong-secret signature -> 403"
    local expired
    expired="$(sign "$dev_id" dev developer -60)"
    out="$(api GET /api/v1/clients "$token" "$expired")"; split "$out"
    assert_exit "$status" 403 "agent: expired identity -> 403"
    assert_contains "$body" "identity_expired" "agent: expired identity reports identity_expired"

    # The `user` role sees the dashboard, but nothing else: no
    # client list, no client create, no server, no users.
    out="$(api GET /api/v1/dashboard "$token" "$usr_idt")"; split "$out"
    assert_exit "$status" 200 "agent: user reads the dashboard (200)"
    out="$(api GET /api/v1/clients "$token" "$usr_idt")"; split "$out"
    assert_exit "$status" 403 "agent: user may not list clients (403)"
    out="$(api POST /api/v1/clients "$token" "$usr_idt" '{}')"; split "$out"
    assert_exit "$status" 403 "agent: user may not create clients (403)"
    out="$(api GET /api/v1/server/status "$token" "$usr_idt")"; split "$out"
    assert_exit "$status" 403 "agent: user may not read the server (403)"
    out="$(api GET /api/v1/users "$token" "$usr_idt")"; split "$out"
    assert_exit "$status" 403 "agent: user may not list users (403)"
    # A role claimed in the token is ignored: the database decides.
    local claimed_super
    claimed_super="$(sign "$usr_id" usr superadmin)"
    out="$(api POST /api/v1/clients "$token" "$claimed_super" '{}')"; split "$out"
    assert_exit "$status" 403 "agent: claimed superadmin role in token ignored (403)"

    # No first-login gate anymore (0.2.11, Alex 2026-12-10): the
    # superadmin with the initial password reads clients like
    # everyone else — the dashboard warns instead.
    out="$(api GET /api/v1/clients "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 200 "agent: no first-login gate on clients (200)"
    assert_not_contains "$body" "password_change_required" "agent: no password_change_required anymore"

    # Login: wrong password 401, right password 200, no session token.
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"superadmin","password":"wrong"}')"; split "$out"
    assert_exit "$status" 401 "agent: login with wrong password -> 401"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"superadmin","password":"'"$SUPER_PASS"'"}')"; split "$out"
    assert_exit "$status" 200 "agent: login with initial password -> 200"
    assert_contains "$body" "user_id" "agent: login returns user_id"
    assert_not_contains "$body" "session_token" "agent: login returns no session token"
    assert_contains "$body" "must_change_password\":true" "agent: login reports must_change_password"

    # Change the password; the old identity token dies with it.
    # Clients stay readable throughout — the placeholder e-mail
    # never blocks anything anymore; it only drives the dashboard
    # warning.
    sleep 1
    out="$(api POST /api/v1/auth/change-password "$token" "$super_idt" '{"current_password":"'"$SUPER_PASS"'","new_password":"NewSuperPass1"}')"; split "$out"
    assert_exit "$status" 200 "agent: change-password -> 200"
    out="$(api GET /api/v1/clients "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 403 "agent: identity issued before password change revoked (403)"
    assert_contains "$body" "identity_revoked" "agent: revoked identity reports identity_revoked"
    super_idt="$(sign "$super_id" superadmin superadmin)"
    out="$(api GET /api/v1/clients "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 200 "agent: clients readable with placeholder e-mail (200)"
    out="$(api PATCH /api/v1/account/email "$token" "$super_idt" '{"email":"superadmin@example.com"}')"; split "$out"
    assert_exit "$status" 200 "agent: superadmin changes placeholder e-mail (200)"
    assert_contains "$body" "superadmin@example.com" "agent: e-mail change reports the new address"
    out="$(api GET /api/v1/clients "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 200 "agent: clients readable after password + e-mail change (200)"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"superadmin","password":"NewSuperPass1"}')"; split "$out"
    assert_exit "$status" 200 "agent: login with new password -> 200"

    # Manager creates a peer; the user list does not gain a user.
    # A peer is NOT a login.
    out="$(api GET /api/v1/users "$token" "$super_idt")"; split "$out"
    users_before="$body"
    assert_exit "$status" 200 "agent: superadmin lists users (200)"
    out="$(api POST /api/v1/clients "$token" "$mgr_idt" '{}')"; split "$out"
    assert_exit "$status" 200 "agent: manager creates a client (200)"
    created_name="$(printf '%s' "$body" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')"
    assert_contains "$body" "tunnel_ip" "agent: created client has a tunnel IP"
    out="$(api GET /api/v1/users "$token" "$super_idt")"; split "$out"
    users_after="$body"
    assert_contains "$users_before" "usr" "agent: users list has usr before peer"
    [[ "$users_before" == "$users_after" ]] && pass "agent: creating a peer creates no user" || fail "agent: creating a peer creates no user"

    # Developer: server only. No clients, no users, no settings.
    out="$(api POST /api/v1/clients "$token" "$dev_idt" '{}')"; split "$out"
    assert_exit "$status" 403 "agent: developer may not create clients (403)"
    out="$(api GET /api/v1/clients "$token" "$dev_idt")"; split "$out"
    assert_exit "$status" 403 "agent: developer may not list clients (403)"
    out="$(api POST /api/v1/users "$token" "$dev_idt" '{"username":"x","role":"user","password":"Xpass1234"}')"; split "$out"
    assert_exit "$status" 403 "agent: developer may not create users (403)"
    out="$(api POST /api/v1/settings "$token" "$dev_idt" '{"settings":{"APP_TITLE":"X"}}')"; split "$out"
    assert_exit "$status" 403 "agent: developer may not write settings (403)"
    # Manager: users + clients, but no server and no settings.
    out="$(api POST /api/v1/server/restart "$token" "$mgr_idt" '{"confirm":"YES"}')"; split "$out"
    assert_exit "$status" 403 "agent: manager may not restart the server (403)"
    out="$(api POST /api/v1/settings "$token" "$mgr_idt" '{"settings":{"APP_TITLE":"X"}}')"; split "$out"
    assert_exit "$status" 403 "agent: manager may not write settings (403)"

    # Validation and confirm rules (manager identity for clients).
    out="$(api POST /api/v1/clients "$token" "$mgr_idt" '{"name":"bad;rm -rf /"}')"; split "$out"
    assert_exit "$status" 400 "agent: shell injection in name rejected (400)"
    out="$(api POST /api/v1/clients "$token" "$mgr_idt" '{"name":"ok1","publicKey":"not-a-key"}')"; split "$out"
    assert_exit "$status" 400 "agent: invalid public key rejected (400)"
    out="$(api POST /api/v1/server/restart "$token" "$dev_idt" '{}')"; split "$out"
    assert_exit "$status" 400 "agent: restart without confirm rejected (400)"
    out="$(api POST /api/v1/server/restart "$token" "$dev_idt" '{"confirm":"YES"}')"; split "$out"
    assert_exit "$status" 200 "agent: developer restarts the server with confirm -> 200"
    out="$(api POST /api/v1/server/start "$token" "$dev_idt" '{}')"; split "$out"
    assert_exit "$status" 200 "agent: developer starts the server (200)"
    out="$(api POST /api/v1/server/stop "$token" "$dev_idt" '{}')"; split "$out"
    assert_exit "$status" 200 "agent: developer stops the server (200)"
    out="$(api DELETE "/api/v1/clients/$created_name" "$token" "$mgr_idt" '{}')"; split "$out"
    assert_exit "$status" 400 "agent: revoke without confirm rejected (400)"
    out="$(api GET "/api/v1/clients/$created_name/export" "$token" "$mgr_idt")"; split "$out"
    assert_exit "$status" 400 "agent: export without confirm rejected (400)"
    out="$(api GET "/api/v1/clients/$created_name/export?confirm=YES" "$token" "$mgr_idt")"; split "$out"
    assert_exit "$status" 200 "agent: export with confirm -> 200"
    assert_contains "$body" "PrivateKey" "agent: export is the one response with a private key"
    out="$(api DELETE "/api/v1/clients/$created_name" "$token" "$mgr_idt" '{"confirm":"YES"}')"; split "$out"
    assert_exit "$status" 200 "agent: revoke with confirm -> 200"

    # Allowlist: unknown routes and wrong methods.
    out="$(api GET /api/v1/bogus "$token" "$dev_idt")"; split "$out"
    assert_exit "$status" 404 "agent: unknown route -> 404"
    out="$(api POST /health "$token" "$dev_idt" '{}')"; split "$out"
    assert_exit "$status" 405 "agent: wrong method -> 405"

    # Server status/show/logs/doctor/sync: developer only.
    out="$(api GET /api/v1/server/status "$token" "$dev_idt")"; split "$out"
    assert_exit "$status" 200 "agent: server status -> 200"
    out="$(api GET /api/v1/server/show "$token" "$dev_idt")"; split "$out"
    assert_exit "$status" 200 "agent: server show -> 200"
    assert_contains "$body" "10.66.66.1" "agent: server show has the server IP"
    out="$(api GET /api/v1/logs "$token" "$dev_idt")"; split "$out"
    assert_exit "$status" 200 "agent: logs -> 200"
    assert_contains "$body" "wg-quick" "agent: logs contain journalctl lines"
    out="$(api GET /api/v1/doctor "$token" "$dev_idt")"; split "$out"
    assert_exit "$status" 200 "agent: doctor -> 200"
    out="$(api POST /api/v1/sync "$token" "$dev_idt" '{}')"; split "$out"
    assert_exit "$status" 200 "agent: developer syncs (200)"
    out="$(api POST /api/v1/sync "$token" "$mgr_idt" '{}')"; split "$out"
    assert_exit "$status" 403 "agent: manager may not sync (403)"

    # Own account: the user reads and changes ONLY their own
    # profile/e-mail; anyone else's account is unreachable.
    out="$(api GET /api/v1/account "$token" "$usr_idt")"; split "$out"
    assert_exit "$status" 200 "agent: user reads own account (200)"
    assert_contains "$body" '"username":"usr"' "agent: own account is usr"
    assert_contains "$body" '"email":"usr@example.com"' "agent: own account carries the e-mail"
    out="$(api PATCH /api/v1/account/email "$token" "$usr_idt" '{"email":"usr2@example.com"}')"; split "$out"
    assert_exit "$status" 200 "agent: user changes own e-mail (200)"
    out="$(api PATCH /api/v1/account/email "$token" "$usr_idt" '{"email":"not-an-email"}')"; split "$out"
    assert_exit "$status" 400 "agent: invalid own e-mail rejected (400)"
    out="$(api PATCH /api/v1/account/email "$token" "$usr_idt" '{"email":"usr2@example.com"}')"; split "$out"
    assert_exit "$status" 200 "agent: user re-sets own e-mail (200)"
    out="$(api PATCH /api/v1/account/profile "$token" "$usr_idt" '{"display_name":"Uli"}')"; split "$out"
    assert_exit "$status" 200 "agent: user changes own display name (200)"
    out="$(api PATCH /api/v1/users/mgr "$token" "$usr_idt" '{"email":"hacked@example.com"}')"; split "$out"
    assert_exit "$status" 403 "agent: user may not change another user's e-mail (403)"
    out="$(api PATCH /api/v1/users/usr "$token" "$mgr_idt" '{"email":"usr2@example.com"}')"; split "$out"
    assert_exit "$status" 200 "agent: manager changes a user's e-mail (200)"
    out="$(api PATCH /api/v1/users/dev "$token" "$mgr_idt" '{"email":"usr2@example.com"}')"; split "$out"
    assert_exit "$status" 400 "agent: duplicate e-mail rejected (400)"
    out="$(api PATCH /api/v1/users/dev "$token" "$mgr_idt" '{"email":"bad"}')"; split "$out"
    assert_exit "$status" 400 "agent: invalid e-mail for another user rejected (400)"

    # Private keys never appear in API responses (except the export
    # above) or in the agent log.
    server_key="$(sed -n 's/^PrivateKey = //p' "$BASE/wg0.conf")"
    local leak_body=""
    leak_body+="$(api GET /api/v1/clients "$token" "$mgr_idt" | tail -n +2)"
    leak_body+="$(api GET /api/v1/server/status "$token" "$dev_idt" | tail -n +2)"
    leak_body+="$(api GET /api/v1/server/show "$token" "$dev_idt" | tail -n +2)"
    leak_body+="$(api GET /api/v1/logs "$token" "$dev_idt" | tail -n +2)"
    leak_body+="$(api GET /api/v1/dashboard "$token" "$usr_idt" | tail -n +2)"
    assert_not_contains "$leak_body" "$server_key" "agent: server private key never in responses"
    assert_not_contains "$leak_body" "MOCKSERVERPRIVATEKEY" "agent: mock dump private key never in responses"
    assert_not_contains "$(cat "$TMP/agent.log")" "$server_key" "agent: server private key never in agent log"
    assert_not_contains "$(cat "$TMP/agent.log")" "$token" "agent: agent token never in agent log"
    assert_contains "$(cat "$TMP/agent.log")" "action=add" "agent: audit log has the add action"
    assert_contains "$(cat "$TMP/agent.log")" "identity-rejected" "agent: audit log has rejected identities"

    # Password reset: one-time token, reuse rejected.
    reset_token="$(wg_cli user reset-password usr 2>/dev/null | sed -n '2p')"
    out="$(api POST /api/v1/auth/reset-password "$token" '' "{\"username\":\"usr\",\"reset_token\":\"$reset_token\",\"new_password\":\"UsrNewPass1\"}")"; split "$out"
    assert_exit "$status" 200 "agent: reset-password with valid token -> 200"
    out="$(api POST /api/v1/auth/reset-password "$token" '' "{\"username\":\"usr\",\"reset_token\":\"$reset_token\",\"new_password\":\"UsrNewPass2\"}")"; split "$out"
    assert_exit "$status" 400 "agent: reset token reuse rejected (400)"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"usr","password":"UsrNewPass1"}')"; split "$out"
    assert_exit "$status" 200 "agent: login with reset password -> 200"

    # API user management: manager and superadmin, no self-delete.
    # E-mail is REQUIRED on every creation path: missing, invalid
    # and duplicate (case-insensitive) addresses are rejected.
    out="$(api POST /api/v1/users "$token" "$dev_idt" '{"username":"apiuser","role":"user","password":"ApiUserPass1"}')"; split "$out"
    assert_exit "$status" 403 "agent: developer may not create users (403)"
    out="$(api POST /api/v1/users "$token" "$mgr_idt" '{"username":"noemail","role":"user","password":"NoMailPass1"}')"; split "$out"
    assert_exit "$status" 400 "agent: create without e-mail rejected (400)"
    out="$(api POST /api/v1/users "$token" "$mgr_idt" '{"username":"badmail","role":"user","password":"BadMailPass1","email":"not-an-email"}')"; split "$out"
    assert_exit "$status" 400 "agent: create with invalid e-mail rejected (400)"
    out="$(api POST /api/v1/users "$token" "$mgr_idt" '{"username":"apiuser","role":"user","password":"ApiUserPass1","email":"apiuser@example.com"}')"; split "$out"
    assert_exit "$status" 200 "agent: manager creates a user via API (200)"
    out="$(api POST /api/v1/users "$token" "$mgr_idt" '{"username":"apiuser2","role":"user","password":"ApiUserPass1","email":"APIUSER@EXAMPLE.COM"}')"; split "$out"
    assert_exit "$status" 400 "agent: duplicate e-mail (case-insensitive) rejected (400)"
    out="$(api DELETE /api/v1/users/superadmin "$token" "$super_idt" '{}')"; split "$out"
    assert_exit "$status" 400 "agent: cannot delete own account (400)"
    out="$(api DELETE /api/v1/users/apiuser "$token" "$mgr_idt" '{}')"; split "$out"
    assert_exit "$status" 200 "agent: manager deletes a user (200)"

    # Token rotation invalidates the old token immediately.
    new_token="$(wg_cli agent token-rotate 2>/dev/null | tail -n 1)"
    out="$(api GET /api/v1/clients "$token" "$mgr_idt")"; split "$out"
    assert_exit "$status" 401 "agent: old token invalid after rotation (401)"
    out="$(api GET /api/v1/clients "$new_token" "$mgr_idt")"; split "$out"
    assert_exit "$status" 200 "agent: new token works after rotation (200)"
    token="$new_token"

    # A missing identity secret fails closed (503), and recovers.
    stop_agent
    mv "$BASE/agent-identity-secret" "$BASE/agent-identity-secret.bak"
    if ! start_agent; then fail "agent: agent did not restart without identity secret"; mv "$BASE/agent-identity-secret.bak" "$BASE/agent-identity-secret"; teardown_env; return 0; fi
    out="$(api GET /api/v1/clients "$token" "$mgr_idt")"; split "$out"
    assert_exit "$status" 503 "agent: missing identity secret fails closed (503)"
    assert_contains "$body" "identity_unavailable" "agent: missing secret reports identity_unavailable"
    stop_agent
    mv "$BASE/agent-identity-secret.bak" "$BASE/agent-identity-secret"
    if ! start_agent; then fail "agent: agent did not restart after secret restore"; teardown_env; return 0; fi
    out="$(api GET /api/v1/clients "$token" "$mgr_idt")"; split "$out"
    assert_exit "$status" 200 "agent: identity verification recovers after secret restore (200)"

    stop_agent
    teardown_env
}

# test_permissions_model: the agent checks PERMISSIONS, never
# roles. A custom role (data in the roles table) grants exactly
# the permissions it was given; the wildcard `*` grants a
# permission invented after the role was created; the retired
# role names admin/viewer grant nothing and cannot be created.
# test_agent_resolves_real_wg: the agent's live status spawned a
# bare `wg`, which on an installed host resolves to the CLI script
# itself — the CLI has no `show` subcommand, so runWgDump silently
# returned null. resolveWg() must skip CLI copies and return the
# real binary.
test_agent_resolves_real_wg() {
    if ! command -v node >/dev/null 2>&1; then
        printf '[SKIP] agent real-wg test needs node\n'
        return 0
    fi
    local tmp cli_dir fake_dir resolved node_bin
    tmp="$(mktemp -d)"
    cli_dir="$tmp/cli"; fake_dir="$tmp/realbin"
    mkdir -p "$cli_dir" "$fake_dir"
    cp "$ROOT/bin/wireguard" "$cli_dir/wg"
    cat > "$fake_dir/wg" <<'FAKE_EOF'
#!/usr/bin/env bash
exit 0
FAKE_EOF
    chmod 755 "$cli_dir/wg" "$fake_dir/wg"
    # Resolve node to an ABSOLUTE path BEFORE restricting PATH: on
    # the GitHub runner node lives in the hosted tool cache, not in
    # /usr/bin:/bin — a bare `node` vanishes inside the restricted
    # PATH (live CI failure, 0.2.4: 779 passed, 1 failed).
    node_bin="$(command -v node)"
    resolved="$(cd "$ROOT" && PATH="$cli_dir:$fake_dir:/usr/bin:/bin" "$node_bin" -e "process.stdout.write(require('$ROOT/agent/lib/exec.js').resolveWg())")"
    assert_contains "$resolved" "$fake_dir/wg" "agent: resolveWg skips CLI copies and returns the real wg binary"
    rm -rf "$tmp"
}

# test_agent_server_status_shadowed_path: the live Server-page 502
# (2026-12-09): the agent shells out to the CLI (`wireguard server
# status` -> lib/server.sh `wg show`), and on an installed host a
# bare `wg` resolves to the CLI script itself, which deadlocks on
# its own lock — the agent call fails and Express returns 502.
# Start the real agent with a CLI copy first in PATH and a fake
# system wg second: GET /api/v1/server/status and /show must
# return 200 promptly instead of hanging. The same shadowing
# covers the clients dump path (live 2026-12-09: all-Offline with
# no journal trace): the fake also answers `show <if> dump`, and
# GET /api/v1/clients must merge the live fields for a managed
# client whose key appears in the dump.
test_agent_server_status_shadowed_path() {
    if ! command -v node >/dev/null 2>&1; then fail "agent shadowed path: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "agent shadowed path: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51898\n' >> "$BASE/installer.conf"
    local port=51898
    local token out status body agent_pid=""
    local cli_dir fake_dir dev_id dev_idt mgr_id mgr_idt
    cli_dir="$TMP/cli"; fake_dir="$TMP/realbin"
    mkdir -p "$cli_dir" "$fake_dir"
    cp "$ROOT/bin/wireguard" "$cli_dir/wireguard"
    chmod 755 "$cli_dir/wireguard"
    cat > "$fake_dir/wg" <<'FAKE_EOF'
#!/usr/bin/env bash
# Fake system wg binary: `show` (interface + dump) is needed here.
# Peer lines for `show <if> dump` come from $WG_MOCK_STATE/peers,
# one tab-separated line per peer (same convention as tests/mocks/wg).
if [[ "${1:-}" == "show" ]]; then
    if [[ "${3:-}" == "dump" ]]; then
        printf 'FAKESYSTEMWGPRIVATEKEYAAAAAAAAAAAAAAAAAAAAAAAAA=\tFAKESYSTEMWGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\t51820\t0\n'
        [[ -f "${WG_MOCK_STATE:-/tmp/wg-mock-state}/peers" ]] && cat "${WG_MOCK_STATE:-/tmp/wg-mock-state}/peers"
        exit 0
    fi
    printf 'interface: %s\n  public key: FAKESYSTEMWGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n  listening port: 51820\n' "${2:-wg0}"
    exit 0
fi
exit 0
FAKE_EOF
    chmod 755 "$fake_dir/wg"
    api() { node "$ROOT/tests/agent_http.js" "$port" "$1" "$2" "${3:-}" "${4:-}" "${5:-}"; }
    sign() { node "$ROOT/tests/agent_identity.js" "$BASE/agent-identity-secret" "$1" "$2" "$3" "${4:-}"; }
    split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | tail -n +2)"
    }
    start_agent() {
        # Absolute node path: the restricted PATH below has no node
        # dir on the GitHub runner (same trap as
        # test_agent_resolves_real_wg — node lives in the hosted
        # tool cache there, not in /usr/bin:/bin).
        local node_bin
        node_bin="$(command -v node)"
        PATH="$cli_dir:$fake_dir:/usr/local/bin:/usr/bin:/bin" WG_AGENT_CLI="$cli_dir/wireguard" WG_LIB_DIR="$ROOT/lib" "$node_bin" "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_agent() {
        if [[ -n "${agent_pid:-}" ]]; then
            kill "$agent_pid" 2>/dev/null || true
            wait "$agent_pid" 2>/dev/null || true
            agent_pid=""
        fi
    }
    wg_cli agent token-create >/dev/null 2>&1
    token="$(cat "$BASE/agent-token")"
    ensure_superadmin
    wg_cli user create dev --role developer --password 'DevPass123' --email 'dev@example.com' >/dev/null 2>&1
    dev_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='dev';")"
    dev_idt="$(sign "$dev_id" dev developer)"
    wg_cli user create mgr --role manager --password 'MgrPass123' --email 'mgr@example.com' >/dev/null 2>&1
    mgr_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='mgr';")"
    mgr_idt="$(sign "$mgr_id" mgr manager)"
    # Clients dump path: add a managed client (keys come from the
    # test mock wg on the ambient PATH), then seed the fake dump
    # with a peer line for its key — recent handshake, some traffic.
    if ! wg_cli add shadowpeer >/dev/null 2>&1; then fail "agent shadowed path: could not add shadowpeer client"; teardown_env; return 0; fi
    local shadow_pub shadow_hs
    shadow_pub="$(cat "$BASE/clients/shadowpeer/public.key")"
    shadow_hs=$(( $(date +%s) - 10 ))
    printf '%s\t(none)\t198.51.100.7:51820\t10.66.66.2/32\t%s\t5336789\t7670000\t25\n' "$shadow_pub" "$shadow_hs" > "$MOCK_STATE/peers"
    if ! start_agent; then fail "agent shadowed path: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi
    out="$(timeout 15 node "$ROOT/tests/agent_http.js" "$port" GET /api/v1/server/status "$token" "$dev_idt")"; split "$out"
    assert_exit "$status" 200 "agent shadowed: server status -> 200 (no deadlock, no 502)"
    assert_contains "$body" "FAKESYSTEMWG" "agent shadowed: server status comes from the real wg binary"
    out="$(timeout 15 node "$ROOT/tests/agent_http.js" "$port" GET /api/v1/server/show "$token" "$dev_idt")"; split "$out"
    assert_exit "$status" 200 "agent shadowed: server show -> 200"
    assert_contains "$body" "10.66.66.1" "agent shadowed: server show has the server IP"
    out="$(timeout 15 node "$ROOT/tests/agent_http.js" "$port" GET /api/v1/clients "$token" "$mgr_idt")"; split "$out"
    assert_exit "$status" 200 "agent shadowed: clients list -> 200 (dump path works)"
    assert_contains "$body" "shadowpeer" "agent shadowed: clients list has the managed client"
    assert_contains "$body" '"connected":true' "agent shadowed: dump handshake marks the client connected"
    assert_contains "$body" '"transfer_rx":5336789' "agent shadowed: dump transfer_rx merged"
    assert_contains "$body" '198.51.100.7:51820' "agent shadowed: dump endpoint merged"
    stop_agent
    teardown_env
}

test_permissions_model() {
    if ! command -v node >/dev/null 2>&1; then fail "permissions model: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "permissions model: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\n' >> "$BASE/installer.conf"
    local port=51899
    local token out status body op_id op_idt super_id super_idt
    local agent_pid=""

    api() { node "$ROOT/tests/agent_http.js" "$port" "$1" "$2" "${3:-}" "${4:-}" "${5:-}"; }
    sign() { node "$ROOT/tests/agent_identity.js" "$BASE/agent-identity-secret" "$1" "$2" "$3" "${4:-}"; }
    split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | tail -n +2)"
    }
    start_agent() {
        WG_AGENT_CLI="$ROOT/bin/wireguard" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_agent() {
        if [[ -n "${agent_pid:-}" ]]; then
            kill "$agent_pid" 2>/dev/null || true
            wait "$agent_pid" 2>/dev/null || true
            agent_pid=""
        fi
    }

    # Wildcard: pure-function check on the shared matrix. `*`
    # grants a permission that did not exist when the role was
    # created; a concrete permission grants nothing else.
    # (cd $ROOT: `node -e` resolves the nearest parent
    # package.json from the CWD; from an unreadable home dir
    # Node 24 dies with ERR_INVALID_PACKAGE_CONFIG before
    # running anything. The require target is absolute, so the
    # cd only moves the lookup to the repo root.)
    out="$(cd "$ROOT" && node -e "const {hasPermission}=require('$ROOT/agent/lib/permissions'); console.log(hasPermission(['*'],'future:thing')?'yes':'no'); console.log(hasPermission(['server:restart'],'server:stop')?'yes':'no'); console.log(hasPermission(['server:restart'],'server:restart')?'yes':'no');")"
    assert_contains "$out" "yes" "permissions: wildcard grants an invented permission"
    assert_contains "$(printf '%s' "$out" | sed -n '2p')" "no" "permissions: server:restart does not grant server:stop"
    assert_contains "$(printf '%s' "$out" | sed -n '3p')" "yes" "permissions: server:restart grants server:restart"

    # Retired role names are dead: they cannot be created, and no
    # permission row mentions them.
    out="$(wg_cli user create ghost --role admin --password 'GhostPass123' --email 'ghost@example.com' 2>&1)"; local rc=$?
    assert_contains "$out" "Unknown role" "permissions: creating a user with role admin fails"
    [[ "$rc" != "0" ]] && pass "permissions: role admin exits non-zero" || fail "permissions: role admin exits non-zero"
    out="$(wg_cli user create ghost --role viewer --password 'GhostPass123' --email 'ghost@example.com' 2>&1)"; rc=$?
    assert_contains "$out" "Unknown role" "permissions: creating a user with role viewer fails"
    [[ "$rc" != "0" ]] && pass "permissions: role viewer exits non-zero" || fail "permissions: role viewer exits non-zero"
    out="$(sqlite3 "$BASE/users.db" "SELECT COUNT(*) FROM role_permissions WHERE role IN ('admin','viewer');")"
    assert_exit "$out" 0 "permissions: no permission rows for admin/viewer"
    out="$(sqlite3 "$BASE/users.db" "SELECT name FROM roles ORDER BY name;")"
    assert_contains "$out" "developer" "permissions: roles table has developer"
    assert_contains "$out" "manager" "permissions: roles table has manager"
    assert_contains "$out" "user" "permissions: roles table has user"
    out="$(sqlite3 "$BASE/users.db" "SELECT COUNT(*) FROM roles WHERE name = 'admin';")"
    assert_exit "$out" 0 "permissions: roles table has no admin"

    # Custom role as data: only server:restart, nothing else.
    token="$(wg_cli agent token-create 2>/dev/null | tail -n 1)"
    ensure_superadmin
    out="$(wg_cli user create-role operator --permissions server:restart --description 'Restart only' 2>&1)"
    assert_contains "$out" "Role created: operator" "permissions: custom role operator created"
    out="$(wg_cli user create-role operator --permissions server:restart 2>&1)"; rc=$?
    assert_contains "$out" "Role already exists" "permissions: duplicate role rejected"
    out="$(wg_cli user create-role bad --permissions nope:thing 2>&1)"; rc=$?
    assert_contains "$out" "Unknown permission" "permissions: unknown permission rejected for a role"
    out="$(wg_cli user list-roles 2>&1)"
    assert_contains "$out" "operator" "permissions: list-roles shows the custom role"
    wg_cli user create op --role operator --password 'OpPass123' --email 'op@example.com' >/dev/null 2>&1
    # E-mail via the CLI: set, duplicate and invalid rejected.
    # An empty e-mail can never clear the address any more.
    out="$(wg_cli user set-email op op@example.com 2>&1)"
    assert_contains "$out" "op@example.com" "permissions: set-email stores the address"
    out="$(wg_cli user create mail --role user --password 'MailPass123' --email 'op@example.com' 2>&1)"; rc=$?
    assert_contains "$out" "already in use" "permissions: duplicate e-mail rejected"
    out="$(wg_cli user set-email op '' 2>&1)"; rc=$?
    assert_contains "$out" "E-mail address is required" "permissions: empty e-mail cannot clear the address"
    [[ "$rc" != "0" ]] && pass "permissions: clearing the e-mail exits non-zero" || fail "permissions: clearing the e-mail exits non-zero"
    out="$(wg_cli user set-email op not-an-email 2>&1)"; rc=$?
    assert_contains "$out" "Invalid e-mail" "permissions: invalid e-mail rejected"
    out="$(wg_cli user list 2>&1)"
    assert_contains "$out" "op@example.com" "permissions: user list shows the e-mail"

    super_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='superadmin';")"
    op_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='op';")"
    super_idt="$(sign "$super_id" superadmin superadmin)"
    op_idt="$(sign "$op_id" op operator)"
    if ! start_agent; then fail "permissions: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi
    # Change the superadmin password first: the initial-password
    # gate would block every other call with the superadmin token.
    sleep 1
    out="$(api POST /api/v1/auth/change-password "$token" "$super_idt" '{"current_password":"'"$SUPER_PASS"'","new_password":"NewSuperPass1"}')"; split "$out"
    assert_exit "$status" 200 "permissions: superadmin changes initial password (200)"
    super_idt="$(sign "$super_id" superadmin superadmin)"
    # The custom role restarts the server — and nothing else.
    out="$(api POST /api/v1/server/restart "$token" "$op_idt" '{"confirm":"YES"}')"; split "$out"
    assert_exit "$status" 200 "permissions: custom role restarts the server (200)"
    out="$(api POST /api/v1/server/stop "$token" "$op_idt" '{}')"; split "$out"
    assert_exit "$status" 403 "permissions: custom role may not stop the server (403)"
    out="$(api POST /api/v1/users "$token" "$op_idt" '{"username":"x","role":"user","password":"Xpass1234"}')"; split "$out"
    assert_exit "$status" 403 "permissions: custom role may not create users (403)"
    out="$(api GET /api/v1/clients "$token" "$op_idt")"; split "$out"
    assert_exit "$status" 403 "permissions: custom role may not list clients (403)"
    out="$(api GET /api/v1/dashboard "$token" "$op_idt")"; split "$out"
    assert_exit "$status" 403 "permissions: custom role may not read the dashboard (403)"
    # A role change takes effect immediately: the same user, now a
    # manager, can suddenly list users — no new login, no code.
    out="$(wg_cli user set-role op --role manager 2>&1)"
    assert_contains "$out" "role: manager" "permissions: role change via CLI"
    out="$(api GET /api/v1/users "$token" "$op_idt")"; split "$out"
    assert_exit "$status" 200 "permissions: role change takes effect immediately (200)"
    out="$(api POST /api/v1/server/restart "$token" "$op_idt" '{"confirm":"YES"}')"; split "$out"
    assert_exit "$status" 403 "permissions: ex-operator may no longer restart (403)"

    stop_agent
    teardown_env
}

# test_gui_toggle: `wireguard gui on/off` toggles the agent service state
# (mocked systemctl tracks enabled/active), user management is
# refused while the GUI is off, and token-create also creates the
# identity secret.
test_gui_toggle() {
    setup_env
    printf 'GUI_ENABLED=no\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\n' >> "$BASE/installer.conf"
    local out
    out="$(wg_cli gui status 2>&1)"
    assert_contains "$out" "GUI enabled:   no" "gui: status reports GUI off"
    assert_contains "$out" "inactive (disabled)" "gui: agent service inactive+disabled when GUI off"
    out="$(wg_cli user create alice --role user 2>&1)"; local rc=$?
    assert_exit "$rc" 1 "gui: user create refused when GUI off"
    assert_contains "$out" "requires the web GUI" "gui: user create error names the GUI"
    out="$(wg_cli gui on 2>&1)"; rc=$?
    assert_exit "$rc" 0 "gui: gui on succeeds"
    assert_contains "$(cat "$MOCK_STATE/systemctl-state-wireguard-agent")" "enabled active" "gui: gui on enables+starts the agent service"
    assert_contains "$(cat "$BASE/installer.conf")" "GUI_ENABLED=yes" "gui: gui on records GUI_ENABLED=yes"
    assert_file "$BASE/agent-token.hash" "gui: gui on creates the agent token"
    assert_file "$BASE/agent-identity-secret" "gui: gui on creates the identity secret"
    assert_contains "$(stat -c %a "$BASE/agent-token.hash")" "600" "gui: token hash is mode 600"
    assert_contains "$(stat -c %a "$BASE/agent-identity-secret")" "600" "gui: identity secret is mode 600"
    out="$(wg_cli agent status 2>&1)"
    assert_contains "$out" "Identity secret: present" "gui: agent status reports the identity secret"
    out="$(wg_cli agent token-create 2>&1)"; rc=$?
    assert_exit "$rc" 1 "gui: token-create refuses when a token exists"
    out="$(wg_cli agent identity-secret-rotate 2>&1)"; rc=$?
    assert_exit "$rc" 0 "gui: identity-secret-rotate succeeds"
    out="$(wg_cli gui off 2>&1)"; rc=$?
    assert_exit "$rc" 0 "gui: gui off succeeds"
    assert_contains "$(cat "$MOCK_STATE/systemctl-state-wireguard-agent")" "disabled inactive" "gui: gui off disables+stops the agent service"
    assert_contains "$(cat "$BASE/installer.conf")" "GUI_ENABLED=no" "gui: gui off records GUI_ENABLED=no"
    teardown_env
}

# test_installer_dry_run_gui: the installer ALWAYS installs the
# agent files, and records the intended service state (enabled with
# GUI on, disabled with GUI off) in .dry-run/agent-service.
test_installer_dry_run_gui() {
    local tmp install_base out
    tmp="$(mktemp -d)"
    install_base="$tmp/install"
    export WG_INSTALL_DRY_RUN=1 WG_INSTALL_GUI=yes
    export WG_INSTALL_IF=wg0 WG_INSTALL_CIDR=10.66.66.0/24
    export WG_INSTALL_SERVER_IP=10.66.66.1 WG_INSTALL_PORT=51820
    export WG_INSTALL_ENDPOINT=203.0.113.10:51820 WG_INSTALL_DNS=1.1.1.1
    export WG_INSTALL_FORWARDING=yes WG_INSTALL_BASE="$install_base"
    export PATH="$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(bash "$ROOT/install.sh" 2>&1)"
    assert_contains "$out" "Installation complete." "installer gui on: dry run completes"
    assert_contains "$(cat "$install_base/.dry-run/agent-service")" "enabled" "installer gui on: agent service enabled"
    assert_file "$install_base/.dry-run/agent/server.js" "installer gui on: agent files installed"
    assert_file "$install_base/.dry-run/agent/lib/identity.js" "installer gui on: identity module installed"
    assert_file "$install_base/.dry-run/wireguard-agent.service" "installer gui on: unit installed"
    assert_file "$install_base/.dry-run/web/server/server.js" "installer gui on: web GUI backend installed"
    assert_file "$install_base/.dry-run/web/backend-deps" "installer gui on: backend deps recorded"
    assert_contains "$(cat "$install_base/.dry-run/web/backend-deps")" "npm-ci" "installer gui on: backend deps use npm ci"
    assert_file "$install_base/.dry-run/wireguard-gui.service" "installer gui on: web GUI unit installed"
    assert_contains "$(cat "$install_base/.dry-run/web-service")" "enabled" "installer gui on: web GUI service enabled"
    assert_contains "$(cat "$install_base/installer.conf")" "GUI_ENABLED=yes" "installer gui on: GUI_ENABLED=yes recorded"
    rm -rf "$tmp"
    tmp="$(mktemp -d)"
    install_base="$tmp/install"
    export WG_INSTALL_BASE="$install_base" WG_INSTALL_GUI=no
    out="$(bash "$ROOT/install.sh" 2>&1)"
    assert_contains "$out" "Installation complete." "installer gui off: dry run completes"
    assert_contains "$(cat "$install_base/.dry-run/agent-service")" "disabled" "installer gui off: agent service disabled"
    assert_file "$install_base/.dry-run/agent/server.js" "installer gui off: agent files still installed"
    assert_file "$install_base/.dry-run/web/server/server.js" "installer gui off: web GUI backend still installed"
    assert_file "$install_base/.dry-run/web/backend-deps" "installer gui off: backend deps recorded"
    assert_contains "$(cat "$install_base/.dry-run/web/backend-deps")" "npm-ci" "installer gui off: backend deps use npm ci"
    assert_contains "$(cat "$install_base/.dry-run/web-service")" "disabled" "installer gui off: web GUI service disabled"
    assert_contains "$(cat "$install_base/installer.conf")" "GUI_ENABLED=no" "installer gui off: GUI_ENABLED=no recorded"
    rm -rf "$tmp"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_GUI WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE
    export PATH="$ORIGINAL_PATH"
}

# test_installer_adopts_existing_peers: install.sh must NEVER
# overwrite a wg0.conf that already has peers — rewriting it would
# delete every peer and kill all running tunnels. Instead of
# aborting it ADOPTS the existing config: it installs the
# CLI/agent/GUI on top of it (installer.conf is created from the
# values parsed from wg0.conf), wg0.conf stays byte-identical,
# wg-quick is never restarted, and the next step printed is
# `wireguard migrate` (the subcommand adopts the peers into
# management). Steps [1/2] + [2/2] are printed.
test_installer_adopts_existing_peers() {
    local tmp install_base out rc before after
    tmp="$(mktemp -d)"
    install_base="$tmp/install"
    mkdir -p "$install_base"
    cat > "$install_base/wg0.conf" <<'EOF'
[Interface]
PrivateKey = MOCKSERVERPRIVATEKEYXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX=
Address = 10.66.66.1/24
ListenPort = 51820

[Peer]
# Samsung Galaxy S22
PublicKey = MOCKPEERPUBLICKEYXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX=
AllowedIPs = 10.66.66.2/32

[Peer]
# Laptop
PublicKey = MOCKPEERPUBLICKEYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYY=
AllowedIPs = 10.66.66.3/32
EOF
    before="$(sha256sum "$install_base/wg0.conf" | cut -d' ' -f1)"
    export WG_INSTALL_DRY_RUN=1
    export WG_INSTALL_IF=wg0 WG_INSTALL_CIDR=10.66.66.0/24
    export WG_INSTALL_SERVER_IP=10.66.66.1 WG_INSTALL_PORT=51820
    export WG_INSTALL_ENDPOINT=203.0.113.10:51820 WG_INSTALL_DNS=1.1.1.1
    export WG_INSTALL_FORWARDING=yes WG_INSTALL_BASE="$install_base"
    export PATH="$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(bash "$ROOT/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 0 "installer adopt: installs on top of existing peers (exit 0)"
    assert_contains "$out" "Adopting the existing WireGuard configuration" "installer adopt: adopt step is shown"
    assert_contains "$out" "[1/2] Adopting the existing WireGuard configuration..." "installer adopt: step [1/2] shown"
    assert_contains "$out" "[2/2] Installing CLI, agent and web GUI..." "installer adopt: step [2/2] shown"
    assert_contains "$out" "Installation complete." "installer adopt: installation completes"
    assert_contains "$out" "wireguard migrate" "installer adopt: next step is wireguard migrate"
    assert_contains "$out" "wireguard migrate --dry-run" "installer adopt: next step mentions the dry-run preview"
    assert_not_contains "$out" "will not overwrite" "installer adopt: no abort message"
    assert_not_contains "$out" "Migrate it first" "installer adopt: no migrate-first hint"
    assert_not_contains "$out" "scripts/migrate.sh" "installer adopt: no standalone migrate script reference"
    after="$(sha256sum "$install_base/wg0.conf" | cut -d' ' -f1)"
    [[ "$before" == "$after" ]] && pass "installer adopt: wg0.conf byte-identical after adopt" || fail "installer adopt: wg0.conf changed after adopt"
    assert_file "$install_base/installer.conf" "installer adopt: installer.conf written from the detected values"
    assert_contains "$(cat "$install_base/installer.conf")" "SERVER_IP=10.66.66.1" "installer adopt: server IP parsed from wg0.conf"
    assert_contains "$(cat "$install_base/installer.conf")" "NETWORK_CIDR=10.66.66.0/24" "installer adopt: network parsed from wg0.conf"
    assert_contains "$(cat "$install_base/installer.conf")" "LISTEN_PORT=51820" "installer adopt: listen port parsed from wg0.conf"
    assert_contains "$(cat "$install_base/installer.conf")" "ENDPOINT=203.0.113.10:51820" "installer adopt: endpoint recorded"
    assert_file "$install_base/.dry-run/wireguard" "installer adopt: CLI installed (dry run)"
    rm -rf "$tmp"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE
    export PATH="$ORIGINAL_PATH"
}

# test_installer_empty_and_interface_only_proceed: a missing, empty
# or interface-only wg0.conf is safe to install over. An
# interface-only config keeps its PrivateKey, and a fresh install
# writes the server address with the CIDR prefix (/24), not /32.
test_installer_empty_and_interface_only_proceed() {
    local tmp install_base out rc
    tmp="$(mktemp -d)"
    install_base="$tmp/install"
    mkdir -p "$install_base"
    : > "$install_base/wg0.conf"
    export WG_INSTALL_DRY_RUN=1
    export WG_INSTALL_IF=wg0 WG_INSTALL_CIDR=10.66.66.0/24
    export WG_INSTALL_SERVER_IP=10.66.66.1 WG_INSTALL_PORT=51820
    export WG_INSTALL_ENDPOINT=203.0.113.10:51820 WG_INSTALL_DNS=1.1.1.1
    export WG_INSTALL_FORWARDING=yes WG_INSTALL_BASE="$install_base"
    export PATH="$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(bash "$ROOT/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 0 "installer guard: empty wg0.conf proceeds (exit 0)"
    assert_contains "$out" "Installation complete." "installer guard: empty wg0.conf completes"
    assert_contains "$(cat "$install_base/wg0.conf")" "Address = 10.66.66.1/24" "installer: fresh install writes address with /24 prefix"
    assert_not_contains "$(cat "$install_base/wg0.conf")" "Address = 10.66.66.1/32" "installer: fresh install does not write /32 address"
    rm -rf "$tmp"
    tmp="$(mktemp -d)"
    install_base="$tmp/install"
    mkdir -p "$install_base"
    cat > "$install_base/wg0.conf" <<'EOF'
[Interface]
PrivateKey = KEEPMYKEYXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX=
Address = 10.66.66.1/24
ListenPort = 51820
EOF
    export WG_INSTALL_BASE="$install_base"
    out="$(bash "$ROOT/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 0 "installer guard: interface-only wg0.conf proceeds (exit 0)"
    assert_contains "$out" "Installation complete." "installer guard: interface-only wg0.conf completes"
    assert_contains "$(cat "$install_base/wg0.conf")" "PrivateKey = KEEPMYKEYXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX=" "installer: interface-only config keeps its PrivateKey"
    assert_contains "$(cat "$install_base/wg0.conf")" "Address = 10.66.66.1/24" "installer: interface-only config keeps /24 address"
    rm -rf "$tmp"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE
    export PATH="$ORIGINAL_PATH"
}

# test_installer_remote_bootstrap_adopts: install.sh without a repo
# next to it (the piped one-liner case) downloads the repo tarball
# and runs the real installer from it — and an existing config with
# peers is ADOPTED (installed on top of, never overwritten) instead
# of aborting. The download uses a local file:// tarball, no GitHub
# access in tests. The extracted tree lands in
# ./wireguard-installer below the directory the one-liner runs in
# (here a fresh temp dir), never under /tmp.
test_installer_remote_bootstrap_adopts() {
    local tmp install_base out rc before after tarball lone cwd
    tmp="$(mktemp -d)"
    install_base="$tmp/install"
    cwd="$tmp/cwd"
    mkdir -p "$install_base" "$cwd"
    cat > "$install_base/wg0.conf" <<'EOF'
[Interface]
PrivateKey = MOCKSERVERPRIVATEKEYXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX=
Address = 10.66.66.1/24
ListenPort = 51820

[Peer]
# Laptop
PublicKey = MOCKPEERPUBLICKEYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYY=
AllowedIPs = 10.66.66.3/32
EOF
    before="$(sha256sum "$install_base/wg0.conf" | cut -d' ' -f1)"
    # A tarball of the current tree (no .git, no node_modules).
    tarball="$tmp/repo.tar.gz"
    tar -czf "$tarball" --exclude=.git --exclude=node_modules -C "$ROOT" . \
        || { fail "installer remote: could not build test tarball"; rm -rf "$tmp"; return 0; }
    # install.sh alone, no repo beside it.
    lone="$tmp/lone"
    mkdir -p "$lone"
    cp "$ROOT/install.sh" "$lone/install.sh"
    # curl shim: fake IP detection, real curl for the file:// download.
    mkdir -p "$tmp/bin"
    cat > "$tmp/bin/curl" <<'EOF'
#!/usr/bin/env bash
if [[ "$*" == *"api.ipify.org"* ]]; then printf '203.0.113.10'; exit 0; fi
exec /usr/bin/curl "$@"
EOF
    chmod +x "$tmp/bin/curl"
    export WG_INSTALL_DRY_RUN=1
    export WG_INSTALL_IF=wg0 WG_INSTALL_CIDR=10.66.66.0/24
    export WG_INSTALL_SERVER_IP=10.66.66.1 WG_INSTALL_PORT=51820
    export WG_INSTALL_ENDPOINT=203.0.113.10:51820 WG_INSTALL_DNS=1.1.1.1
    export WG_INSTALL_FORWARDING=yes WG_INSTALL_BASE="$install_base"
    export WG_INSTALL_ARCHIVE_URL="file://$tarball"
    export WG_LOCK_FILE="$tmp/wg.lock"
    export PATH="$tmp/bin:$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(cd "$cwd" && bash "$lone/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 0 "installer remote: adopts existing peers after tarball download (exit 0)"
    assert_contains "$out" "Downloading wireguard-installer from GitHub" "installer remote: bootstrap downloads the tarball"
    assert_contains "$out" "Adopting the existing WireGuard configuration" "installer remote: existing config is adopted, not aborted"
    assert_contains "$out" "Installation complete." "installer remote: installation completes after adopt"
    assert_contains "$out" "wireguard migrate" "installer remote: next step is wireguard migrate"
    assert_not_contains "$out" "scripts/migrate.sh" "installer remote: no standalone migrate script reference"
    assert_not_contains "$out" "will not overwrite" "installer remote: no abort message"
    # The downloaded tree stays in $CWD/wireguard-installer — and
    # it carries the migrate subcommand (lib/migrate.sh), not the
    # deleted standalone script.
    kept="$(ls -d "$cwd/wireguard-installer" 2>/dev/null)"
    assert_file "$kept/lib/migrate.sh" "installer remote: kept tree has lib/migrate.sh"
    assert_file "$kept/bin/wireguard" "installer remote: kept tree has bin/wireguard"
    assert_no_file "$kept/scripts/migrate.sh" "installer remote: kept tree has no standalone migrate.sh"
    assert_file "$kept/.wireguard-installer-downloaded" "installer remote: kept tree carries the download marker"
    [[ "$kept" == "$cwd/wireguard-installer" ]] && pass "installer remote: kept tree is \$CWD/wireguard-installer" || fail "installer remote: kept tree is \$CWD/wireguard-installer (got: $kept)"
    export PATH="$ROOT/tests/mocks:$ORIGINAL_PATH"
    if WG_SKIP_ROOT_CHECK=1 bash "$kept/bin/wireguard" migrate --base "$install_base" --dry-run >/dev/null 2>&1; then
        pass "installer remote: wireguard migrate --dry-run runs from the kept tree"
    else
        fail "installer remote: wireguard migrate --dry-run runs from the kept tree"
    fi
    after="$(sha256sum "$install_base/wg0.conf" | cut -d' ' -f1)"
    [[ "$before" == "$after" ]] && pass "installer remote: wg0.conf byte-identical after adopt" || fail "installer remote: wg0.conf changed after adopt"
    assert_file "$install_base/installer.conf" "installer remote: installer.conf written"
    rm -rf "$tmp"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE WG_INSTALL_ARCHIVE_URL WG_LOCK_FILE
    export PATH="$ORIGINAL_PATH"
}

# test_installer_remote_rerun_existing_dir: re-running the one-liner
# in a directory that already has a ./wireguard-installer from a
# previous download (recognised by the marker) replaces it with a
# fresh copy and proceeds; a directory of that name WITHOUT the
# marker aborts with a clear error and is left untouched.
# The runs adopt the existing-peers config (no abort anymore);
# the first run adopts it, the second run finds installer.conf
# from the first run and takes the adopted-install path.
test_installer_remote_rerun_existing_dir() {
    local tmp install_base out rc before after tarball lone cwd
    tmp="$(mktemp -d)"
    install_base="$tmp/install"
    cwd="$tmp/cwd"
    mkdir -p "$install_base" "$cwd"
    cat > "$install_base/wg0.conf" <<'EOF'
[Interface]
PrivateKey = MOCKSERVERPRIVATEKEYXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX=
Address = 10.66.66.1/24
ListenPort = 51820

[Peer]
# Laptop
PublicKey = MOCKPEERPUBLICKEYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYY=
AllowedIPs = 10.66.66.3/32
EOF
    before="$(sha256sum "$install_base/wg0.conf" | cut -d' ' -f1)"
    tarball="$tmp/repo.tar.gz"
    tar -czf "$tarball" --exclude=.git --exclude=node_modules -C "$ROOT" . \
        || { fail "installer remote rerun: could not build test tarball"; rm -rf "$tmp"; return 0; }
    lone="$tmp/lone"
    mkdir -p "$lone"
    cp "$ROOT/install.sh" "$lone/install.sh"
    mkdir -p "$tmp/bin"
    cat > "$tmp/bin/curl" <<'EOF'
#!/usr/bin/env bash
if [[ "$*" == *"api.ipify.org"* ]]; then printf '203.0.113.10'; exit 0; fi
exec /usr/bin/curl "$@"
EOF
    chmod +x "$tmp/bin/curl"
    export WG_INSTALL_DRY_RUN=1
    export WG_INSTALL_IF=wg0 WG_INSTALL_CIDR=10.66.66.0/24
    export WG_INSTALL_SERVER_IP=10.66.66.1 WG_INSTALL_PORT=51820
    export WG_INSTALL_ENDPOINT=203.0.113.10:51820 WG_INSTALL_DNS=1.1.1.1
    export WG_INSTALL_FORWARDING=yes WG_INSTALL_BASE="$install_base"
    export WG_INSTALL_ARCHIVE_URL="file://$tarball"
    export PATH="$tmp/bin:$ROOT/tests/mocks:$ORIGINAL_PATH"
    # First run: adopts the existing config, tree lands in $cwd.
    out="$(cd "$cwd" && bash "$lone/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 0 "installer remote rerun: first run adopts and completes (exit 0)"
    assert_contains "$out" "Adopting the existing WireGuard configuration" "installer remote rerun: first run adopts the existing config"
    assert_contains "$out" "Installation complete." "installer remote rerun: first run completes"
    assert_file "$cwd/wireguard-installer/.wireguard-installer-downloaded" "installer remote rerun: first run writes the download marker"
    assert_file "$install_base/installer.conf" "installer remote rerun: first run writes installer.conf"
    # Second run: our own previous download is replaced, and the
    # run finds installer.conf from the first run (adopted install).
    out="$(cd "$cwd" && bash "$lone/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 0 "installer remote rerun: second run completes (exit 0)"
    assert_contains "$out" "Downloading wireguard-installer from GitHub" "installer remote rerun: second run re-downloads the tree"
    assert_contains "$out" "Adopted installation detected" "installer remote rerun: second run takes the adopted-install path"
    assert_contains "$out" "Installation complete." "installer remote rerun: second run completes"
    assert_file "$cwd/wireguard-installer/.wireguard-installer-downloaded" "installer remote rerun: marker still there after re-extract"
    # A directory of the same name WITHOUT the marker is never touched.
    rm -f "$cwd/wireguard-installer/.wireguard-installer-downloaded"
    touch "$cwd/wireguard-installer/DO_NOT_DELETE"
    out="$(cd "$cwd" && bash "$lone/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 1 "installer remote rerun: foreign directory aborts (exit 1)"
    assert_contains "$out" "already exists" "installer remote rerun: foreign directory error names the directory"
    assert_contains "$out" "$cwd/wireguard-installer" "installer remote rerun: foreign directory error shows the path"
    assert_not_contains "$out" "Downloading wireguard-installer" "installer remote rerun: foreign directory aborts before downloading"
    assert_file "$cwd/wireguard-installer/DO_NOT_DELETE" "installer remote rerun: foreign directory left untouched"
    assert_no_file "$cwd/wireguard-installer/.wireguard-installer-downloaded" "installer remote rerun: no marker written into the foreign directory"
    after="$(sha256sum "$install_base/wg0.conf" | cut -d' ' -f1)"
    [[ "$before" == "$after" ]] && pass "installer remote rerun: wg0.conf byte-identical" || fail "installer remote rerun: wg0.conf changed"
    rm -rf "$tmp"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE WG_INSTALL_ARCHIVE_URL
    export PATH="$ORIGINAL_PATH"
}

# test_installer_remote_cwd_not_writable: when the directory the
# one-liner runs in is not writable, install.sh aborts with a clear
# error before downloading anything. Root can write anywhere, so
# this only runs as a non-root user (the CI shape).
test_installer_remote_cwd_not_writable() {
    if [[ "$EUID" -eq 0 ]]; then
        printf '[SKIP] installer remote CWD-writable test needs a non-root user\n'
        return 0
    fi
    local tmp out rc tarball lone readonly_dir
    tmp="$(mktemp -d)"
    readonly_dir="$tmp/readonly"
    mkdir -p "$readonly_dir"
    chmod 555 "$readonly_dir"
    tarball="$tmp/repo.tar.gz"
    tar -czf "$tarball" --exclude=.git --exclude=node_modules -C "$ROOT" . \
        || { fail "installer remote readonly: could not build test tarball"; chmod 755 "$readonly_dir"; rm -rf "$tmp"; return 0; }
    lone="$tmp/lone"
    mkdir -p "$lone"
    cp "$ROOT/install.sh" "$lone/install.sh"
    export WG_INSTALL_DRY_RUN=1
    export WG_INSTALL_ARCHIVE_URL="file://$tarball"
    export PATH="$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(cd "$readonly_dir" && bash "$lone/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 1 "installer remote readonly: aborts when CWD is not writable (exit 1)"
    assert_contains "$out" "not writable" "installer remote readonly: error says the directory is not writable"
    assert_contains "$out" "$readonly_dir" "installer remote readonly: error names the directory"
    assert_not_contains "$out" "Downloading wireguard-installer" "installer remote readonly: aborts before downloading"
    assert_no_file "$readonly_dir/wireguard-installer" "installer remote readonly: no tree created"
    chmod 755 "$readonly_dir"
    rm -rf "$tmp"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_ARCHIVE_URL
    export PATH="$ORIGINAL_PATH"
}

# --- migrate.sh remote bootstrap + preview flow (Task 5) ---------------------

# test_migrate_interactive_preview_default_no: local run under a
# pty on the real v1 fixture (both peers auto-adopted, so no
# adoption prompts): Enter at the one confirmation (default NO)
# cancels and changes nothing; answering y migrates for real.
# The migration runs as the `wireguard migrate` subcommand now
# (no standalone script), in numbered steps.
test_migrate_interactive_preview_default_no() {
    if ! command -v script >/dev/null 2>&1; then
        printf '[SKIP] `script` not installed (not counted as pass/fail)\n'
        return 0
    fi
    setup_v1_env
    local before out rc
    before="$(cat "$BASE/wg0.conf")"
    out="$(printf '\n' | timeout 60 script -qec "bash $ROOT/bin/wireguard migrate --base $BASE" /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 0 "migrate interactive: empty answer exits 0 (cancel, not error)"
    assert_contains "$out" "[1/6] Parsing the existing WireGuard configuration..." "migrate interactive: step [1/6] shown"
    assert_contains "$out" "[2/6] Migration preview and confirmation..." "migrate interactive: step [2/6] shown"
    assert_contains "$out" "Migration preview (nothing has been changed yet)" "migrate interactive: preview runs first"
    assert_contains "$out" "Migrate for real? [y/N]:" "migrate interactive: confirmation prompt is visible"
    assert_contains "$out" "Migration cancelled; nothing was changed." "migrate interactive: default NO cancels"
    assert_no_file "$BASE/installer.conf" "migrate interactive: cancelled run writes no installer.conf"
    if [[ "$(cat "$BASE/wg0.conf")" == "$before" ]]; then pass "migrate interactive: cancelled run leaves wg0.conf unchanged"; else fail "migrate interactive: cancelled run leaves wg0.conf unchanged"; fi
    out="$(printf 'y\n' | timeout 60 script -qec "bash $ROOT/bin/wireguard migrate --base $BASE" /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 0 "migrate interactive: y migrates (exit 0)"
    assert_contains "$out" "Migration complete" "migrate interactive: y runs the real migrate"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Client: android-s22" "migrate interactive: y adopts android-s22"
    teardown_env
}

# test_installer_adopted_install: the adopted-install path end to
# end — migrate first (standalone), then install.sh on the adopted
# base: no peer guard, no fresh wg0.conf rewrite, the CLI installs
# on top and the markers survive.
test_installer_adopted_install() {
    setup_v1_env
    local out rc
    out="$(migrate_cmd 2>&1)"; rc=$?
    assert_exit "$rc" 0 "adopted install: migrate exits 0"
    assert_file "$BASE/installer.conf" "adopted install: migrate wrote installer.conf"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Client: android-s22" "adopted install: migrate adopted android-s22"
    export WG_INSTALL_DRY_RUN=1
    export WG_INSTALL_BASE="$BASE"
    out="$(bash "$ROOT/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 0 "adopted install: install.sh completes on the adopted base (exit 0)"
    assert_contains "$out" "Installation complete." "adopted install: installation completes"
    assert_not_contains "$out" "Existing WireGuard configuration with peers detected" "adopted install: peer guard does not fire"
    assert_not_contains "$out" "already installed" "adopted install: no reinstall refusal (no CLI installed yet)"
    assert_file "$BASE/.dry-run/wireguard" "adopted install: CLI installed (dry run)"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Client: android-s22" "adopted install: wg0.conf markers survive the install"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Client: laptop" "adopted install: laptop marker survives the install"
    assert_contains "$(cat "$BASE/installer.conf")" "GUI_ENABLED=no" "adopted install: GUI choice recorded"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_BASE
    teardown_env
}


# test_installer_local_no_download: run from a local clone, the
# installer must not attempt any download — a curl stub that fails
# loudly proves it.
test_installer_local_no_download() {
    local tmp install_base out rc
    tmp="$(mktemp -d)"
    install_base="$tmp/install"
    mkdir -p "$tmp/bin"
    # curl stub: public-IP detection is allowed (fake answer), any
    # other call — i.e. a tarball download — is recorded and fails.
    export CURL_MARKER="$tmp/curl-called"
    cat > "$tmp/bin/curl" <<'EOF'
#!/usr/bin/env bash
if [[ "$*" == *"api.ipify.org"* ]]; then printf '203.0.113.10'; exit 0; fi
echo "download attempted: $*" > "$CURL_MARKER"
exit 1
EOF
    chmod +x "$tmp/bin/curl"
    export WG_INSTALL_DRY_RUN=1
    export WG_INSTALL_IF=wg0 WG_INSTALL_CIDR=10.66.66.0/24
    export WG_INSTALL_SERVER_IP=10.66.66.1 WG_INSTALL_PORT=51820
    export WG_INSTALL_ENDPOINT=203.0.113.10:51820 WG_INSTALL_DNS=1.1.1.1
    export WG_INSTALL_FORWARDING=yes WG_INSTALL_BASE="$install_base"
    export PATH="$tmp/bin:$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(bash "$ROOT/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 0 "installer local: completes without download (exit 0)"
    assert_contains "$out" "Installation complete." "installer local: dry run completes"
    assert_no_file "$tmp/curl-called" "installer local: no download attempted"
    rm -rf "$tmp"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE CURL_MARKER
    export PATH="$ORIGINAL_PATH"
}

# test_frontend_build: the React app compiles (tsc + vite build)
# and produces a servable dist/index.html with the React root.
test_frontend_build() {
    if ! command -v node >/dev/null 2>&1; then fail "frontend build: node is not installed"; return 0; fi
    if ! command -v npm >/dev/null 2>&1; then fail "frontend build: npm is not installed"; return 0; fi
    if [[ ! -d "$ROOT/web/frontend/node_modules" ]]; then
        (cd "$ROOT/web/frontend" && npm ci --no-audit --no-fund >/dev/null 2>&1) \
            || { fail "frontend build: npm ci failed"; return 0; }
    fi
    (cd "$ROOT/web/frontend" && npm run build >/dev/null 2>&1) \
        || { fail "frontend build: npm run build failed"; return 0; }
    assert_file "$ROOT/web/frontend/dist/index.html" "frontend build: dist/index.html exists"
    assert_contains "$(cat "$ROOT/web/frontend/dist/index.html")" 'id="root"' "frontend build: dist serves the React root"
}

# test_i18n: translation key parity (de/en identical, ru a subset
# with no unknown keys, no empty values) via tests/i18n-check.js.
# test_i18n_init_gate: the GUI must never paint raw translation
# keys on a cold load — main.tsx waits for the i18n init promise
# before the first render (see src/lib/i18n.ts, i18nReady). Also
# pins the default language: English when the user has not
# chosen one (a stored wg-lang choice still wins).
test_i18n_init_gate() {
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/i18n.ts")" "export const i18nReady" "i18n: init promise is exported (i18nReady)"
    assert_contains "$(cat "$ROOT/web/frontend/src/main.tsx")" "i18nReady.then(renderApp, renderApp)" "i18n: first render waits on i18nReady"
    assert_not_contains "$(cat "$ROOT/web/frontend/src/main.tsx")" 'import "./lib/i18n";' "i18n: main.tsx no longer fire-and-forget imports i18n"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/i18n.ts")" 'export const DEFAULT_LANGUAGE: LanguageCode = "en"' "i18n: default language is English"
}

test_i18n() {
    if ! command -v node >/dev/null 2>&1; then fail "i18n: node is not installed"; return 0; fi
    local out
    out="$(node "$ROOT/tests/i18n-check.js" 2>&1)" || { printf '%s\n' "$out"; fail "i18n: parity check failed"; return 0; }
    local count
    count="$(printf '%s' "$out" | grep -c '^\[PASS\]')"
    PASS=$((PASS + count))
    printf '%s\n' "$out" | grep '^\[PASS\]'
}

# test_language_switcher_label: the header language switcher must
# show the language NAME (Deutsch / English / Русский), never the
# raw ISO code ("de"). A bare <SelectValue /> falls back to the raw
# value when the popup is closed (Base UI only registers the
# items' labels while the popup is mounted), so the switcher —
# and the role / SMTP selects with the same defect — resolve the
# label with a render function. The mapping itself is checked
# for real by tests/language-label-check.js.
test_language_switcher_label() {
    if ! command -v node >/dev/null 2>&1; then fail "language-label: node is not installed"; return 0; fi
    local out
    out="$(node "$ROOT/tests/language-label-check.js" 2>&1)" || { printf '%s\n' "$out"; fail "language-label: label check failed"; return 0; }
    local count
    count="$(printf '%s' "$out" | grep -c '^\[PASS\]')"
    PASS=$((PASS + count))
    printf '%s\n' "$out" | grep '^\[PASS\]'
    assert_contains "$(cat "$ROOT/web/frontend/src/components/LanguageSwitcher.tsx")" "languageLabel(value" "language switcher: trigger resolves the label via languageLabel()"
    assert_not_contains "$(cat "$ROOT/web/frontend/src/components/LanguageSwitcher.tsx")" "<SelectValue />" "language switcher: no bare SelectValue left"
    assert_contains "$(cat "$ROOT/web/frontend/src/pages/Users.tsx")" "roleLabel(value" "users: role selects resolve the label via roleLabel()"
    assert_contains "$(cat "$ROOT/web/frontend/src/pages/Settings.tsx")" "smtpSecureLabel(value" "settings: SMTP secure select resolves the label via smtpSecureLabel()"
}

# test_gravatar: the header avatar comes from Gravatar
# (https://www.gravatar.com/avatar/<md5(lowercased, trimmed
# e-mail)>?d=404&s=72) with the initials circle as the onError
# fallback — the placeholder superadmin@local has no Gravatar
# and must never show Gravatar's default silhouette. The MD5
# and URL shape are checked for real by
# tests/gravatar-check.js.
test_gravatar() {
    if ! command -v node >/dev/null 2>&1; then fail "gravatar: node is not installed"; return 0; fi
    local out
    out="$(node "$ROOT/tests/gravatar-check.js" 2>&1)" || { printf '%s\n' "$out"; fail "gravatar: hash/URL check failed"; return 0; }
    local count
    count="$(printf '%s' "$out" | grep -c '^\[PASS\]')"
    PASS=$((PASS + count))
    printf '%s\n' "$out" | grep '^\[PASS\]'
    assert_contains "$(cat "$ROOT/web/frontend/src/components/UserAvatar.tsx")" "gravatarUrl(email)" "avatar: UserAvatar loads the Gravatar image"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/UserAvatar.tsx")" "onError={() => setFailedEmail(email)}" "avatar: image error falls back to the initials circle"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/gravatar.ts")" "?d=404" "avatar: Gravatar URL 404s for unknown addresses (d=404)"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/Layout.tsx")" "<UserAvatar email={accountEmail || user?.email" "layout: header user menu uses the Gravatar avatar (account e-mail, auth fallback)"
    assert_not_contains "$(cat "$ROOT/web/frontend/src/components/Layout.tsx")" "const initials =" "layout: no separate initials avatar left in the header"
}

# test_useragent: the session list parses the browser's
# User-Agent into device/browser/OS (web/server/lib/userAgent.js)
# — dependency-free, best effort: anything unparseable or missing
# renders as unknown and never blocks a login. The parsing itself
# is checked for real by tests/useragent-check.js.
test_useragent() {
    if ! command -v node >/dev/null 2>&1; then fail "useragent: node is not installed"; return 0; fi
    local out
    out="$(node "$ROOT/tests/useragent-check.js" 2>&1)" || { printf '%s\n' "$out"; fail "useragent: parse check failed"; return 0; }
    local count
    count="$(printf '%s' "$out" | grep -c '^\[PASS\]')"
    PASS=$((PASS + count))
    printf '%s\n' "$out" | grep '^\[PASS\]'
    assert_contains "$(cat "$ROOT/web/server/lib/sessions.js")" "parseUserAgent(userAgent)" "sessions: registry parses the User-Agent at record time"
    assert_not_contains "$(cat "$ROOT/web/server/lib/sessions.js")" "user_agent:" "sessions: raw User-Agent is not stored (parsed fields only)"
}

# test_sessions_lib: the GUI session registry
# (web/server/lib/sessions.js) — record, list, touch, re-issue,
# remove, per-user purge, expiry pruning. The token itself must
# never land in the file, only the sha256 of its signature. The
# registry itself is checked for real by tests/sessions-check.js.
test_sessions_lib() {
    if ! command -v node >/dev/null 2>&1; then fail "sessions lib: node is not installed"; return 0; fi
    local out
    out="$(node "$ROOT/tests/sessions-check.js" 2>&1)" || { printf '%s\n' "$out"; fail "sessions lib: registry check failed"; return 0; }
    local count
    count="$(printf '%s' "$out" | grep -c '^\[PASS\]')"
    PASS=$((PASS + count))
    printf '%s\n' "$out" | grep '^\[PASS\]'
    assert_contains "$(cat "$ROOT/web/server/lib/config.js")" "SESSIONS_FILE" "sessions: config derives the registry path"
    assert_contains "$(cat "$ROOT/lib/web.sh")" "_web_ensure_sessions_file" "sessions: installer pre-creates the registry file"
    assert_contains "$(cat "$ROOT/update.sh")" "express-sessions.json" "sessions: update.sh repairs the registry file"
    assert_contains "$(cat "$ROOT/web/server/lib/session.js")" "sid:" "sessions: token payload carries the stable session id"
}

# test_responsive_action_buttons: table row actions show icon
# only on a phone and icon + text on a wider screen (0.2.10,
# Alex 2026-12-10). ONE shared component (ActionButton) carries
# the pattern — never a per-page copy. The label is hidden below
# the sm breakpoint and always present as aria-label + title,
# so an icon-only button stays usable with a screen reader.
test_responsive_action_buttons() {
    local btn="$ROOT/web/frontend/src/components/ActionButton.tsx"
    local users="$ROOT/web/frontend/src/pages/Users.tsx"
    local clients="$ROOT/web/frontend/src/pages/Clients.tsx"
    local list="$ROOT/web/frontend/src/components/SessionList.tsx"
    assert_contains "$(cat "$btn")" 'className="hidden sm:inline"' "action buttons: label hidden below sm, shown from sm up"
    assert_contains "$(cat "$btn")" "aria-label={label}" "action buttons: icon-only state keeps an accessible label"
    assert_contains "$(cat "$btn")" "title={title ?? label}" "action buttons: icon-only state keeps a tooltip"
    assert_contains "$(cat "$users")" "<ActionButton" "users: row actions use the shared ActionButton"
    assert_contains "$(cat "$clients")" "<ActionButton" "clients: row actions use the shared ActionButton"
    assert_contains "$(cat "$list")" "<ActionButton" "sessions: revoke uses the shared ActionButton"
    assert_contains "$(cat "$users")" "PencilIcon" "users: edit role has an icon"
    assert_contains "$(cat "$users")" "KeyIcon" "users: password reset has an icon"
    assert_contains "$(cat "$users")" "TrashIcon" "users: delete has an icon"
    assert_contains "$(cat "$clients")" "EyeIcon" "clients: details has an icon"
    assert_contains "$(cat "$clients")" "TrashIcon" "clients: revoke has an icon"
    if [[ "$(grep -c 'size="xs"' "$users")" == "0" ]]; then pass "users: no bare xs Button left in the row actions"; else fail "users: no bare xs Button left in the row actions"; fi
    if [[ "$(grep -c 'size="xs"' "$clients")" == "0" ]]; then pass "clients: no bare xs Button left in the row actions"; else fail "clients: no bare xs Button left in the row actions"; fi
    if [[ "$(grep -c 'ActionButton' "$users")" -ge "3" ]]; then pass "users: all three row actions use ActionButton"; else fail "users: all three row actions use ActionButton"; fi
}

# test_topbar_account: the topbar holds the menu button, the
# title, the theme toggle and the user menu (0.2.10 — Alex:
# "Topbar ist mir zu voll" — moved the toggle + switcher to
# /account; 0.2.18 puts them back on Alex's order to use the
# TailAdmin layout as-is, as shortcuts for the same
# server-bound preferences — see test_header_tailadmin). The
# login page keeps its own toggles — it has no header.
# (0.2.11: the own sessions moved from /account to the
# dedicated /security page — see test_account_tabs_security.)
# (0.2.16: Account no longer renders the shared LanguageSwitcher
# or the local setMode toggle — language and theme are now
# per-user values stored in users.db and saved through
# api.updatePreferences. The login switcher stays, but only as a
# temporary pre-login choice: persist={false}.)
test_topbar_account() {
    local layout="$ROOT/web/frontend/src/components/Layout.tsx"
    local account="$ROOT/web/frontend/src/pages/Account.tsx"
    local security="$ROOT/web/frontend/src/pages/Security.tsx"
    local login="$ROOT/web/frontend/src/pages/Login.tsx"
    assert_not_contains "$(cat "$layout")" "LanguageSwitcher" "topbar: no shared LanguageSwitcher in the header (the menu uses the server-bound submenu instead)"
    assert_contains "$(cat "$layout")" "cycleTheme" "topbar: header theme toggle exists (0.2.18)"
    assert_contains "$(cat "$layout")" "switchToDark" "topbar: theme switch strings in the header"
    assert_not_contains "$(cat "$account")" "LanguageSwitcher" "account: no shared LanguageSwitcher on the Account page (user prefs are server-bound now)"
    assert_contains "$(cat "$account")" "api.updatePreferences" "account: language/theme save through updatePreferences"
    assert_contains "$(cat "$account")" 'appearance.theme.light' "account: theme select offers light/dark/auto"
    assert_contains "$(cat "$security")" "<SessionList" "security: own sessions live on the Security page now"
    assert_contains "$(cat "$login")" "<LanguageSwitcher persist={false} />" "login: login page keeps its own language switcher (temporary, does not persist)"
    assert_contains "$(cat "$login")" "cycle}" "login: login page keeps its own theme toggle"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/theme.ts")" "setMode" "theme: hook exposes setMode for the Login toggle"
}

# test_header_tailadmin (0.2.18, Alex 2026-12-11): the GUI uses
# the TailAdmin layout as-is — header with theme toggle +
# user menu, sidebar with grouped nav. Audit list, each item
# with what was aligned and what was deliberately left out:
# ALIGNED — theme toggle in the header (cycles Hell -> Dunkel
# -> Automatisch, same cycle/labels as the login page, saves
# the server-bound user preference); user menu shows name +
# e-mail (was username + role) with "Profil bearbeiten"
# (/account?tab=profile), "Kontoeinstellungen" (/account) and
# a "Sprache" submenu (radio items Deutsch/English/Русский,
# same server-bound preference); sidebar audited — grouped nav
# with section labels, icons and the template's menu-item
# active state, no change needed (no sub-pages, so no
# collapsible submenus; nothing to badge; icon-collapse
# followed in 0.2.19, see test_sidebar_collapse).
# LEFT OUT — no notification bell (no notification data, no
# notifications system in this version), no topbar search (no
# search feature behind it), no "Support" item (no support
# target). Dead UI without a feature behind it stays out.
test_header_tailadmin() {
    local layout="$ROOT/web/frontend/src/components/Layout.tsx"
    assert_file "$layout" "header: Layout exists"
    # Theme toggle: icon follows the resolved mode (Sun in dark,
    # Moon in light — same as the login page), cycles through
    # the three modes and saves the server-bound preference.
    assert_contains "$(cat "$layout")" "SunIcon" "header: theme toggle shows the sun icon in dark mode"
    assert_contains "$(cat "$layout")" "MoonIcon" "header: theme toggle shows the moon icon in light mode"
    assert_contains "$(cat "$layout")" "cycleTheme" "header: theme toggle cycles the mode"
    assert_contains "$(cat "$layout")" "api.updatePreferences({ theme:" "header: theme toggle saves the server-bound preference"
    assert_contains "$(cat "$layout")" "applyThemeMode" "header: theme toggle applies immediately"
    assert_contains "$(cat "$layout")" "switchToAuto" "header: theme toggle offers the auto mode"
    # User menu: name + e-mail header, profile/settings links,
    # language submenu with the template's radio items.
    assert_contains "$(cat "$layout")" "displayName" "header: user menu shows the display name"
    assert_contains "$(cat "$layout")" "accountEmail" "header: user menu shows the e-mail"
    assert_contains "$(cat "$layout")" 'userMenu.editProfile' "header: user menu has Profil bearbeiten"
    assert_contains "$(cat "$layout")" 'to="/account?tab=profile"' "header: Profil bearbeiten links to the profile tab"
    assert_contains "$(cat "$layout")" 'userMenu.accountSettings' "header: user menu has Kontoeinstellungen"
    assert_contains "$(cat "$layout")" "DropdownMenuSub" "header: language is a submenu (template component)"
    assert_contains "$(cat "$layout")" "DropdownMenuRadioGroup" "header: language submenu uses radio items"
    assert_contains "$(cat "$layout")" "SUPPORTED_LANGUAGES" "header: language submenu lists all supported languages"
    assert_contains "$(cat "$layout")" "api.updatePreferences({ language:" "header: language submenu saves the server-bound preference"
    assert_contains "$(cat "$layout")" "changeLanguage" "header: language submenu applies immediately"
    assert_contains "$(cat "$layout")" "refreshPrefs" "header: prefs are re-read so Account-page changes never leave the header stale"
    # Deliberately left out: no dead UI without a feature.
    assert_not_contains "$(cat "$layout")" "BellIcon" "header: no notification bell (no notification data)"
    assert_not_contains "$(cat "$layout")" "SearchIcon" "header: no topbar search (no search feature)"
    assert_not_contains "$(cat "$layout")" "userMenu.support" "header: no Support item (no support target)"
    # Sidebar: template structure kept (groups, labels, icons,
    # menu-item active state); no new sidebar component.
    assert_contains "$(cat "$layout")" "navGroup.menu" "sidebar: MENU group kept"
    assert_contains "$(cat "$layout")" "navGroup.admin" "sidebar: ADMINISTRATION group kept"
    assert_contains "$(cat "$layout")" "menu-item-active" "sidebar: template active state kept"
    # i18n: the new menu strings exist in all three languages.
    for lang in de en ru; do
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/common.json")" "userMenu" "header: userMenu namespace exists ($lang)"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/common.json")" "editProfile" "header: editProfile string exists ($lang)"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/common.json")" "accountSettings" "header: accountSettings string exists ($lang)"
    done
    assert_contains "$(cat "$ROOT/CHANGELOG.md")" "TailAdmin layout as-is" "header: CHANGELOG mentions the TailAdmin alignment"
}

# test_sidebar_collapse (0.2.19, Alex 2026-12-11): the
# TailAdmin sidebar collapses on the PC to an icon-only rail
# ("diese sich auch am PC einklappen lässt und dann nur die
# Icons der Kategorien zeigt"). Desktop only: the header
# toggle is xl-only, the collapsed rail is the xl desktop
# aside (90px), the mobile drawer always renders expanded —
# the persisted state can never produce an icon rail at
# phone width ("Mobil ist es aber nach wie vor so wie es
# war! Das mit den Icons ist nur am PC"). Collapsed: logo
# icon only, section headings become the template's "..."
# marker, category icons stacked, active icon in the filled
# brand pill, labels as tooltips. The state persists in
# localStorage (device/view preference, NOT a server-bound
# account setting) — the helper round-trip is checked for
# real by tests/sidebar-state-check.js.
test_sidebar_collapse() {
    local layout="$ROOT/web/frontend/src/components/Layout.tsx"
    local helper="$ROOT/web/frontend/src/lib/sidebarState.ts"
    assert_file "$helper" "sidebar collapse: persistence helper exists"
    assert_contains "$(cat "$helper")" "wg-sidebar-collapsed" "sidebar collapse: localStorage key"
    assert_contains "$(cat "$layout")" "loadSidebarCollapsed" "sidebar collapse: initial state comes from localStorage"
    assert_contains "$(cat "$layout")" "saveSidebarCollapsed" "sidebar collapse: toggle persists the state"
    assert_contains "$(cat "$layout")" "toggleSidebar" "sidebar collapse: header toggle handler exists"
    assert_contains "$(cat "$layout")" 't("collapseSidebar")' "sidebar collapse: toggle label (collapse)"
    assert_contains "$(cat "$layout")" 't("expandSidebar")' "sidebar collapse: toggle label (expand)"
    assert_contains "$(cat "$layout")" "aria-expanded={!sidebarCollapsed}" "sidebar collapse: toggle exposes aria-expanded"
    # Desktop-only gating: toggle + rail behind xl, drawer
    # always expanded.
    assert_contains "$(cat "$layout")" "hidden rounded-lg p-2 text-gray-600 hover:bg-gray-100 xl:block" "sidebar collapse: toggle is desktop-only (xl)"
    assert_contains "$(cat "$layout")" 'sidebarCollapsed ? "w-22.5" : "w-72.5"' "sidebar collapse: rail is 90px, expanded is 290px"
    assert_contains "$(cat "$layout")" 'sidebarCollapsed ? "xl:pl-22.5" : "xl:pl-72.5"' "sidebar collapse: content padding follows the rail (xl only)"
    assert_contains "$(cat "$layout")" "transition-[width] duration-300" "sidebar collapse: width transition like the template"
    assert_contains "$(cat "$layout")" "{renderSidebar(false)}" "sidebar collapse: mobile drawer always renders expanded"
    assert_contains "$(cat "$layout")" "{renderSidebar(sidebarCollapsed)}" "sidebar collapse: desktop aside renders the collapsed state"
    assert_contains "$(cat "$layout")" "xl:hidden" "sidebar collapse: mobile drawer/hamburger unchanged"
    # Collapsed presentation: "..." section markers, icon-only
    # items, active icon in the filled brand pill, tooltip
    # labels; expanded presentation untouched.
    assert_contains "$(cat "$layout")" "..." "sidebar collapse: section headings collapse to the ... marker"
    assert_contains "$(cat "$layout")" "bg-brand-500 text-white" "sidebar collapse: active icon sits in the filled brand pill"
    assert_contains "$(cat "$layout")" "title={collapsed ? t(item.labelKey) : undefined}" "sidebar collapse: labels become tooltips in the rail"
    assert_contains "$(cat "$layout")" "{!collapsed && <span" "sidebar collapse: labels/wordmark hidden in the rail"
    assert_contains "$(cat "$layout")" "menu-item-active" "sidebar collapse: expanded active state kept (menu-item)"
    assert_contains "$(cat "$layout")" "can(user?.role, item.permission)" "sidebar collapse: permission gating identical in both modes"
    for lang in de en ru; do
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/common.json")" "collapseSidebar" "sidebar collapse: collapse string exists ($lang)"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/common.json")" "expandSidebar" "sidebar collapse: expand string exists ($lang)"
    done
    # Persistence round-trip, checked for real.
    if ! command -v node >/dev/null 2>&1; then fail "sidebar collapse: node is not installed"; return 0; fi
    local out count
    out="$(node "$ROOT/tests/sidebar-state-check.js" 2>&1)" || { printf '%s\n' "$out"; fail "sidebar collapse: sidebar-state-check failed"; return 0; }
    count="$(printf '%s' "$out" | grep -c '^\[PASS\]')"
    PASS=$((PASS + count))
    printf '%s\n' "$out" | grep '^\[PASS\]'
    assert_contains "$(cat "$ROOT/CHANGELOG.md")" "icon-only rail" "sidebar collapse: CHANGELOG mentions the icon rail"
    # Mobile drawer toggle (0.2.20, Alex 2026-12-11: drawer
    # opens via the hamburger but does not close again; the
    # backdrop click works). The hamburger must TOGGLE.
    assert_contains "$(cat "$layout")" "function toggleDrawer()" "mobile drawer: toggle handler exists"
    assert_contains "$(cat "$layout")" "setDrawerOpen((prev) => !prev)" "mobile drawer: hamburger toggles open AND closed"
    assert_contains "$(cat "$layout")" "onClick={toggleDrawer}" "mobile drawer: hamburger uses the toggle handler"
    assert_not_contains "$(cat "$layout")" "onClick={() => setDrawerOpen(true)}" "mobile drawer: no open-only hamburger handler left"
    assert_contains "$(cat "$layout")" 'aria-label={drawerOpen ? t("closeMenu") : t("openMenu")}' "mobile drawer: hamburger label follows the state"
    assert_contains "$(cat "$layout")" "aria-expanded={drawerOpen}" "mobile drawer: hamburger exposes aria-expanded"
    assert_contains "$(cat "$layout")" 'aria-label={t("closeMenu")} className="absolute inset-0 bg-black/50" onClick={() => setDrawerOpen(false)}' "mobile drawer: backdrop click still closes"
    assert_contains "$(cat "$layout")" 'className="fixed inset-0 z-40 xl:hidden"' "mobile drawer: backdrop/drawer layer below the header"
    assert_contains "$(cat "$layout")" "sticky top-0 z-50" "mobile drawer: header (with hamburger) above the backdrop, stays tappable"
    assert_contains "$(cat "$layout")" "useState(false)" "mobile drawer: open state is in-memory React state (not persisted)"
    assert_contains "$(cat "$layout")" "onClick={toggleSidebar}" "sidebar collapse: desktop toggle handler unchanged"
    assert_contains "$(cat "$ROOT/docs/GUI.md")" "in-memory React state" "mobile drawer: docs state where the drawer state lives"
}

# test_account_tabs_security: /account has tabs (0.2.11, Alex:
# "Das gehört noch alles zu account aber mit tabs!") and the
# sessions list + password change moved to the dedicated
# /security page, also with tabs (Sitzungen | Passwort |
# Zwei-Faktor-Authentifizierung — 2FA is only a coming-soon
# note in this version, no fake controls). The /users
# expandable session rows (manager/admin view) stay.
test_account_tabs_security() {
    local account="$ROOT/web/frontend/src/pages/Account.tsx"
    local security="$ROOT/web/frontend/src/pages/Security.tsx"
    local app="$ROOT/web/frontend/src/App.tsx"
    local layout="$ROOT/web/frontend/src/components/Layout.tsx"
    local users="$ROOT/web/frontend/src/pages/Users.tsx"
    assert_contains "$(cat "$account")" "Tabs" "account: uses the shared Tabs bar"
    assert_contains "$(cat "$account")" 'tabs.profile' "account: Profil tab"
    assert_contains "$(cat "$account")" 'tabs.email' "account: E-Mail tab"
    assert_contains "$(cat "$account")" 'tabs.appearance' "account: Darstellung tab"
    assert_not_contains "$(cat "$account")" "SessionList" "account: no sessions list anymore"
    assert_not_contains "$(cat "$account")" "listOwnSessions" "account: no sessions fetching anymore"
    assert_not_contains "$(cat "$account")" "change-password" "account: no password-change trigger anymore"
    assert_contains "$(cat "$security")" "Tabs" "security: uses the shared Tabs bar"
    assert_contains "$(cat "$security")" 'tabs.sessions' "security: Sitzungen tab"
    assert_contains "$(cat "$security")" 'tabs.password' "security: Passwort tab"
    assert_contains "$(cat "$security")" 'tabs.twoFactor' "security: Zwei-Faktor tab"
    assert_contains "$(cat "$security")" "<SessionList" "security: sessions list lives here now"
    assert_contains "$(cat "$security")" "listOwnSessions" "security: sessions are fetched here"
    assert_contains "$(cat "$security")" "revokeOwnSession" "security: per-session logout lives here"
    assert_contains "$(cat "$security")" "<ChangePasswordModal" "security: password button opens the stepped modal"
    assert_not_contains "$(cat "$security")" 'navigate("/change-password")' "security: password button no longer navigates to the change page"
    assert_contains "$(cat "$security")" "<TwoFactorSetupModal" "security: 2FA tab opens the stepped setup modal (0.2.14)"
    assert_contains "$(cat "$security")" "setupOpen" "security: modal open state"
    assert_contains "$(cat "$security")" "twofaDisable" "security: 2FA disable via the API"
    assert_contains "$(cat "$security")" "twofaRegenerateBackupCodes" "security: backup codes regenerate via the API"
    assert_not_contains "$(cat "$security")" "comingSoon" "security: no coming-soon note anymore"
    assert_not_contains "$(cat "$security")" "Switch" "security: no fake 2FA toggle"
    assert_contains "$(cat "$app")" 'path="/security"' "app: /security route exists"
    assert_contains "$(cat "$app")" "SecurityPage" "app: /security renders the Security page"
    assert_contains "$(cat "$layout")" 'to: "/security"' "layout: sidebar links to /security"
    assert_contains "$(cat "$layout")" "ShieldIcon" "layout: /security uses the shield icon"
    assert_contains "$(cat "$layout")" "nav.security" "layout: /security nav label"
    assert_contains "$(cat "$users")" "<SessionList" "users: manager session rows untouched"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/de/security.json")" "twoFactor" "i18n: security namespace exists (de)"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/en/security.json")" "twoFactor" "i18n: security namespace exists (en)"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/ru/security.json")" "twoFactor" "i18n: security namespace exists (ru)"
}

# test_change_password_modal: the Security Passwort tab opens a
# stepped modal (0.2.11 amendment, Alex 2026-12-10: "in
# sicherheit einen button .. der ein modal mit steps öffnet ..
# erster step current password .. 2ter stepp neues pw .. 3stepp
# neues password wiederholen!") — three steps, one field each,
# validated per step with the same rules as the
# /change-password page (current required, new min 8 chars,
# repeat must match). On success the flow matches the page
# exactly: changePassword API, logout, toast, redirect to
# /login. The page itself stays as the voluntary change
# route (no force anymore — the gate is gone, see below).
test_change_password_modal() {
    local modal="$ROOT/web/frontend/src/components/ChangePasswordModal.tsx"
    local security="$ROOT/web/frontend/src/pages/Security.tsx"
    local page="$ROOT/web/frontend/src/pages/ChangePassword.tsx"
    local app="$ROOT/web/frontend/src/App.tsx"
    assert_contains "$(cat "$modal")" "Dialog" "modal: renders a real dialog"
    assert_contains "$(cat "$modal")" "step" "modal: has a step state"
    assert_contains "$(cat "$modal")" 'tAuth("changePassword.current")' "modal: step 1 asks the current password"
    assert_contains "$(cat "$modal")" 'tAuth("changePassword.new")' "modal: step 2 asks the new password"
    assert_contains "$(cat "$modal")" 'tAuth("changePassword.repeat")' "modal: step 3 asks the repeat"
    assert_contains "$(cat "$modal")" 'password.modal.currentRequired' "modal: step 1 validates the current password"
    assert_contains "$(cat "$modal")" 'tAuth("changePassword.tooShort")' "modal: step 2 enforces min 8 chars like the page"
    assert_contains "$(cat "$modal")" 'tAuth("changePassword.noMatch")' "modal: step 3 checks the repeat matches"
    assert_contains "$(cat "$modal")" "api.changePassword(current, next)" "modal: calls the same change-password API as the page"
    assert_contains "$(cat "$modal")" "await logout()" "modal: logs out after the change like the page"
    assert_contains "$(cat "$modal")" 'tAuth("changePassword.success")' "modal: shows the password-changed toast"
    assert_contains "$(cat "$modal")" 'navigate("/login"' "modal: redirects to /login after the change"
    assert_contains "$(cat "$modal")" "password.modal.back" "modal: back navigation between steps"
    assert_contains "$(cat "$modal")" "password.modal.next" "modal: next step button"
    assert_contains "$(cat "$security")" "<ChangePasswordModal" "security: Passwort tab renders the modal"
    assert_contains "$(cat "$security")" "passwordOpen" "security: modal open state"
    assert_not_contains "$(cat "$security")" 'navigate("/change-password")' "security: no navigation to the change page anymore"
    assert_not_contains "$(cat "$page")" "isFirstLoginPending" "page: /change-password has no first-login gate anymore"
    assert_not_contains "$(cat "$page")" "ConfirmDialog" "page: /change-password has no skip dialog anymore"
    assert_contains "$(cat "$page")" "needsEmail" "page: /change-password still offers the e-mail fix when placeholder"
    assert_contains "$(cat "$app")" 'path="/change-password"' "app: /change-password route still exists"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/de/security.json")" "currentRequired" "i18n: modal strings exist (de)"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/en/security.json")" "currentRequired" "i18n: modal strings exist (en)"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/ru/security.json")" "currentRequired" "i18n: modal strings exist (ru)"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/de/security.json")" "stepOf" "i18n: step indicator exists (de)"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/en/security.json")" "stepOf" "i18n: step indicator exists (en)"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/ru/security.json")" "stepOf" "i18n: step indicator exists (ru)"
}

# test_sessions: per-user GUI sessions (0.2.10). Every login
# records a session — user, device/browser/OS parsed from the
# User-Agent, IP, since, last seen — in
# <base>/express-sessions.json, persisted across backend
# restarts. The list shows on /account (own sessions) and on
# /users (expandable row; manager/superadmin only for other
# users). Revoking a session invalidates the cookie immediately:
# the registry stores only the sha256 of the token signature,
# the revocation list does the invalidation, and the token
# itself never appears in the file. The scope comes from a
# fresh agent lookup (GET /api/v1/auth/me), never from the
# role inside the token.
test_sessions() {
    if ! command -v node >/dev/null 2>&1; then fail "sessions: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "sessions: sqlite3 is not installed"; return 0; fi
    if [[ ! -d "$ROOT/web/server/node_modules" ]]; then
        (cd "$ROOT/web/server" && npm ci --no-audit --no-fund >/dev/null 2>&1) \
            || { fail "sessions: npm ci for the backend failed"; return 0; }
    fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\nGUI_BIND=127.0.0.1\nGUI_PORT=51898\n' >> "$BASE/installer.conf"
    export WG_AGENT_PORT=51899 WG_GUI_PORT=51898 WG_GUI_BIND=127.0.0.1
    local gui_port=51898 agent_port=51899
    local out status body agent_pid="" gui_pid=""
    local usr_cookie="" usr_cookie2="" usr_cookie3="" usr_cookie4=""
    local usr_iphone_cookie="" mgr_cookie="" token=""
    local usr_id="" mgr_id="" sid_iphone="" sid_mgr=""

    gui() { node "$ROOT/tests/gui_http.js" "$gui_port" "$1" "$2" "${3:-}" "${4:-}"; }
    # gui_ua <method> <path> [cookie] [body] [user-agent]: like
    # gui, but the request carries a real browser User-Agent so
    # the session list can parse a device from it.
    gui_ua() { node "$ROOT/tests/gui_http.js" "$gui_port" "$1" "$2" "${3:-}" "${4:-}" "${5:-}"; }
    gui_split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | grep -v '^Set-Cookie:' | tail -n +2)"
    }
    gui_cookie() {
        printf '%s' "$1" | grep '^Set-Cookie:' | sed 's/^Set-Cookie: //; s/;.*//' | head -n 1
    }
    # gui_login_ua <username> <password> <var> <user-agent>
    gui_login_ua() {
        local _out _cookie
        _out="$(gui_ua POST /api/auth/login '' "{\"username\":\"$1\",\"password\":\"$2\"}" "$4")"
        gui_split "$_out"
        _cookie="$(gui_cookie "$_out")"
        if [[ "$status" != "200" ]]; then fail "sessions: login as $1 -> $status (expected 200)"; return 1; fi
        printf -v "$3" '%s' "$_cookie"
        return 0
    }
    # session_count <json>: how many sessions a list body holds.
    # The routes answer { sessions: [...] }, not a bare array.
    session_count() {
        printf '%s' "$1" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const a=Array.isArray(j)?j:(j.sessions||[]);process.stdout.write(String(a.length))})"
    }
    # session_id <json> <device>: the id of the session with
    # that parsed device name.
    session_id() {
        printf '%s' "$1" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const a=Array.isArray(j)?j:(j.sessions||[]);const x=a.find(v=>v.device==='$2');process.stdout.write(x?x.id:'')})"
    }
    api() { node "$ROOT/tests/agent_http.js" "$agent_port" "$1" "$2" "${3:-}" "${4:-}" "${5:-}"; }
    sign() { node "$ROOT/tests/agent_identity.js" "$BASE/agent-identity-secret" "$1" "$2" "$3" "${4:-}"; }
    start_agent_gui() {
        WG_AGENT_CLI="$ROOT/bin/wireguard" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$agent_port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    start_gui() {
        node "$ROOT/web/server/server.js" >>"$TMP/gui.log" 2>&1 &
        gui_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/gui_http.js" "$gui_port" GET /api/health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_all() {
        if [[ -n "${gui_pid:-}" ]]; then kill "$gui_pid" 2>/dev/null || true; wait "$gui_pid" 2>/dev/null || true; gui_pid=""; fi
        if [[ -n "${agent_pid:-}" ]]; then kill "$agent_pid" 2>/dev/null || true; wait "$agent_pid" 2>/dev/null || true; agent_pid=""; fi
    }

    local chrome_ua='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36'
    local iphone_ua='Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'

    # The installer pre-creates the registry (BASE 710 keeps the
    # backend from creating files itself).
    # shellcheck disable=SC1091
    source "$ROOT/lib/web.sh"
    _web_ensure_sessions_file
    assert_file "$BASE/express-sessions.json" "sessions: installer pre-creates the registry file"
    if [[ "$(stat -c %a "$BASE/express-sessions.json")" == "600" ]]; then pass "sessions: registry file is mode 600"; else fail "sessions: registry file is mode 600"; fi

    wg_cli agent token-create >/dev/null 2>&1
    ensure_superadmin
    wg_cli user create mgr --role manager --password 'MgrPass123' --email 'mgr@example.com' >/dev/null 2>&1
    wg_cli user create usr --role user --password 'UsrPass123' --email 'usr@example.com' >/dev/null 2>&1
    usr_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='usr';")"
    mgr_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='mgr';")"
    token="$(cat "$BASE/agent-token")"
    if ! start_agent_gui; then fail "sessions: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi
    if ! start_gui; then fail "sessions: backend did not start (see $TMP/gui.log)"; stop_all; teardown_env; return 0; fi

    # Agent /me (the fresh identity lookup the session routes
    # rely on): returns the caller's fresh user + permissions.
    out="$(api GET /api/v1/auth/me "$token" "$(sign "$usr_id" usr user)")"; gui_split "$out"
    assert_exit "$status" 200 "sessions: agent /api/v1/auth/me 200"
    assert_contains "$body" '"username":"usr"' "sessions: agent /me reports the caller"
    assert_contains "$body" '"sessions:read"' "sessions: agent /me reports the fresh sessions:read permission"
    assert_contains "$body" '"sessions:revoke"' "sessions: agent /me reports the fresh sessions:revoke permission"
    out="$(api GET /api/v1/auth/me "$token" "$(sign "$usr_id" usr manager)")"; gui_split "$out"
    assert_exit "$status" 200 "sessions: agent /me still 200 with a forged role in the token"
    assert_contains "$body" '"role":"user"' "sessions: agent /me returns the real role, not the forged one"

    # Two logins from two devices: Chrome on Windows, Safari on
    # an iPhone. Both create a registry record.
    gui_login_ua usr UsrPass123 usr_cookie "$chrome_ua" || { stop_all; teardown_env; return 0; }
    gui_login_ua usr UsrPass123 usr_iphone_cookie "$iphone_ua" || { stop_all; teardown_env; return 0; }
    out="$(gui GET /api/account/sessions "$usr_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "sessions: own list 200"
    assert_contains "$body" '"device":"Windows PC"' "sessions: Chrome on Windows parses to Windows PC"
    assert_contains "$body" '"browser":"Chrome 139"' "sessions: Chrome version is parsed"
    assert_contains "$body" '"device":"iPhone"' "sessions: Safari on iPhone parses to iPhone"
    assert_contains "$body" '"browser":"Safari 18"' "sessions: Safari version is parsed"
    assert_contains "$body" '"current":true' "sessions: the list marks the current session"
    assert_contains "$body" '"ip":"127.0.0.1"' "sessions: the list shows the request IP"
    if [[ "$(session_count "$body")" == "2" ]]; then pass "sessions: two logins -> two sessions"; else fail "sessions: two logins -> two sessions"; fi
    assert_not_contains "$body" "token_hash" "sessions: the list never exposes the token hash"

    # The registry file holds parsed device strings — never the
    # token or its signature.
    assert_contains "$(cat "$BASE/express-sessions.json")" "Windows PC" "sessions: registry file stores the parsed device"
    local sig
    sig="${usr_cookie##*.}"
    assert_not_contains "$(cat "$BASE/express-sessions.json")" "$sig" "sessions: registry file never contains the token signature"

    # A user sees only their own sessions, via both routes.
    out="$(gui GET /api/users/usr/sessions "$usr_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "sessions: user reads own sessions via /users (200)"
    if [[ "$(session_count "$body")" == "2" ]]; then pass "sessions: /users own list holds both sessions"; else fail "sessions: /users own list holds both sessions"; fi
    out="$(gui GET /api/users/mgr/sessions "$usr_cookie")"; gui_split "$out"
    assert_exit "$status" 403 "sessions: user cannot list another user's sessions (403)"
    out="$(gui GET /api/users/nobody/sessions "$usr_cookie")"; gui_split "$out"
    assert_exit "$status" 403 "sessions: user asking for an unknown user still gets 403 (scope first, no existence leak)"

    # A manager lists another user's sessions and revokes one:
    # the revoked browser is dead immediately, the other stays.
    gui_login_ua mgr MgrPass123 mgr_cookie "$chrome_ua" || { stop_all; teardown_env; return 0; }
    out="$(gui GET /api/users/nobody/sessions "$mgr_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "sessions: manager asking for an unknown user gets an empty list, not a 404 (registry query, no user lookup)"
    assert_contains "$body" '"sessions":[]' "sessions: unknown user has no sessions"
    out="$(gui GET /api/users/usr/sessions "$mgr_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "sessions: manager lists another user's sessions (200)"
    if [[ "$(session_count "$body")" == "2" ]]; then pass "sessions: manager sees both usr sessions"; else fail "sessions: manager sees both usr sessions"; fi
    sid_iphone="$(session_id "$body" "iPhone")"
    [[ -n "$sid_iphone" ]] && pass "sessions: iPhone session id found" || fail "sessions: iPhone session id found"
    out="$(gui DELETE "/api/users/usr/sessions/$sid_iphone" "$mgr_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "sessions: manager revokes another user's session (200)"
    assert_contains "$body" "\"revoked\":\"$sid_iphone\"" "sessions: revoke reports the revoked session id"
    assert_contains "$body" '"current":false' "sessions: revoking someone else's session is not current"
    out="$(gui GET /api/account/sessions "$usr_cookie")"; gui_split "$out"
    if [[ "$(session_count "$body")" == "1" ]]; then pass "sessions: revoked session disappears from the list"; else fail "sessions: revoked session disappears from the list"; fi
    out="$(gui GET /api/auth/me "$usr_iphone_cookie")"; gui_split "$out"
    assert_exit "$status" 401 "sessions: revoked cookie is dead immediately (401)"

    # Revoking your own current session logs you out.
    out="$(gui GET /api/account/sessions "$usr_cookie")"; gui_split "$out"
    local sid_chrome
    sid_chrome="$(session_id "$body" "Windows PC")"
    out="$(gui DELETE "/api/account/sessions/$sid_chrome" "$usr_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "sessions: revoke own current session (200)"
    assert_contains "$body" '"current":true' "sessions: revoke reports the session was current"
    out="$(gui GET /api/auth/me "$usr_cookie")"; gui_split "$out"
    assert_exit "$status" 401 "sessions: own current session revoked -> logged out (401)"
    out="$(gui GET /api/account/sessions "$usr_cookie")"; gui_split "$out"
    assert_exit "$status" 401 "sessions: list with a revoked cookie -> 401"

    # Re-issue keeps ONE session: the e-mail change re-issues
    # the cookie with the same sid (no duplicate session) and
    # the old cookie dies.
    gui_login_ua usr UsrPass123 usr_cookie2 "$chrome_ua" || { stop_all; teardown_env; return 0; }
    out="$(gui PATCH /api/account/email "$usr_cookie2" '{"email":"usr2@example.com"}')"; gui_split "$out"
    assert_exit "$status" 200 "sessions: e-mail change re-issues (200)"
    usr_cookie3="$(gui_cookie "$out")"
    [[ -n "$usr_cookie3" ]] && pass "sessions: e-mail change sets a new cookie" || fail "sessions: e-mail change sets a new cookie"
    out="$(gui GET /api/auth/me "$usr_cookie2")"; gui_split "$out"
    assert_exit "$status" 401 "sessions: old cookie dies on re-issue (401)"
    out="$(gui GET /api/account/sessions "$usr_cookie3")"; gui_split "$out"
    assert_exit "$status" 200 "sessions: list with the re-issued cookie (200)"
    if [[ "$(session_count "$body")" == "1" ]]; then pass "sessions: re-issue keeps one session, no duplicate"; else fail "sessions: re-issue keeps one session, no duplicate"; fi
    assert_contains "$body" '"current":true' "sessions: re-issued session is current"

    # Logout removes the record.
    out="$(gui POST /api/auth/logout "$usr_cookie3")"; gui_split "$out"
    assert_exit "$status" 200 "sessions: logout (200)"
    out="$(gui GET /api/users/usr/sessions "$mgr_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "sessions: manager lists usr after logout (200)"
    if [[ "$(session_count "$body")" == "0" ]]; then pass "sessions: logout removes the record"; else fail "sessions: logout removes the record"; fi

    # A user cannot revoke another user's session.
    gui_login_ua usr UsrPass123 usr_cookie4 "$chrome_ua" || { stop_all; teardown_env; return 0; }
    out="$(gui GET /api/users/mgr/sessions "$mgr_cookie")"; gui_split "$out"
    sid_mgr="$(session_id "$body" "Windows PC")"
    out="$(gui DELETE "/api/users/mgr/sessions/$sid_mgr" "$usr_cookie4")"; gui_split "$out"
    assert_exit "$status" 403 "sessions: user cannot revoke another user's session (403)"
    out="$(gui GET /api/users/mgr/sessions "$mgr_cookie")"; gui_split "$out"
    if [[ "$(session_count "$body")" == "1" ]]; then pass "sessions: blocked revoke leaves the session alive"; else fail "sessions: blocked revoke leaves the session alive"; fi
    out="$(gui DELETE /api/account/sessions/00000000000000000000000000000000 "$usr_cookie4")"; gui_split "$out"
    assert_exit "$status" 404 "sessions: revoking an unknown session -> 404"
    out="$(gui DELETE /api/account/sessions/not-a-session-id "$usr_cookie4")"; gui_split "$out"
    assert_exit "$status" 400 "sessions: revoking a malformed session id -> 400"

    stop_all
    teardown_env
}

# test_toast_viewport_root: toasts must be visible on EVERY page,
# including /login and /forgot-password, which sit outside Layout.
# The viewport therefore lives exactly once at the app root in
# App.tsx — Layout must not render a second one. That is how the
# "password changed, please log in again" toast survives the
# redirect to /login after a password change (the toast fired
# all along, but the viewport only existed inside Layout, so the
# login page never showed it). Login success deliberately gets
# no toast (landing on the dashboard is the confirmation).
# Logout toasts instead, so the user knows why they are on the
# login page.
test_toast_viewport_root() {
    local app="$ROOT/web/frontend/src/App.tsx"
    local layout="$ROOT/web/frontend/src/components/Layout.tsx"
    local change="$ROOT/web/frontend/src/pages/ChangePassword.tsx"
    local login="$ROOT/web/frontend/src/pages/Login.tsx"
    if [[ "$(grep -c '<ToastViewport />' "$app")" == "1" ]]; then pass "toast: App.tsx renders the viewport exactly once"; else fail "toast: App.tsx renders the viewport exactly once"; fi
    assert_not_contains "$(cat "$layout")" "<ToastViewport />" "toast: Layout renders no second viewport"
    assert_contains "$(cat "$app")" '<Route path="/login" element={<LoginPage />} />' "toast: /login route is outside Layout"
    local toast_line nav_line
    toast_line="$(grep -n 'toast.success(t("changePassword.success"))' "$change" | head -n 1 | cut -d: -f1)"
    nav_line="$(grep -n 'navigate("/login", { replace: true })' "$change" | head -n 1 | cut -d: -f1)"
    if [[ -n "$toast_line" && -n "$nav_line" && "$toast_line" -lt "$nav_line" ]]; then pass "toast: password change toasts before redirecting to /login"; else fail "toast: password change toasts before redirecting to /login"; fi
    assert_contains "$(cat "$layout")" 'toast.success(tAuth("logout.success"))' "toast: logout toasts on the login page"
    assert_not_contains "$(cat "$login")" "toast.success" "toast: login success gets no toast"
}

# test_logparse: journalctl short-format lines become table rows
# (Zeit | Quelle | Meldung), one row per line — checked for real
# by tests/logparse-check.js.
test_logparse() {
    if ! command -v node >/dev/null 2>&1; then fail "logparse: node is not installed"; return 0; fi
    local out
    out="$(node "$ROOT/tests/logparse-check.js" 2>&1)" || { printf '%s\n' "$out"; fail "logparse: parse check failed"; return 0; }
    local count
    count="$(printf '%s' "$out" | grep -c '^\[PASS\]')"
    PASS=$((PASS + count))
    printf '%s\n' "$out" | grep '^\[PASS\]'
}

# test_settings_tabs: the Settings page shows one section at a
# time behind TailAdmin-style underline tabs (0.2.6) instead of
# five stacked cards. The Appearance tab holds the APP_LOGO_URL
# field with a live preview; the logo is used in the sidebar
# header and on the login page, with the "W" lettermark as the
# fallback when the URL is empty or the image fails to load.
# The Overview tab is gone (0.2.8): its read-only config
# duplicated the Server page Details card — its three unique
# rows moved there (see test_server_details_agent_rows). The
# restart note survives as a footnote below the tabs (it
# applies to all settings), and the save button belongs to the
# editable tabs only — no read-only tab renders it anymore.
test_settings_tabs() {
    local page="$ROOT/web/frontend/src/pages/Settings.tsx"
    assert_contains "$(cat "$page")" "<Tabs " "settings: tab bar rendered"
    for tab in general network server smtp appearance; do
        assert_contains "$(cat "$page")" "id: \"$tab\"" "settings: tab $tab exists"
    done
    assert_not_contains "$(cat "$page")" '"overview"' "settings: no Overview tab left"
    assert_not_contains "$(cat "$page")" 'activeTab === "overview"' "settings: no Overview tab content left"
    assert_not_contains "$(cat "$page")" 'readRow(' "settings: read-only overview rows removed"
    assert_not_contains "$(cat "$page")" 't("configTitle")' "settings: overview card title removed"
    assert_contains "$(cat "$page")" 't("readOnlyNote")' "settings: restart note kept as a footnote below the tabs"
    assert_contains "$(cat "$page")" "APP_LOGO_URL" "settings: logo URL field present"
    assert_contains "$(cat "$page")" "<AppLogo logoUrl={form.APP_LOGO_URL" "settings: logo preview present"
    assert_contains "$(cat "$page")" '"APP_LOGO_URL",' "settings: logo URL saved with the form"
    assert_not_contains "$(cat "$page")" "grid gap-4 lg:grid-cols-2" "settings: no stacked card grid left"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/Layout.tsx")" "<AppLogo logoUrl={appLogoUrl}" "layout: sidebar uses the logo with lettermark fallback"
    assert_contains "$(cat "$ROOT/web/frontend/src/pages/Login.tsx")" "<AppLogo logoUrl={appLogoUrl} size=\"lg\"" "login: branded panel uses the logo"
    assert_contains "$(cat "$ROOT/agent/lib/settings.js")" "APP_LOGO_URL: {" "agent: APP_LOGO_URL is an editable setting"
    assert_contains "$(cat "$ROOT/web/server/app.js")" "app.get('/api/branding'" "server: public branding endpoint exists"
}

# test_tabs_persist_in_url (0.2.15, Alex 2026-12-11): a page
# reload reset every tabbed page to its first tab, because two
# pages only read ?tab= once on mount and none of them wrote it
# back. The active tab now lives in the URL (?tab=<id>) through
# the shared usePersistentTab hook, on every tabbed page — a
# reload keeps the tab, the URL is shareable, and an unknown or
# permission-hidden tab id falls back to the default tab, never
# a blank page.
test_tabs_persist_in_url() {
    local hook="$ROOT/web/frontend/src/lib/usePersistentTab.ts"
    assert_file "$hook" "tabs: usePersistentTab hook exists"
    assert_contains "$(cat "$hook")" "export function usePersistentTab" "tabs: hook is exported"
    assert_contains "$(cat "$hook")" '"tab"' "tabs: tab lives in the ?tab= search param"
    assert_contains "$(cat "$hook")" "replace: true" "tabs: tab changes replace the URL (no history spam)"
    assert_contains "$(cat "$hook")" "defaultId" "tabs: unknown tab falls back to the default"
    assert_contains "$(cat "$hook")" "visibleIds" "tabs: hidden tabs are validated against the visible ids"
    for page in Settings Account Security Server; do
        assert_contains "$(cat "$ROOT/web/frontend/src/pages/$page.tsx")" "usePersistentTab" "$page: uses the shared tab hook"
    done
    assert_not_contains "$(cat "$ROOT/web/frontend/src/pages/Settings.tsx")" "const activeTab = visibleTabs.some" "settings: old visible-tab clamp replaced by the hook"
    assert_not_contains "$(cat "$ROOT/web/frontend/src/pages/Account.tsx")" 'if (q === "email" || q === "appearance") setTab(q)' "account: old read-only deep link replaced by the hook"
    assert_not_contains "$(cat "$ROOT/web/frontend/src/pages/Security.tsx")" 'if (q === "password" || q === "twoFactor") setTab(q)' "security: old read-only deep link replaced by the hook"
    assert_contains "$(cat "$ROOT/web/frontend/src/pages/Server.tsx")" '"details", "logs"' "server: Details/Logs tabs go through the hook"
    assert_contains "$(cat "$ROOT/web/frontend/src/pages/Settings.tsx")" "visibleTabs.map((entry) => entry.id)" "settings: hook validates against the visible (permission-gated) tabs"
}

# test_tabs_pills (0.2.16, Alex 2026-12-11): the underline tabs
# looked dated — the shared Tabs component now renders PILL
# tabs (rounded-full buttons, active pill filled brand-500 with
# white text, inactive pills muted + hover). Responsive: row
# with wrap on wide screens, stacked full-width below `sm`.
# Same component API (tabs/active/onChange/label, no caller
# changes) and the same aria roles.
test_tabs_pills() {
    local tabs="$ROOT/web/frontend/src/components/Tabs.tsx"
    assert_file "$tabs" "tabs pills: shared Tabs component exists"
    assert_contains "$(cat "$tabs")" "rounded-full" "tabs pills: tabs are rounded-full buttons"
    assert_contains "$(cat "$tabs")" "bg-brand-500 text-white" "tabs pills: active pill is filled brand-500 with white text"
    assert_contains "$(cat "$tabs")" "bg-gray-100" "tabs pills: inactive pill has a muted background"
    assert_contains "$(cat "$tabs")" "hover:bg-gray-200" "tabs pills: inactive pill has a visible hover state"
    assert_contains "$(cat "$tabs")" "flex-col" "tabs pills: pills stack vertically below sm"
    assert_contains "$(cat "$tabs")" "sm:flex-row" "tabs pills: pills sit in a row from sm up"
    assert_contains "$(cat "$tabs")" "sm:flex-wrap" "tabs pills: the row wraps so a long tab list never gets cut off"
    assert_contains "$(cat "$tabs")" "w-full" "tabs pills: pills are full width on narrow screens"
    assert_contains "$(cat "$tabs")" "sm:w-auto" "tabs pills: pills are auto width in the row"
    assert_contains "$(cat "$tabs")" 'role="tablist"' "tabs pills: tablist role kept"
    assert_contains "$(cat "$tabs")" 'role="tab"' "tabs pills: tab role kept"
    assert_contains "$(cat "$tabs")" "aria-selected" "tabs pills: aria-selected kept"
    assert_not_contains "$(cat "$tabs")" "border-b-2" "tabs pills: no underline active border left"
    assert_not_contains "$(cat "$tabs")" "border-brand-500" "tabs pills: no underline brand border left"
    assert_not_contains "$(cat "$tabs")" "overflow-x-auto" "tabs pills: no horizontal scroll container left"
    assert_contains "$(cat "$ROOT/CHANGELOG.md")" "Tabs restyled to pills" "tabs pills: CHANGELOG mentions the restyle"
}

# test_datetime_theme (0.2.18, Alex 2026-12-11): the native
# Audit date/time inputs showed black picker icons on the dark
# inputs — the app never declared its colour scheme, so the
# browser rendered the native controls light. The fix is ONE
# global rule in index.css: `:root { color-scheme: light; }`
# and `:root.dark { color-scheme: dark; }` (`.dark` on <html>
# comes from lib/theme.ts, so the scheme follows the resolved
# theme). The inputs themselves are the shared TailAdmin Input,
# so no per-page date/time styling may exist, and there must be
# no `filter: invert()` on the picker indicator (under
# color-scheme dark Chromium already renders it light).
test_datetime_theme() {
    local css="$ROOT/web/frontend/src/index.css"
    local audit="$ROOT/web/frontend/src/pages/Audit.tsx"
    assert_file "$css" "datetime theme: global CSS exists"
    assert_contains "$(cat "$css")" "color-scheme: light" "datetime theme: :root declares color-scheme light"
    assert_contains "$(cat "$css")" ":root.dark" "datetime theme: dark scheme is scoped to :root.dark"
    assert_contains "$(cat "$css")" "color-scheme: dark" "datetime theme: :root.dark declares color-scheme dark"
    # Both directions (Alex 2026-12-11: "die icons farben müssen
    # sich immer nach dem theme richten!!"): the light scheme is
    # declared on plain :root (dark icons in light mode) and the
    # dark scheme ONLY under :root.dark (light icons in dark
    # mode) — switching the theme flips the icons, and no
    # hard-coded icon colour exists anywhere in the frontend.
    assert_contains "$(cat "$css")" "dark icons in light mode" "datetime theme: light direction documented (dark icons)"
    assert_contains "$(cat "$css")" "light icons in dark mode" "datetime theme: dark direction documented (light icons)"
    assert_not_contains "$(grep -rn 'invert(' "$ROOT/web/frontend/src" || true)" "invert(" "datetime theme: no invert() anywhere in the frontend (no hard-coded icon colour)"
    assert_not_contains "$(grep -rn 'calendar-picker-indicator' "$ROOT/web/frontend/src" || true)" "invert" "datetime theme: no invert filter on the picker indicator"
    assert_not_contains "$(cat "$audit")" "color-scheme" "datetime theme: no per-page colour-scheme in Audit"
    assert_not_contains "$(cat "$audit")" "calendar-picker-indicator" "datetime theme: no per-page picker-indicator styling in Audit"
    assert_not_contains "$(cat "$audit")" "<input" "datetime theme: Audit uses the shared Input, no raw input tag"
    assert_contains "$(cat "$audit")" 'type="date"' "datetime theme: Audit still has native date inputs"
    assert_contains "$(cat "$audit")" 'type="time"' "datetime theme: Audit still has native time inputs"
    assert_contains "$(cat "$ROOT/CHANGELOG.md")" "color-scheme" "datetime theme: CHANGELOG mentions the color-scheme fix"
}

# test_tabs_spacing (0.2.18, Alex 2026-12-11): the gap between
# the tab row and the tab content differed per page — Settings
# had 32px (tab bar mb-4 + the save form's flex gap-4) vs 16px
# everywhere else. The shared Tabs component now owns the whole
# spacing: pill row, a subtle divider directly under it, then
# the content — 8px pills -> divider (mt-2) + 8px divider ->
# content (wrapper mb-2) = 16px total, uniform. The divider is
# border-gray-200 in light mode, border-gray-800 in dark mode.
# Settings keeps its Tabs OUTSIDE the save form so the form gap
# cannot double the spacing again.
test_tabs_spacing() {
    local tabs="$ROOT/web/frontend/src/components/Tabs.tsx"
    assert_file "$tabs" "tabs spacing: shared Tabs component exists"
    assert_contains "$(cat "$tabs")" 'className="mb-2"' "tabs spacing: wrapper owns the divider-to-content gap (mb-2)"
    assert_contains "$(cat "$tabs")" 'mt-2 border-b border-gray-200 dark:border-gray-800' "tabs spacing: subtle divider under the pill row (gray-200 / dark gray-800)"
    assert_contains "$(cat "$tabs")" 'aria-hidden="true"' "tabs spacing: divider is hidden from assistive tech"
    assert_not_contains "$(cat "$tabs")" "mb-4" "tabs spacing: the old tablist mb-4 is gone"
    assert_contains "$(cat "$tabs")" 'role="tablist"' "tabs spacing: tablist role kept"
    local tablist_count
    tablist_count="$(grep -rn 'role="tablist"' "$ROOT/web/frontend/src" | wc -l)"
    if [ "$tablist_count" -eq 1 ]; then pass "tabs spacing: exactly one tablist in the tree (shared component only)"; else fail "tabs spacing: exactly one tablist in the tree (found $tablist_count)"; fi
    for page in Account Server Settings Security; do
        assert_contains "$(cat "$ROOT/web/frontend/src/pages/$page.tsx")" "<Tabs" "tabs spacing: $page renders the shared Tabs"
    done
    local settings="$ROOT/web/frontend/src/pages/Settings.tsx"
    local tabs_line form_line
    tabs_line="$(grep -n '<Tabs' "$settings" | head -1 | cut -d: -f1)"
    form_line="$(grep -n '<form onSubmit' "$settings" | head -1 | cut -d: -f1)"
    if [ "$tabs_line" -lt "$form_line" ]; then pass "tabs spacing: Settings Tabs sits outside the save form"; else fail "tabs spacing: Settings Tabs sits outside the save form (Tabs line $tabs_line, form line $form_line)"; fi
    assert_contains "$(cat "$ROOT/CHANGELOG.md")" "uniform spacing" "tabs spacing: CHANGELOG mentions the uniform spacing"
}

# test_audit_console_gui (0.2.16): the Audit page and the
# Live-Konsole tab exist and are wired — route + nav entry +
# permission gate, i18n namespace, API helpers, console
# controls. Source-level assertions following the
# test_twofa_gui pattern (the live behaviour is covered by
# test_audit_log / test_logstream / test_gui_api).
test_audit_console_gui() {
    local audit_page="$ROOT/web/frontend/src/pages/Audit.tsx"
    assert_file "$audit_page" "audit gui: Audit page exists"
    assert_contains "$(cat "$audit_page")" "api.auditList" "audit gui: page fetches through api.auditList"
    assert_contains "$(cat "$audit_page")" "DataTable" "audit gui: entries render as a real table, not cards"
    assert_contains "$(cat "$audit_page")" 't("filterAction")' "audit gui: action filter wired"
    assert_contains "$(cat "$audit_page")" 't("filterSearch")' "audit gui: text search wired"
    assert_contains "$(cat "$audit_page")" 't("filterFromDate")' "audit gui: from-date input wired"
    assert_contains "$(cat "$audit_page")" 't("filterFromTime")' "audit gui: from-time input wired"
    assert_contains "$(cat "$audit_page")" 't("filterToDate")' "audit gui: to-date input wired"
    assert_contains "$(cat "$audit_page")" 't("filterToTime")' "audit gui: to-time input wired"
    assert_contains "$(cat "$audit_page")" 'type="date"' "audit gui: split date inputs (no combined wheel)"
    assert_contains "$(cat "$audit_page")" 'type="time"' "audit gui: split time inputs (no combined wheel)"
    assert_not_contains "$(cat "$audit_page")" 'datetime-local' "audit gui: no datetime-local left"
    assert_not_contains "$(cat "$audit_page")" 't("filterFrom")' "audit gui: old combined from key is gone"
    assert_not_contains "$(cat "$audit_page")" 't("filterTo")' "audit gui: old combined to key is gone"
    assert_contains "$(cat "$audit_page")" "<FilterBar" "audit gui: filters live in the generic FilterBar"
    assert_contains "$(cat "$audit_page")" 't("filtersToggle")' "audit gui: Filter disclosure wired"
    assert_contains "$(cat "$audit_page")" "countActiveAuditFilters" "audit gui: active-filter badge counts against the captured defaults"
    assert_contains "$(cat "$audit_page")" "defaultAuditWindow" "audit gui: default window comes from the 12h helper"
    assert_contains "$(cat "$audit_page")" "resolveDateForTime" "audit gui: time-only edit keeps today's date"
    assert_contains "$(cat "$audit_page")" "resolveTimeForDate" "audit gui: date-only edit keeps the 12h span"
    assert_contains "$(cat "$audit_page")" "<PaginationControls" "audit gui: pagination is the generic component"
    assert_contains "$(cat "$audit_page")" "usePagination(total, 50)" "audit gui: server-side pagination keeps its 50 default"
    assert_contains "$(cat "$audit_page")" "displayAuditActor(entry.client)" "audit gui: empty actor renders as system"
    assert_contains "$(cat "$audit_page")" "parseAuditDetail" "audit gui: details modal parses the detail"
    assert_contains "$(cat "$audit_page")" 't("detailsTitle")' "audit gui: details modal has a title"
    assert_contains "$(cat "$audit_page")" 'icon={EyeIcon}' "audit gui: per-row details button (same style as other row actions)"
    assert_not_contains "$(cat "$audit_page")" 'entry.detail || "—"' "audit gui: no raw detail string in the table anymore"
    assert_not_contains "$(cat "$audit_page")" 't("perPage")' "audit gui: per-page moved to the shared pagination component"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/DataTable.tsx")" "overflow-x-auto" "audit table: scroll container present (mobile-first, table stays a table)"
    assert_contains "$(cat "$ROOT/web/frontend/src/App.tsx")" 'path="/audit"' "audit gui: /audit route exists"
    assert_contains "$(cat "$ROOT/web/frontend/src/App.tsx")" 'permission="audit:read"' "audit gui: /audit route is gated on audit:read"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/Layout.tsx")" 'to: "/audit"' "audit gui: sidebar links to /audit"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/Layout.tsx")" 'permission: "audit:read"' "audit gui: sidebar entry is permission-gated"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/Layout.tsx")" "ListIcon" "audit gui: nav uses the ListIcon"
    assert_file "$ROOT/web/frontend/src/icons/list.tsx" "audit gui: ListIcon exists"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/i18n.ts")" '"audit"' "audit gui: audit namespace is loaded"
    assert_contains "$(cat "$ROOT/tests/i18n-check.js")" "'audit'" "audit gui: i18n check covers the audit namespace"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/api.ts")" "auditList" "audit gui: api.auditList helper exists"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/permissions.ts")" "audit:read" "audit gui: frontend permission mirror lists audit:read"
    local server_page="$ROOT/web/frontend/src/pages/Server.tsx"
    assert_contains "$(cat "$server_page")" '"details", "logs", "console"' "console gui: Server tabs are Details/Logs/Live-Konsole"
    assert_contains "$(cat "$server_page")" "<LiveConsole />" "console gui: console tab renders the LiveConsole"
    assert_contains "$(cat "$server_page")" 't("consoleTab")' "console gui: console tab has a translated label"
    local console="$ROOT/web/frontend/src/components/LiveConsole.tsx"
    assert_contains "$(cat "$console")" "api.serverLogsStreamUrl" "console gui: stream URL comes from the api helper"
    assert_contains "$(cat "$console")" 't("console.pause")' "console gui: Pause control wired"
    assert_contains "$(cat "$console")" 't("console.resume")' "console gui: Fortsetzen control wired"
    assert_contains "$(cat "$console")" 't("console.autoScroll")' "console gui: auto-scroll toggle wired"
    assert_contains "$(cat "$console")" 't("console.clear")' "console gui: Clear button wired"
    assert_contains "$(cat "$console")" 't("console.level")' "console gui: level filter wired"
    assert_contains "$(cat "$console")" 't("console.services")' "console gui: service selector wired"
    assert_contains "$(cat "$console")" 't("console.connected")' "console gui: connection state is shown"
    assert_contains "$(cat "$console")" 't("console.connecting")' "console gui: initial state is connecting, not disconnected"
    assert_contains "$(cat "$console")" 't("console.streamFailed")' "console gui: failed stream shows a real error"
    assert_contains "$(cat "$console")" 't("console.retry")' "console gui: Retry button re-opens the stream"
    assert_contains "$(cat "$console")" "streamKey" "console gui: Retry creates a fresh EventSource"
    assert_contains "$(cat "$console")" "hasConnected" "console gui: error only when the stream never opened"
    assert_contains "$(cat "$console")" "pendingServices" "console gui: service select is a pending selection"
    assert_contains "$(cat "$console")" "pendingLevel" "console gui: level select is a pending selection"
    assert_contains "$(cat "$console")" "isDirty" "console gui: Apply is enabled only while a selection differs"
    assert_contains "$(cat "$console")" 'ta("applyFilters")' "console gui: Apply reuses the Audit button label"
    assert_contains "$(cat "$console")" 'ta("resetFilters")' "console gui: Reset reuses the Audit button label"
    assert_contains "$(cat "$console")" 'DEFAULT_SERVICES = "gui,agent"' "console gui: Reset restores gui,agent"
    assert_contains "$(cat "$console")" 'DEFAULT_LEVEL = "info"' "console gui: Reset restores info"
    assert_not_contains "$(cat "$console")" "setServices(v ?? " "console gui: changing the service select no longer restarts the stream"
    assert_not_contains "$(cat "$console")" "setLevel(v ?? " "console gui: changing the level select no longer restarts the stream"
    assert_contains "$(cat "$console")" "MAX_LINES = 500" "console gui: 500-line cap"
    # 0.2.20: console filters in the generic FilterBar (Alex
    # 2026-12-11: filter only open on PC / large displays, like
    # the other pages); stream controls stay outside, visible.
    assert_contains "$(cat "$console")" 'import { FilterBar, FilterSelect } from "./FilterBar";' "console gui: filters reuse the generic FilterBar/FilterSelect"
    assert_contains "$(cat "$console")" "<FilterBar" "console gui: filter controls live in the generic FilterBar"
    assert_contains "$(cat "$console")" 'toggleLabel={t("logsFilterToggle")}' "console gui: Filter disclosure reuses the Logs toggle label"
    assert_contains "$(cat "$console")" "activeCount={activeCount}" "console gui: active-count badge wired"
    assert_contains "$(cat "$console")" "pendingServices !== DEFAULT_SERVICES" "console gui: badge counts a non-default service selection"
    assert_contains "$(cat "$console")" "pendingLevel !== DEFAULT_LEVEL" "console gui: badge counts a non-default level selection"
    assert_contains "$(cat "$console")" 'id="console-services"' "console gui: service FilterSelect keeps its id"
    assert_contains "$(cat "$console")" 'id="console-level"' "console gui: level FilterSelect keeps its id"
    assert_not_contains "$(cat "$console")" "<Select " "console gui: no raw Select left (FilterSelect only)"
    assert_not_contains "$(cat "$console")" "<Field" "console gui: no raw Field left (FilterSelect only)"
    local fb_line svc_line lvl_line apply_line close_line pause_line clear_line scroll_line badge_line
    fb_line="$(grep -n '<FilterBar' "$console" | head -1 | cut -d: -f1)"
    svc_line="$(grep -n 'id="console-services"' "$console" | head -1 | cut -d: -f1)"
    lvl_line="$(grep -n 'id="console-level"' "$console" | head -1 | cut -d: -f1)"
    apply_line="$(grep -n 'ta("applyFilters")' "$console" | head -1 | cut -d: -f1)"
    close_line="$(grep -n '</FilterBar>' "$console" | head -1 | cut -d: -f1)"
    pause_line="$(grep -n 't("console.pause")' "$console" | head -1 | cut -d: -f1)"
    clear_line="$(grep -n 't("console.clear")' "$console" | head -1 | cut -d: -f1)"
    scroll_line="$(grep -n 't("console.autoScroll")' "$console" | head -1 | cut -d: -f1)"
    badge_line="$(grep -n 't("console.connected")' "$console" | head -1 | cut -d: -f1)"
    if [ "$fb_line" -lt "$svc_line" ] && [ "$svc_line" -lt "$lvl_line" ] && [ "$lvl_line" -lt "$apply_line" ] && [ "$apply_line" -lt "$close_line" ]; then pass "console gui: Services + Level + Apply/Reset are inside the FilterBar"; else fail "console gui: Services + Level + Apply/Reset are inside the FilterBar (bar $fb_line, services $svc_line, level $lvl_line, apply $apply_line, close $close_line)"; fi
    if [ "$close_line" -lt "$pause_line" ] && [ "$close_line" -lt "$clear_line" ] && [ "$close_line" -lt "$scroll_line" ] && [ "$close_line" -lt "$badge_line" ]; then pass "console gui: Pause/Clear/Auto-scroll/badge stay outside the FilterBar (always visible)"; else fail "console gui: Pause/Clear/Auto-scroll/badge stay outside the FilterBar (close $close_line, pause $pause_line, clear $clear_line, scroll $scroll_line, badge $badge_line)"; fi
    # Inventory (0.2.20): no search input outside the generic
    # FilterSearch — every other Select/Input in the frontend is
    # a form field (settings, account, create/edit dialogs,
    # login), not a list filter.
    local stray_search
    stray_search="$(grep -rln 'type="search"' "$ROOT/web/frontend/src" --include='*.tsx' | grep -v 'components/FilterBar.tsx' || true)"
    if [ -z "$stray_search" ]; then pass "filter inventory: no search input outside the generic FilterSearch"; else fail "filter inventory: search input outside FilterSearch: $stray_search"; fi
    assert_contains "$(cat "$ROOT/docs/GUI.md")" "proxy_buffering off" "console gui: docs warn the proxy must not buffer the stream"
}

# test_table_helpers (0.2.17): the pure helpers behind the
# generic Filter/Pagination components — the 12h date/time
# rules, the pagination math, the per-table matchers and the
# audit-details parsing. Checked for real by the three node
# files (same pattern as test_language_switcher_label).
test_table_helpers() {
    if ! command -v node >/dev/null 2>&1; then fail "table-helpers: node is not installed"; return 0; fi
    local out count check
    for check in audit-filters-check table-helpers-check audit-details-check; do
        out="$(node "$ROOT/tests/$check.js" 2>&1)" || { printf '%s\n' "$out"; fail "table-helpers: $check failed"; return 0; }
        count="$(printf '%s' "$out" | grep -c '^\[PASS\]')"
        PASS=$((PASS + count))
        printf '%s\n' "$out" | grep '^\[PASS\]'
    done
}

# test_pagination_generic (0.2.17): Filter + Pagination are
# generic, standalone components (FilterBar, PaginationControls,
# useFilter/usePagination) that DataTable COMPOSES through
# optional props — opt-in per table, never forced. Long,
# growing lists opt in (Clients, Audit, Server Logs, Users,
# Sessions, ClientDetail history); small fixed tables stay
# plain (Server Details Eigenschaft | Wert, Dashboard
# summaries). Source-level assertions (the behaviour is
# covered by test_table_helpers + the page tests).
test_pagination_generic() {
    local table="$ROOT/web/frontend/src/components/DataTable.tsx"
    assert_contains "$(cat "$table")" "filters?:" "generic: DataTable takes an optional filters prop"
    assert_contains "$(cat "$table")" "pagination?:" "generic: DataTable takes an optional pagination prop"
    assert_contains "$(cat "$table")" "{filters &&" "generic: filters render only when the page opts in"
    assert_contains "$(cat "$table")" "{pagination &&" "generic: pagination renders only when the page opts in"
    assert_file "$ROOT/web/frontend/src/components/FilterBar.tsx" "generic: FilterBar component exists"
    assert_file "$ROOT/web/frontend/src/components/Pagination.tsx" "generic: Pagination component exists"
    assert_file "$ROOT/web/frontend/src/lib/usePagination.ts" "generic: usePagination hook exists"
    assert_file "$ROOT/web/frontend/src/lib/useFilter.ts" "generic: useFilter hook exists"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/FilterBar.tsx")" "hidden sm:block" "generic: FilterBar is collapsed on mobile, always open on desktop"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/FilterBar.tsx")" "activeCount" "generic: FilterBar shows the active-filter count as a badge"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/Pagination.tsx")" "PER_PAGE_OPTIONS" "generic: per-page select offers 25/50/100"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/Pagination.tsx")" "pagination.pageOf" "generic: pagination shows Seite X von Y"
    local clients="$ROOT/web/frontend/src/pages/Clients.tsx"
    assert_contains "$(cat "$clients")" "<FilterBar" "clients: same FilterBar as Audit (proof case)"
    assert_contains "$(cat "$clients")" "<PaginationControls" "clients: same PaginationControls as Audit"
    assert_contains "$(cat "$clients")" "useFilter(clients ?? [], matchClient)" "clients: search filters by name/IP through useFilter"
    assert_contains "$(cat "$clients")" "usePagination(filtered.length)" "clients: pagination through usePagination"
    assert_contains "$(cat "$clients")" 't("filtersToggle")' "clients: Filter disclosure wired"
    assert_not_contains "$(cat "$clients")" "PAGE_SIZE" "clients: old fixed PAGE_SIZE = 10 is gone"
    assert_not_contains "$(cat "$clients")" 't("countOf"' "clients: old count line is replaced by the pagination total"
    local users="$ROOT/web/frontend/src/pages/Users.tsx"
    assert_contains "$(cat "$users")" "<FilterBar" "users: same FilterBar as Audit"
    assert_contains "$(cat "$users")" "<PaginationControls" "users: same PaginationControls as Audit"
    assert_contains "$(cat "$users")" "matchUser" "users: search filters by username/e-mail/role"
    assert_not_contains "$(cat "$users")" 'from "../components/ui/card"' "users: redundant Card wrapper around the table is gone"
    local server="$ROOT/web/frontend/src/pages/Server.tsx"
    assert_contains "$(cat "$server")" "<DataTable labelledBy={t(\"details\")}>" "server details: plain DataTable, no filter/pagination props (fixed property list)"
    assert_contains "$(cat "$server")" "<FilterBar" "server logs: Logs tab opts in to the FilterBar"
    assert_contains "$(cat "$server")" "<PaginationControls" "server logs: Logs tab opts in to PaginationControls"
    assert_contains "$(cat "$server")" "matchLogLine" "server logs: search matches time/source/message"
    assert_contains "$(cat "$server")" 't("logsSourceLabel")' "server logs: source SELECT is the second filter"
    assert_contains "$(cat "$server")" "logSources" "server logs: source options are the distinct parsed sources"
    local sessions="$ROOT/web/frontend/src/components/SessionList.tsx"
    assert_contains "$(cat "$sessions")" "idPrefix" "sessions: idPrefix keeps ids unique across instances"
    assert_contains "$(cat "$sessions")" "<FilterBar" "sessions: same FilterBar as Audit"
    assert_contains "$(cat "$sessions")" "<PaginationControls" "sessions: same PaginationControls as Audit"
    assert_contains "$(cat "$sessions")" "matchSession" "sessions: search filters by device/browser/OS/IP"
    local detail="$ROOT/web/frontend/src/pages/ClientDetail.tsx"
    assert_contains "$(cat "$detail")" "<FilterBar" "client history: standalone FilterBar without a table"
    assert_contains "$(cat "$detail")" "matchConnection" "client history: search filters last connections by date/duration"
    assert_contains "$(cat "$detail")" 't("detail.historyFilterToggle")' "client history: Filter disclosure wired"
    assert_not_contains "$(cat "$detail")" "paginateItems" "client history: capped at 5, no pagination"
    assert_not_contains "$(cat "$ROOT/web/frontend/src/pages/Dashboard.tsx")" "PaginationControls" "dashboard: summary lists stay without pagination"
    assert_not_contains "$(cat "$ROOT/web/frontend/src/pages/Dashboard.tsx")" "<FilterBar" "dashboard: summary lists stay without a filter bar"
}

# test_audit_actors (0.2.17): installer / updater / migrator
# write audit rows as recognizable actors, the agent passes
# the real username as client where it used to pass '' with
# by= buried in the detail, and an empty actor renders as
# "system" in the GUI. The writer itself (cli_audit) is
# exercised for real against a temp base; the call sites are
# source-level assertions (the live rows appear on node1 after
# the next install/update/migrate).
test_audit_actors() {
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "audit actors: sqlite3 is not installed"; return 0; fi
    assert_contains "$(cat "$ROOT/install.sh")" '_audit_install' "actors: install.sh audits the finished install"
    assert_contains "$(cat "$ROOT/install.sh")" 'cli_audit "install" "installer"' "actors: install rows carry the installer actor"
    assert_contains "$(cat "$ROOT/update.sh")" 'cli_audit "update" "updater"' "actors: update rows carry the updater actor"
    assert_contains "$(cat "$ROOT/lib/migrate.sh")" 'cli_audit "migrate" "migrator"' "actors: migrate rows carry the migrator actor"
    assert_contains "$(cat "$ROOT/agent/lib/router.js")" "'settings-change', ctx.identity.username, result.updated" "actors: settings-change passes the username as client, detail as JSON"
    assert_contains "$(cat "$ROOT/agent/lib/router.js")" "'smtp-password-change', ctx.identity.username" "actors: smtp-password-change passes the username as client"
    assert_contains "$(cat "$ROOT/agent/lib/router.js")" "'settings-restart-services', ctx.identity.username" "actors: settings-restart-services passes the username as client"
    assert_contains "$(cat "$ROOT/agent/lib/handlers.js")" "server-\${action}\`, (ctx.identity && ctx.identity.username)" "actors: server actions pass the username as client"
    assert_contains "$(cat "$ROOT/agent/lib/handlers.js")" "'sync', (ctx.identity && ctx.identity.username)" "actors: sync passes the username as client"
    assert_contains "$(cat "$ROOT/agent/lib/audit.js")" "detailToString" "actors: audit logger stores object details as JSON"
    assert_contains "$(cat "$ROOT/agent/lib/audit.js")" "JSON.stringify(detail)" "actors: object details serialize to JSON"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/auditDetails.ts")" "displayAuditActor" "actors: GUI maps an empty actor to system"
    # Functional: cli_audit writes a row with the given actor.
    local tmpbase
    tmpbase="$(mktemp -d)"
    BASE="$tmpbase" bash -c "source \"$ROOT/lib/common.sh\"; source \"$ROOT/lib/agent.sh\"; cli_audit install installer 'version=0.2.17'" >/dev/null 2>&1
    local row
    row="$(sqlite3 "$tmpbase/audit.db" "SELECT action || '|' || client || '|' || detail FROM audit_log;" 2>/dev/null)"
    if [[ "$row" == "install|installer|version=0.2.17" ]]; then pass "actors: cli_audit writes the installer row"; else fail "actors: cli_audit row is '$row' (expected install|installer|version=0.2.17)"; fi
    rm -rf "$tmpbase"
}

# test_list_actions_users_filters_client_tabs (0.2.21, Alex
# 2026-12-11 desktop screenshots): (1) list action buttons
# (Server Logs Refresh, Users Add user, Clients Add client)
# sit in ONE left-aligned row below the FilterBar, directly
# above the table — DataTable's optional `actions` prop —
# never top-right in the PageHeader; non-list header actions
# (Server lifecycle, ClientDetail Back/Revoke) stay. (2) Users
# filters: search + online status + role in the generic
# FilterBar; the online boolean is derived Express-side from
# the session registry (onlineUsernames, functionally checked
# in tests/sessions-check.js; matchers in table-helpers).
# (3) ClientDetail tabs Details | History via the shared Tabs
# + usePersistentTab.
test_list_actions_users_filters_client_tabs() {
    local table="$ROOT/web/frontend/src/components/DataTable.tsx"
    assert_contains "$(cat "$table")" "actions?:" "list actions: DataTable takes an optional actions prop"
    assert_contains "$(cat "$table")" "{actions &&" "list actions: action row renders only when the page opts in"
    assert_contains "$(cat "$table")" "justify-start" "list actions: action row is left-aligned"
    local f_line a_line c_line
    f_line="$(grep -n '{filters &&' "$table" | head -1 | cut -d: -f1)"
    a_line="$(grep -n '{actions &&' "$table" | head -1 | cut -d: -f1)"
    c_line="$(grep -n '<Card' "$table" | head -1 | cut -d: -f1)"
    if [ "$f_line" -lt "$a_line" ] && [ "$a_line" -lt "$c_line" ]; then pass "list actions: row sits below the FilterBar, above the table"; else fail "list actions: row order filters $f_line, actions $a_line, card $c_line"; fi
    local server_page="$ROOT/web/frontend/src/pages/Server.tsx"
    assert_contains "$(cat "$server_page")" 'actions={' "list actions: Server Logs Refresh uses the action row"
    assert_contains "$(cat "$server_page")" 'tc("refresh")' "list actions: Refresh button kept"
    assert_not_contains "$(cat "$server_page")" "justify-end" "list actions: no top-right row left on the Server page"
    local users_page="$ROOT/web/frontend/src/pages/Users.tsx"
    local clients_page="$ROOT/web/frontend/src/pages/Clients.tsx"
    assert_contains "$(cat "$users_page")" 'actions={<Button onClick={() => setAddOpen(true)}>{t("addUser")}</Button>}' "list actions: Add user uses the action row"
    assert_contains "$(cat "$users_page")" '<PageHeader title={t("title")} description={t("description")} />' "list actions: Users PageHeader carries no actions anymore"
    assert_contains "$(cat "$clients_page")" '<PageHeader title={t("title")} description={t("description")} />' "list actions: Clients PageHeader carries no actions anymore"
    assert_contains "$(cat "$clients_page")" 'actions={canCreate ? <Button onClick={() => setAddOpen(true)}>{t("addClient")}</Button> : undefined}' "list actions: Add client uses the action row (permission-gated)"
    assert_contains "$(cat "$server_page")" 't("restart")' "list actions: Server lifecycle buttons stay in the header"
    # Users filters.
    assert_contains "$(cat "$users_page")" "FilterSelect" "users filters: status/role reuse the generic FilterSelect"
    assert_contains "$(cat "$users_page")" 'id="users-status"' "users filters: online-status select wired"
    assert_contains "$(cat "$users_page")" 'id="users-role"' "users filters: role select wired"
    assert_contains "$(cat "$users_page")" 't("statusLabel")' "users filters: status label translated"
    assert_contains "$(cat "$users_page")" 't("statusOnline")' "users filters: Online option translated"
    assert_contains "$(cat "$users_page")" 't("statusOffline")' "users filters: Offline option translated"
    assert_contains "$(cat "$users_page")" 't("roleAll")' "users filters: All-roles option translated"
    assert_contains "$(cat "$users_page")" "matchUserStatus" "users filters: status matcher from tableFilters"
    assert_contains "$(cat "$users_page")" "matchUserRole" "users filters: role matcher from tableFilters"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/tableFilters.ts")" "export function matchUserStatus" "users filters: matchUserStatus lives in the shared helpers"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/tableFilters.ts")" "export function matchUserRole" "users filters: matchUserRole lives in the shared helpers"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/api.ts")" "online?: boolean" "users filters: GuiUser carries the online flag"
    assert_contains "$(cat "$ROOT/web/server/lib/sessions.js")" "function onlineUsernames" "users filters: online derivation lives in the session registry"
    assert_contains "$(cat "$ROOT/web/server/routes/users.js")" "onlineUsernames(config)" "users filters: users list response gains the online boolean"
    assert_contains "$(cat "$ROOT/web/server/routes/users.js")" "requirePermission('users:read')" "users filters: users:read gate unchanged"
    local lang
    for lang in de en ru; do
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/users.json")" '"statusLabel"' "users filters: $lang status label exists"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/users.json")" '"roleAll"' "users filters: $lang role-all label exists"
    done
    # ClientDetail tabs.
    local detail="$ROOT/web/frontend/src/pages/ClientDetail.tsx"
    assert_contains "$(cat "$detail")" 'import { Tabs } from "../components/Tabs";' "client tabs: shared Tabs component reused"
    assert_contains "$(cat "$detail")" 'usePersistentTab(["details", "history"] as const, "details")' "client tabs: Details|History with ?tab= persistence"
    assert_contains "$(cat "$detail")" 'label: t("detail.detailsTitle")' "client tabs: Details tab label reused"
    assert_contains "$(cat "$detail")" 'label: t("detail.historyTitle")' "client tabs: History tab label reused"
    assert_contains "$(cat "$detail")" '{tab === "details" && (' "client tabs: details + profile render in the Details tab"
    assert_contains "$(cat "$detail")" '{tab === "history" && (' "client tabs: history renders in the History tab"
    assert_contains "$(cat "$detail")" 't("detail.showProfile")' "client tabs: profile/QR content kept"
    assert_contains "$(cat "$detail")" 't("detail.historyLastConnections")' "client tabs: history content kept"
    assert_contains "$(cat "$detail")" 'tc("back")' "client tabs: Back stays a header action"
    assert_contains "$(cat "$detail")" 't("revoke")' "client tabs: Revoke stays a header action"
    assert_contains "$(cat "$ROOT/docs/GUI.md")" "action row" "list actions: placement rule documented"
    assert_contains "$(cat "$ROOT/docs/GUI.md")" "onlineUsernames" "users filters: online definition documented"
}

# test_spinner (0.2.21, Alex 2026-12-11: nicer COLORED loading
# spinners, centered, with info what is loading, percent
# inside where real progress exists, everything customizable,
# SPINNER_COLOR appearance setting): ONE generic Spinner
# (components/ui/spinner.tsx) with size/label/percent/color;
# every loading state uses it centered with its label; the
# setting is plumbed through agent EDITABLE + PUBLIC_KEYS +
# both config key lists + /api/branding (round-trip in
# test_gui_api, palette/fallback in spinner-color-check.js).
test_spinner() {
    local spinner="$ROOT/web/frontend/src/components/ui/spinner.tsx"
    assert_file "$spinner" "spinner: the one generic Spinner exists"
    assert_contains "$(cat "$spinner")" "borderTopColor" "spinner: colored border ring"
    assert_contains "$(cat "$spinner")" "--spinner-color" "spinner: color comes from the SPINNER_COLOR variable"
    assert_contains "$(cat "$spinner")" "size?: SpinnerSize" "spinner: size is customizable (sm/md/lg)"
    assert_contains "$(cat "$spinner")" "label?: string" "spinner: label says what is loading"
    assert_contains "$(cat "$spinner")" "percent?: number" "spinner: percent supported for real progress"
    assert_contains "$(cat "$spinner")" "aria-valuenow" "spinner: percent is a real progressbar"
    assert_contains "$(cat "$spinner")" "items-center justify-center" "spinner: labeled spinner is centered"
    assert_contains "$(cat "$spinner")" "never a fake/animated percentage" "spinner: no fake percentages for plain loads"
    # Inventory: animate-spin exists ONLY in the Spinner.
    local stray
    stray="$(grep -rln 'animate-spin' "$ROOT/web/frontend/src" --include='*.tsx' | grep -v 'components/ui/spinner.tsx' || true)"
    if [ -z "$stray" ]; then pass "spinner inventory: no ad-hoc spinner markup outside the generic Spinner"; else fail "spinner inventory: animate-spin outside Spinner: $stray"; fi
    # Every loading state centered with its label.
    local page label
    for pair in "App.tsx loadingApp" "pages/Settings.tsx loadingSettings" "pages/Audit.tsx loadingAudit" \
                "pages/Users.tsx loadingUsers" "pages/Clients.tsx loadingClients" \
                "pages/ClientDetail.tsx loadingClient" "pages/ClientDetail.tsx loadingHistory" \
                "pages/Dashboard.tsx loadingDashboard" "pages/Server.tsx loadingServer" \
                "pages/Account.tsx loadingAccount" "pages/Security.tsx loadingSecurity" \
                "components/SessionList.tsx loadingSessions" "components/TwoFactorSetup.tsx loadingTwoFactor"; do
        page="${pair%% *}"; label="${pair##* }"
        assert_contains "$(cat "$ROOT/web/frontend/src/$page")" "label=" "spinner: $page loading state has a label"
        assert_contains "$(cat "$ROOT/web/frontend/src/$page")" "$label" "spinner: $page says what it loads ($label)"
    done
    assert_not_contains "$(grep -rh '<Spinner />' "$ROOT/web/frontend/src" --include='*.tsx' || true)" "Spinner" "spinner: no bare unlabeled Spinner left"
    # SPINNER_COLOR plumbing (0.2.13 lesson: every list).
    assert_contains "$(cat "$ROOT/agent/lib/settings.js")" "SPINNER_COLOR: {" "spinner: agent EDITABLE validates SPINNER_COLOR"
    assert_contains "$(cat "$ROOT/agent/lib/config.js")" "'SPINNER_COLOR'" "spinner: agent config knows SPINNER_COLOR"
    assert_contains "$(cat "$ROOT/web/server/lib/config.js")" "'SPINNER_COLOR'" "spinner: Express config knows SPINNER_COLOR"
    assert_contains "$(cat "$ROOT/web/server/routes/settings.js")" "'SPINNER_COLOR'" "spinner: PUBLIC_KEYS exposes SPINNER_COLOR read-back"
    assert_contains "$(cat "$ROOT/web/server/app.js")" "spinner_color" "spinner: branding returns spinner_color pre-login"
    assert_contains "$(cat "$ROOT/web/frontend/src/pages/Settings.tsx")" '"SPINNER_COLOR",' "spinner: Settings form saves SPINNER_COLOR"
    assert_contains "$(cat "$ROOT/web/frontend/src/pages/Settings.tsx")" "spinnerColorField" "spinner: Appearance tab has the color field"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/spinnerColor.ts")" "resolveSpinnerColor" "spinner: frontend resolver with brand fallback"
    assert_contains "$(cat "$ROOT/web/frontend/src/App.tsx")" "applySpinnerColor(branding.spinner_color)" "spinner: logged-in app applies the branding color"
    assert_contains "$(cat "$ROOT/web/frontend/src/pages/Login.tsx")" "applySpinnerColor(b.spinner_color)" "spinner: login page applies the branding color pre-login"
    local lang
    for lang in de en ru; do
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/settings.json")" '"spinnerColorLabel"' "spinner: $lang setting label exists"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/common.json")" '"loadingSettings"' "spinner: $lang loading labels exist"
    done
    if ! command -v node >/dev/null 2>&1; then fail "spinner: node is not installed"; return 0; fi
    local out count
    out="$(node "$ROOT/tests/spinner-color-check.js" 2>&1)" || { printf '%s\n' "$out"; fail "spinner: palette check failed"; return 0; }
    count="$(printf '%s' "$out" | grep -c '^\[PASS\]')"
    PASS=$((PASS + count))
    printf '%s\n' "$out" | grep '^\[PASS\]'
}

# test_prefs_gui (0.2.16): the language/theme model in the
# frontend — user prefs on Account, app defaults in Settings,
# resolution order + one-time adoption in App, temporary
# pre-login controls. Source-level assertions (the round-trip
# is covered by test_user_preferences).
test_prefs_gui() {
    local account="$ROOT/web/frontend/src/pages/Account.tsx"
    assert_contains "$(cat "$account")" "api.updatePreferences" "prefs gui: Account saves through updatePreferences"
    assert_contains "$(cat "$account")" 't("appearance.language.appDefault")' "prefs gui: Account language select offers App-Sprache"
    assert_contains "$(cat "$account")" 't("appearance.theme.appDefault")' "prefs gui: Account theme select offers App-Theme"
    assert_contains "$(cat "$account")" "resolveLanguage" "prefs gui: Account applies the resolved language after save"
    assert_contains "$(cat "$account")" "resolveTheme" "prefs gui: Account applies the resolved theme after save"
    assert_not_contains "$(cat "$account")" "LanguageSwitcher" "prefs gui: Account no longer renders the shared LanguageSwitcher"
    assert_not_contains "$(cat "$account")" "useTheme()" "prefs gui: Account no longer reads the theme from localStorage"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/de/account.json")" "Gilt nur für dein Konto" "prefs gui: Account hints say the setting is user-scoped"
    local settings="$ROOT/web/frontend/src/pages/Settings.tsx"
    assert_contains "$(cat "$settings")" '"APP_LANGUAGE",' "prefs gui: APP_LANGUAGE is saved with the settings form"
    assert_contains "$(cat "$settings")" '"APP_THEME",' "prefs gui: APP_THEME is saved with the settings form"
    assert_contains "$(cat "$settings")" "appLanguageField()" "prefs gui: General tab renders the app-default language select"
    assert_contains "$(cat "$settings")" "appThemeField()" "prefs gui: Appearance tab renders the app-default theme select"
    assert_not_contains "$(cat "$settings")" "LanguageSwitcher" "prefs gui: Settings no longer renders the shared LanguageSwitcher"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/de/settings.json")" "Standard für die ganze App" "prefs gui: Settings hints say the setting is the app-wide default"
    assert_contains "$(cat "$ROOT/agent/lib/settings.js")" "APP_LANGUAGE: {" "prefs gui: agent validates APP_LANGUAGE"
    assert_contains "$(cat "$ROOT/agent/lib/settings.js")" "APP_THEME: {" "prefs gui: agent validates APP_THEME"
    assert_contains "$(cat "$ROOT/web/server/routes/settings.js")" "'APP_LANGUAGE'" "prefs gui: Express exposes APP_LANGUAGE in the settings read-back"
    assert_contains "$(cat "$ROOT/web/server/routes/settings.js")" "'APP_THEME'" "prefs gui: Express exposes APP_THEME in the settings read-back"
    assert_contains "$(cat "$ROOT/web/server/app.js")" "app_language" "prefs gui: branding returns the app language"
    assert_contains "$(cat "$ROOT/web/server/app.js")" "app_theme" "prefs gui: branding returns the app theme"
    assert_contains "$(cat "$ROOT/web/frontend/src/App.tsx")" "PreferencesApplier" "prefs gui: App applies the logged-in user's prefs"
    assert_contains "$(cat "$ROOT/web/frontend/src/App.tsx")" "readStoredLanguage" "prefs gui: App adopts a legacy stored language once"
    assert_contains "$(cat "$ROOT/web/frontend/src/App.tsx")" "readStoredTheme" "prefs gui: App adopts a legacy stored theme once"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/preferences.ts")" "resolveLanguage" "prefs gui: resolution order lives in preferences.ts"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/preferences.ts")" "resolveTheme" "prefs gui: theme resolution mirrors language resolution"
    assert_contains "$(cat "$ROOT/web/frontend/src/pages/Login.tsx")" "<LanguageSwitcher persist={false} />" "prefs gui: login switcher is temporary (does not persist)"
    assert_contains "$(cat "$ROOT/web/frontend/src/pages/ForgotPassword.tsx")" "<LanguageSwitcher persist={false} />" "prefs gui: forgot-password switcher is temporary (does not persist)"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/LanguageSwitcher.tsx")" "persist" "prefs gui: LanguageSwitcher supports a non-persisting mode"
}

# test_server_tabs_logs: the Server page shows Details | Logs
# tabs (0.2.6); the raw `wg show` Status card is gone (it
# duplicated the Details card and the Clients page), and the
# Logs are a real table — one row per journal line (Zeit |
# Quelle | Meldung) — instead of a monospace <pre> block. The
# server-show API endpoint still returns the data (the CLI
# uses it); only the frontend stopped rendering the card.
test_server_tabs_logs() {
    local page="$ROOT/web/frontend/src/pages/Server.tsx"
    assert_contains "$(cat "$page")" "<Tabs" "server: tab bar rendered"
    assert_contains "$(cat "$page")" 'id: "details"' "server: Details tab exists"
    assert_contains "$(cat "$page")" 'id: "logs"' "server: Logs tab exists"
    assert_not_contains "$(cat "$page")" 't("status")' "server: no Status card rendered"
    assert_not_contains "$(cat "$page")" "api.serverStatus()" "server: Status card fetch removed"
    assert_contains "$(cat "$page")" "parseLogLine(line)" "server: log lines are parsed into table rows"
    assert_contains "$(cat "$page")" "<DataTable labelledBy={t(\"logs\")}" "server: logs render as a table"
    assert_contains "$(cat "$page")" "t(\"logTime\")" "server: logs table has a Zeit column"
    assert_contains "$(cat "$page")" "t(\"logSource\")" "server: logs table has a Quelle column"
    assert_contains "$(cat "$page")" "t(\"logMessage\")" "server: logs table has a Meldung column"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/api.ts")" "serverStatus: ()" "api: serverStatus helper still exists for the CLI path"
    assert_not_contains "$(cat "$ROOT/web/frontend/src/locales/de/server.json")" '"status"' "i18n: server status key removed"
}

# test_server_details_agent_rows: the Server page Details tab
# shows the three unique rows from the removed Settings
# Overview tab (0.2.8) — agent bind address, GUI enabled,
# agent version — and NOTHING else from it. Interface, server
# IP, network, listen port, endpoint and base path already
# lived in Details, so each must appear exactly once (no
# blind copy, no duplicates). The agent adds its bind address
# and version to the server-show response itself (the CLI
# does not emit them); the GUI derives "reachable" from the
# successful server-show call, so no unreachable branch
# exists on this page.
test_server_details_agent_rows() {
    local page="$ROOT/web/frontend/src/pages/Server.tsx"
    assert_contains "$(cat "$page")" 't("agentBind")' "server details: agent bind address row present"
    assert_contains "$(cat "$page")" 't("guiEnabled")' "server details: GUI enabled row present"
    assert_contains "$(cat "$page")" 't("agentTitle")' "server details: agent row present"
    assert_contains "$(cat "$page")" 't("agentReachable")' "server details: agent reachable badge present"
    assert_contains "$(cat "$page")" "show.agent_bind" "server details: agent bind address from server-show"
    assert_contains "$(cat "$page")" "show.gui_enabled" "server details: GUI enabled from server-show"
    assert_contains "$(cat "$page")" "show.agent_version" "server details: agent version from server-show"
    assert_contains "$(cat "$ROOT/agent/lib/handlers.js")" "agent_bind: config.AGENT_BIND" "agent: server-show adds the agent bind address"
    assert_contains "$(cat "$ROOT/agent/lib/handlers.js")" "agent_version: config.VERSION" "agent: server-show adds the agent version"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/api.ts")" "agent_bind: string;" "api: ServerShow carries agent_bind"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/api.ts")" "agent_version: string;" "api: ServerShow carries agent_version"
    local key n
    for key in interface serverIp network listenPort endpoint basePath; do
        n="$(grep -c "t(\"$key\")" "$page" || true)"
        if [[ "$n" == "1" ]]; then pass "server details: $key appears exactly once"; else fail "server details: $key appears $n times (expected 1)"; fi
    done
    for lang in de en ru; do
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/server.json")" '"agentBind"' "i18n: $lang server.json has agentBind"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/server.json")" '"agentBindLocked"' "i18n: $lang server.json has agentBindLocked"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/server.json")" '"guiEnabled"' "i18n: $lang server.json has guiEnabled"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/server.json")" '"agentTitle"' "i18n: $lang server.json has agentTitle"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/server.json")" '"agentReachable"' "i18n: $lang server.json has agentReachable"
        assert_not_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/settings.json")" '"overview"' "i18n: $lang settings.json has no Overview tab"
        assert_not_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/settings.json")" '"configTitle"' "i18n: $lang settings.json has no overview card title"
    done
    local submit_n
    submit_n="$(grep -c 'type="submit"' "$ROOT/web/frontend/src/pages/Settings.tsx" || true)"
    if [[ "$submit_n" == "1" ]]; then pass "settings: exactly one save button, under the editable tabs only"; else fail "settings: save button appears $submit_n times (expected 1)"; fi
}

# test_server_details_table: the Server page Details tab is a
# real table (0.2.9, Alex: "Muss eine echte Tabelle sein!") —
# the definition-list card rendered the Agent bind address row
# awkwardly on a phone (label, value on its own line, then the
# long note below). Same DataTable as the Logs tab: Eigenschaft
# | Wert header, all 13 rows in the same order, values
# whitespace-nowrap so the endpoint never wraps letter by
# letter; only the agent-bind note wraps normally as a second
# line in the value cell. No <dl>/<dt>/<dd> left on this page.
test_server_details_table() {
    local page="$ROOT/web/frontend/src/pages/Server.tsx"
    assert_contains "$(cat "$page")" '<DataTable labelledBy={t("details")}>' "server details: real table (DataTable)"
    assert_contains "$(cat "$page")" 't("detailProperty")' "server details: Eigenschaft column header"
    assert_contains "$(cat "$page")" 't("detailValue")' "server details: Wert column header"
    assert_contains "$(cat "$page")" "<TableHeader>" "server details: table has a header row"
    assert_contains "$(cat "$page")" "<TableBody>" "server details: table has a body"
    assert_contains "$(cat "$page")" "whitespace-nowrap" "server details: values do not wrap letter by letter"
    assert_not_contains "$(cat "$page")" "<dl>" "server details: no definition list left"
    assert_not_contains "$(cat "$page")" "DetailRow" "server details: no DetailRow component left"
    assert_not_contains "$(cat "$page")" "<dt" "server details: no <dt> left"
    assert_not_contains "$(cat "$page")" "<dd" "server details: no <dd> left"
    assert_contains "$(cat "$page")" 't("agentBindLocked")' "server details: agent note kept in the value cell"
    assert_contains "$(cat "$page")" "max-w-72" "server details: note width capped so the table stays narrow"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/DataTable.tsx")" "overflow-x-auto" "table: scroll container present"
    local prev=0 n
    for key in interface state serverIp network listenPort endpoint clientDns ipForwarding managedClients basePath agentBind guiEnabled agentTitle; do
        n="$(grep -n "t(\"$key\")" "$page" | head -1 | cut -d: -f1)"
        if [[ -n "$n" && "$n" -gt "$prev" ]]; then pass "server details: row $key present in order"; else fail "server details: row $key missing or out of order (line $n after $prev)"; fi
        prev="$n"
    done
    for lang in de en ru; do
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/server.json")" '"detailProperty"' "i18n: $lang server.json has detailProperty"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/server.json")" '"detailValue"' "i18n: $lang server.json has detailValue"
    done
}

# test_login_split: the login page follows the TailAdmin
# sign-in (0.2.6) — split screen, form on the left on a plain
# background (no card), dark-navy branded panel with the grid
# pattern on the right, theme toggle on the page. Deliberately
# NOT copied: Google/X buttons, a Sign Up link, a "Back to
# dashboard" link, and a "Keep me logged in" checkbox (that
# would need a real longer session lifetime — a security
# decision that has not been approved — so no decorative
# checkbox that does nothing).
test_login_split() {
    local login="$ROOT/web/frontend/src/pages/Login.tsx"
    assert_contains "$(cat "$login")" "lg:w-1/2" "login: split layout (form half)"
    assert_contains "$(cat "$login")" "bg-indigo-950" "login: dark-navy branded panel"
    assert_contains "$(cat "$login")" "hidden w-1/2" "login: branded panel hidden below lg"
    assert_not_contains "$(cat "$login")" "<Card" "login: no card around the form"
    assert_contains "$(cat "$login")" "useTheme()" "login: theme toggle present"
    assert_contains "$(cat "$login")" ".branding()" "login: branding loaded from the public endpoint"
    assert_contains "$(cat "$login")" 't("login.tagline")' "login: branded panel has a tagline"
    assert_not_contains "$(cat "$login")" "Google" "login: no Google sign-in button"
    assert_not_contains "$(cat "$login")" "Sign Up" "login: no sign-up link"
    assert_not_contains "$(cat "$login")" "Back to dashboard" "login: no back-to-dashboard link"
    assert_not_contains "$(cat "$login")" "Keep me logged in" "login: no decorative remember-me checkbox"
    assert_not_contains "$(cat "$login")" "toast.success" "login: login success gets no toast"
}

# test_modal_tailadmin: modals follow the TailAdmin pattern
# (0.2.6) — form modals are wide (~max-w-2xl) with paired
# fields in a two-column grid, the generated-password dialog
# has its own divider section, the overlay is a light frosted
# scrim (not a black wall), and the ConfirmDialog YES gate
# reads as a deliberate muted-red gate, not a broken button.
# The YES gate behavior itself is unchanged.
test_modal_tailadmin() {
    local dialog="$ROOT/web/frontend/src/components/ui/dialog.tsx"
    assert_contains "$(cat "$dialog")" "bg-black/30" "modal: overlay scrim is light, not a black wall"
    assert_contains "$(cat "$dialog")" "backdrop-blur-md" "modal: overlay blur is strong (frosted glass)"
    assert_not_contains "$(cat "$dialog")" "backdrop-blur-xs" "modal: 2px overlay blur is gone"
    assert_not_contains "$(cat "$dialog")" "bg-black/50" "modal: heavy overlay scrim is gone"
    local users="$ROOT/web/frontend/src/pages/Users.tsx"
    assert_contains "$(cat "$users")" '<DialogContent className="sm:max-w-2xl">' "modal: add-user dialog is wide"
    assert_contains "$(cat "$users")" 'grid gap-4 sm:grid-cols-2' "modal: add-user fields pair up in two columns"
    assert_contains "$(cat "$users")" 'border-t border-gray-200 pt-4' "modal: generated-password dialog has its own divider section"
    assert_contains "$(cat "$ROOT/web/frontend/src/pages/Clients.tsx")" '<DialogContent className="sm:max-w-2xl">' "modal: add-client dialog is wide"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/ConfirmDialog.tsx")" "disabled:bg-red-300" "modal: YES-gate button reads as a deliberate gate"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/ConfirmDialog.tsx")" 'typed.trim().toUpperCase() === "YES"' "modal: YES gate still enforced"
}

# test_history: session inference and traffic math for the
# per-peer connection history (0.2.7, agent/lib/history.js).
# Pure functions, checked by tests/history-check.js: a session
# is a maximal run of samples whose handshake is at most
# 3 minutes old (rekeys do not count as sessions), its length
# is (last - first) + one 5-minute interval; traffic deltas
# treat a counter decrease as a reset, never negative.
test_history() {
    if ! command -v node >/dev/null 2>&1; then fail "history: node is not installed"; return 0; fi
    local out
    out="$(node "$ROOT/tests/history-check.js" 2>&1)" || { printf '%s\n' "$out"; fail "history: math check failed"; return 0; }
    local count
    count="$(printf '%s' "$out" | grep -c '^\[PASS\]')"
    PASS=$((PASS + count))
    printf '%s\n' "$out" | grep '^\[PASS\]'
}

# test_client_history: the per-peer connection history API
# (0.2.7). The agent samples `wg show dump` every 5 minutes
# into <base>/history.db; GET /api/v1/clients/:name/history
# returns samples, derived stats (sessions, connected
# minutes, last connections) and the per-interval traffic
# series. Permission is clients:read (Dual-Check: Express
# first, agent authoritatively). A counter decrease is a
# reset, never negative traffic.
test_client_history() {
    if ! command -v node >/dev/null 2>&1; then fail "client history: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "client history: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\n' >> "$BASE/installer.conf"
    local port=51899
    local token out status body
    local mgr_id usr_id mgr_idt usr_idt
    local agent_pid=""

    api() { node "$ROOT/tests/agent_http.js" "$port" "$1" "$2" "${3:-}" "${4:-}" "${5:-}"; }
    sign() { node "$ROOT/tests/agent_identity.js" "$BASE/agent-identity-secret" "$1" "$2" "$3" "${4:-}"; }
    split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | tail -n +2)"
    }
    start_agent() {
        WG_AGENT_CLI="$ROOT/bin/wireguard" WG_HISTORY_INTERVAL_MS=2000 node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_agent() {
        if [[ -n "${agent_pid:-}" ]]; then
            kill "$agent_pid" 2>/dev/null || true
            wait "$agent_pid" 2>/dev/null || true
            agent_pid=""
        fi
    }

    token="$(wg_cli agent token-create 2>/dev/null | tail -n 1)"
    ensure_superadmin
    wg_cli user create mgr --role manager --password 'MgrPass123' --email 'mgr@example.com' >/dev/null 2>&1
    wg_cli user create usr --role user --password 'UsrPass123' --email 'usr@example.com' >/dev/null 2>&1
    mgr_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='mgr';")"
    usr_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='usr';")"
    mgr_idt="$(sign "$mgr_id" mgr manager)"
    usr_idt="$(sign "$usr_id" usr user)"
    if ! start_agent; then fail "history: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi

    # Manager creates a client; the sampler picks the peer up
    # from the mock dump on its own timer.
    out="$(api POST /api/v1/clients "$token" "$mgr_idt" '{}')"; split "$out"
    assert_exit "$status" 200 "history: manager creates a client (200)"
    local created_name created_ip
    created_name="$(printf '%s' "$body" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')"
    created_ip="$(printf '%s' "$body" | sed -n 's/.*"tunnel_ip":"\([^"]*\)".*/\1/p')"
    local pubkey
    pubkey="$(cat "$BASE/clients/$created_name/public.key")"
    # The mock `wg` reports peers from $MOCK_STATE/peers — the
    # simulated live interface. The CLI's `add` writes the
    # config and client files but never calls `wg set` in the
    # mock, so the peer line has to be seeded here, the way a
    # real `wg show dump` would list the peer once the
    # interface has it.
    printf '%s\t%s\n' "$pubkey" "$created_ip/32" >> "$MOCK_STATE/peers"

    # Sampler smoke test: the agent writes rows by itself.
    local sampled=0
    local _
    for _ in $(seq 1 50); do
        sampled="$(sqlite3 "$BASE/history.db" "SELECT COUNT(*) FROM peer_samples WHERE public_key='$pubkey';" 2>/dev/null || echo 0)"
        if [[ "$sampled" -gt 0 ]]; then break; fi
        sleep 0.2
    done
    [[ "$sampled" -gt 0 ]] && pass "history: sampler writes rows for the peer" || fail "history: sampler writes rows for the peer (0 rows after 10s)"

    # Deterministic fixture: replace the sampler rows with known
    # samples — two sessions (60+55 min ago, 10+5+0 min ago),
    # one offline sample in between, counters only growing.
    sqlite3 "$BASE/history.db" "DELETE FROM peer_samples WHERE public_key='$pubkey';"
    t() { date -u -d "$1" '+%Y-%m-%d %H:%M:%S'; }
    sqlite3 "$BASE/history.db" "INSERT INTO peer_samples (public_key, sampled_at, handshake_at, transfer_rx, transfer_tx) VALUES \
      ('$pubkey', '$(t '-60 minutes')', '$(t '-61 minutes')', 1000, 2000), \
      ('$pubkey', '$(t '-55 minutes')', '$(t '-56 minutes')', 1500, 2600), \
      ('$pubkey', '$(t '-50 minutes')', NULL, 1500, 2600), \
      ('$pubkey', '$(t '-10 minutes')', '$(t '-11 minutes')', 2000, 3000), \
      ('$pubkey', '$(t '-5 minutes')', '$(t '-6 minutes')', 2300, 3000), \
      ('$pubkey', '$(t '-0 minutes')', '$(t '-1 minutes')', 2300, 3100);"

    out="$(api GET "/api/v1/clients/$created_name/history?days=7" "$token" "$mgr_idt")"; split "$out"
    assert_exit "$status" 200 "history: manager reads the history (200)"
    assert_contains "$body" '"sessions":2' "history: 2 sessions"
    assert_contains "$body" '"connected_minutes":25' "history: 25 connected minutes"
    assert_contains "$body" '"samples":' "history: samples returned"
    # 6 samples -> 5 traffic points; deltas 500/600, 0/0, 500/400, 300/0, 0/100.
    assert_contains "$body" '"rx_bytes":500' "history: traffic delta 500 rx"
    assert_contains "$body" '"tx_bytes":600' "history: traffic delta 600 tx"
    assert_contains "$body" '"days":7' "history: days echoed"

    # days clamps to 1..90.
    out="$(api GET "/api/v1/clients/$created_name/history?days=200" "$token" "$mgr_idt")"; split "$out"
    assert_exit "$status" 200 "history: days=200 still 200"
    assert_contains "$body" '"days":90' "history: days clamped to 90"

    # Permission: the `user` role may not read client history.
    out="$(api GET "/api/v1/clients/$created_name/history" "$token" "$usr_idt")"; split "$out"
    assert_exit "$status" 403 "history: user may not read client history (403)"

    # Unknown client -> 404.
    out="$(api GET "/api/v1/clients/no-such-client/history" "$token" "$mgr_idt")"; split "$out"
    assert_exit "$status" 404 "history: unknown client -> 404"

    # A peer with no samples yet: empty stats, no crash. The
    # peer line is removed from the mock dump first, so the
    # sampler cannot re-add rows between the DELETE and the GET.
    out="$(api POST /api/v1/clients "$token" "$mgr_idt" '{}')"; split "$out"
    local second_name second_pub
    second_name="$(printf '%s' "$body" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')"
    second_pub="$(cat "$BASE/clients/$second_name/public.key")"
    grep -v -F "$second_pub" "$MOCK_STATE/peers" > "$MOCK_STATE/peers.tmp" && mv "$MOCK_STATE/peers.tmp" "$MOCK_STATE/peers"
    sqlite3 "$BASE/history.db" "DELETE FROM peer_samples WHERE public_key='$second_pub';"
    out="$(api GET "/api/v1/clients/$second_name/history" "$token" "$mgr_idt")"; split "$out"
    assert_exit "$status" 200 "history: peer without samples -> 200"
    assert_contains "$body" '"sessions":0' "history: no samples means 0 sessions"

    stop_agent
    teardown_env
}

# test_client_history_ui: the Client Detail page shows the
# history (0.2.7) — stats row, dependency-free SVG traffic
# chart, last connections — with a 7/30/90-day selector. The
# chart is plain SVG (TrafficChart.tsx): the TailAdmin demo
# charts use ApexCharts, but vendoring that library for one
# small chart would add weight to an offline GUI.
test_client_history_ui() {
    local page="$ROOT/web/frontend/src/pages/ClientDetail.tsx"
    assert_contains "$(cat "$page")" "api.clientHistory(name, historyDays)" "history ui: detail page fetches the history"
    assert_contains "$(cat "$page")" "<TrafficChart" "history ui: traffic chart rendered"
    assert_contains "$(cat "$page")" "t(\"detail.historyTitle\")" "history ui: history card title"
    assert_contains "$(cat "$page")" "history.stats.sessions" "history ui: sessions stat shown"
    assert_contains "$(cat "$page")" "history.stats.connected_minutes" "history ui: connected time shown"
    assert_contains "$(cat "$page")" "history.stats.last_connections" "history ui: last connections shown"
    assert_contains "$(cat "$page")" "historyDays7" "history ui: 7/30/90-day selector"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/TrafficChart.tsx")" "<svg" "history ui: chart is SVG"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/TrafficChart.tsx")" "viewBox" "history ui: chart scales to any width"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/TrafficChart.tsx")" "downsample" "history ui: long ranges are bucketed"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/api.ts")" "clientHistory:" "history ui: api client has clientHistory"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/api.ts")" "interface ClientHistory" "history ui: ClientHistory type"
    assert_not_contains "$(cat "$ROOT/web/frontend/package.json")" "apexcharts" "history ui: no ApexCharts dependency"
    assert_not_contains "$(cat "$ROOT/web/frontend/package.json")" "recharts" "history ui: no Recharts dependency"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/de/clients.json")" "historyTitle" "history ui: history strings exist (de)"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/en/clients.json")" "historyTitle" "history ui: history strings exist (en)"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/ru/clients.json")" "historyTitle" "history ui: history strings exist (ru)"
}

# test_client_details_table: the Client Detail page details
# card is a real table too (0.2.9, Alex: "Ja, Client-Detail
# auch") — same DataTable, Eigenschaft | Wert header, all 7
# rows in the same order, values whitespace-nowrap. The public
# key is the one exception: it is a single long token, so its
# cell keeps break-all wrapping instead — nowrap would make the
# table ~600px wide on a phone for one value. The history card
# is untouched (stats, traffic chart, last connections still
# use DetailRow — that list is not a details table).
test_client_details_table() {
    local page="$ROOT/web/frontend/src/pages/ClientDetail.tsx"
    assert_contains "$(cat "$page")" '<DataTable labelledBy={t("detail.detailsTitle")} title={t("detail.detailsTitle")}>' "client details: real table (DataTable) with Details heading"
    assert_contains "$(cat "$page")" 't("detail.tableProperty")' "client details: Eigenschaft column header"
    assert_contains "$(cat "$page")" 't("detail.tableValue")' "client details: Wert column header"
    assert_contains "$(cat "$page")" "<TableHeader>" "client details: table has a header row"
    assert_contains "$(cat "$page")" "whitespace-nowrap" "client details: values do not wrap letter by letter"
    assert_contains "$(cat "$page")" 'className="font-mono text-xs break-all"' "client details: public key wraps (break-all, not nowrap)"
    assert_contains "$(cat "$page")" "client.public_key" "client details: public key value present"
    assert_contains "$(cat "$page")" "DetailRow key={c.started_at}" "client details: history last-connections still use DetailRow"
    local dl_n
    dl_n="$(grep -c "<dl>" "$page" || true)"
    if [[ "$dl_n" == "1" ]]; then pass "client details: exactly one <dl> left (history last-connections only)"; else fail "client details: <dl> appears $dl_n times (expected 1, history only)"; fi
    local prev=0 n
    for key in tunnelIp status lastHandshake received sent endpoint publicKey; do
        n="$(grep -n "t(\"detail.$key\")" "$page" | head -1 | cut -d: -f1)"
        if [[ -n "$n" && "$n" -gt "$prev" ]]; then pass "client details: row $key present in order"; else fail "client details: row $key missing or out of order (line $n after $prev)"; fi
        prev="$n"
    done
    for lang in de en ru; do
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/clients.json")" '"tableProperty"' "i18n: $lang clients.json has tableProperty"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/clients.json")" '"tableValue"' "i18n: $lang clients.json has tableValue"
    done
}

# test_placeholder_texts: the GUI shows no placeholder copy
# (0.2.7) — no CLI command syntax, no internal file names or
# server paths in any user-visible locale string, in any
# language. Code comments and docs/ are not in scope (they
# are not shown to the user); this sweep covers the locale
# files and the page/component sources. The first-login
# security warnings are GONE with the force (0.2.11): the
# dashboard alert warns instead, and the skip keys
# (skipConfirmDescription, skipped) were removed with the gate.
test_placeholder_texts() {
    local hits
    hits="$(grep -rE 'wireguard (user|sync|create|reset-password)|installer\.conf|users\.db|wg0\.conf|install\.sh|/etc/wireguard|/etc/' "$ROOT/web/frontend/src/locales/" || true)"
    if [[ -z "$hits" ]]; then pass "placeholder: no CLI/file mentions in any locale"; else fail "placeholder: CLI/file mentions left in locales: $hits"; fi
    for lang in de en ru; do
        assert_not_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/auth.json")" "noSelfRegistration" "placeholder: noSelfRegistration key gone ($lang)"
        assert_not_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/auth.json")" "skipConfirmDescription" "placeholder: first-login skip key gone ($lang)"
        assert_not_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/auth.json")" "skipped" "placeholder: first-login skipped key gone ($lang)"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/auth.json")" "emailHint" "placeholder: placeholder e-mail hint kept ($lang)"
    done
    assert_not_contains "$(cat "$ROOT/web/frontend/src/pages/Login.tsx")" "noSelfRegistration" "placeholder: login page does not render the note"
    assert_not_contains "$(cat "$ROOT/web/frontend/src/locales/de/auth.json")" "wireguard user reset-password" "placeholder: forgot-password text has no command (de)"
    assert_not_contains "$(cat "$ROOT/web/frontend/src/locales/de/settings.json")" "installer.conf" "placeholder: settings description has no file name (de)"
    assert_not_contains "$(cat "$ROOT/web/frontend/src/locales/de/users.json")" "users.db" "placeholder: users description has no file name (de)"
}

# test_cli_user_set_role: `wireguard user set-role` (CLI fallback for the
# GUI role editor), `wireguard user set-email`, `wireguard user create-role` and
# the last-superadmin guard on the CLI path.
test_cli_user_set_role() {
    if ! command -v node >/dev/null 2>&1; then fail "cli user set-role: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "cli user set-role: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\n' >> "$BASE/installer.conf"
    local out
    ensure_superadmin
    out="$(wg_cli user create alice --role user --password 'AlicePass123' --email 'alice@example.com' 2>&1)"
    assert_contains "$out" "User created: alice" "cli: user create alice"
    out="$(wg_cli user set-role alice --role manager 2>&1)"
    assert_contains "$out" "role: manager" "cli: user set-role alice -> manager"
    out="$(wg_cli user list 2>&1)"
    assert_contains "$out" "LAST LOGIN" "cli: user list shows the last-login column"
    assert_contains "$out" "alice" "cli: user list contains alice"
    out="$(wg_cli user set-role superadmin --role manager 2>&1)"; local rc=$?
    assert_contains "$out" "The master user role cannot be changed" "cli: cannot change the master user role"
    [[ "$rc" != "0" ]] && pass "cli: changing the master user role exits non-zero" || fail "cli: changing the master user role exits non-zero"
    out="$(wg_cli user set-role ghost --role manager 2>&1)"
    assert_contains "$out" "User not found" "cli: set-role for unknown user rejected"
    out="$(wg_cli user set-role alice --role admin 2>&1)"
    assert_contains "$out" "Unknown role" "cli: retired role admin rejected"
    # E-mail via the CLI: set, invalid rejected, empty rejected
    # (an address can never be cleared — every user must have one).
    out="$(wg_cli user set-email alice alice@example.com 2>&1)"
    assert_contains "$out" "alice@example.com" "cli: set-email stores the address"
    out="$(wg_cli user list 2>&1)"
    assert_contains "$out" "alice@example.com" "cli: user list shows the e-mail"
    out="$(wg_cli user set-email alice not-an-email 2>&1)"
    assert_contains "$out" "Invalid e-mail" "cli: invalid e-mail rejected"
    out="$(wg_cli user set-email alice '' 2>&1)"; rc=$?
    assert_contains "$out" "E-mail address is required" "cli: empty e-mail rejected"
    [[ "$rc" != "0" ]] && pass "cli: empty e-mail exits non-zero" || fail "cli: empty e-mail exits non-zero"
    out="$(wg_cli user create noemail --role user --password 'NoMailPass123' 2>&1)"; rc=$?
    assert_contains "$out" "Usage" "cli: create without e-mail shows usage"
    [[ "$rc" != "0" ]] && pass "cli: create without e-mail exits non-zero" || fail "cli: create without e-mail exits non-zero"
    # Custom roles are data: create one, use it, list it.
    out="$(wg_cli user create-role operator --permissions server:restart 2>&1)"
    assert_contains "$out" "Role created: operator" "cli: create-role operator"
    out="$(wg_cli user list-roles 2>&1)"
    assert_contains "$out" "operator" "cli: list-roles shows the custom role"
    out="$(wg_cli user create bob --role operator --password 'BobPass123' --email 'bob@example.com' 2>&1)"
    assert_contains "$out" "User created: bob" "cli: user create with a custom role"
    out="$(wg_cli user create carol --role admin --password 'CarolPass123' --email 'carol@example.com' 2>&1)"
    assert_contains "$out" "Unknown role" "cli: user create with retired role admin rejected"
    teardown_env
}

# test_master_user_immunity: the master user (0.2.5, Alex
# 2026-12-10). The initial superadmin is the ONE superadmin,
# identified by the is_master flag — not by id (1, AUTOINCREMENT,
# never 0) and not by username (renamable). Rules, enforced as
# DATA rules in agent/lib/users.js so the CLI enforces them
# exactly like the agent API: the master cannot be deleted by
# anyone, his role cannot be changed, no second superadmin can
# be created (create or role change), and other admins cannot
# edit his profile — while the master himself can still change
# his own password, username and e-mail.
test_master_user_immunity() {
    if ! command -v node >/dev/null 2>&1; then fail "master: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "master: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\n' >> "$BASE/installer.conf"
    local port=51899
    local token out status body
    local super_id mgr_id usr_id super_idt mgr_idt usr_idt
    local agent_pid=""

    api() { node "$ROOT/tests/agent_http.js" "$port" "$1" "$2" "${3:-}" "${4:-}" "${5:-}"; }
    sign() { node "$ROOT/tests/agent_identity.js" "$BASE/agent-identity-secret" "$1" "$2" "$3" "${4:-}"; }
    split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | tail -n +2)"
    }
    start_agent() {
        WG_AGENT_CLI="$ROOT/bin/wireguard" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_agent() {
        if [[ -n "${agent_pid:-}" ]]; then
            kill "$agent_pid" 2>/dev/null || true
            wait "$agent_pid" 2>/dev/null || true
            agent_pid=""
        fi
    }

    token="$(wg_cli agent token-create 2>/dev/null | tail -n 1)"
    ensure_superadmin
    wg_cli user create mgr --role manager --password 'MgrPass123' --email 'mgr@example.com' >/dev/null 2>&1
    wg_cli user create usr --role user --password 'UsrPass123' --email 'usr@example.com' >/dev/null 2>&1
    super_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='superadmin';")"
    mgr_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='mgr';")"
    usr_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='usr';")"
    super_idt="$(sign "$super_id" superadmin superadmin)"
    mgr_idt="$(sign "$mgr_id" mgr manager)"
    usr_idt="$(sign "$usr_id" usr user)"
    if ! start_agent; then fail "master: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi

    # The master flag: is_master=1 on the initial superadmin, id 1.
    assert_exit "$(sqlite3 "$BASE/users.db" "SELECT is_master FROM users WHERE username='superadmin';")" 1 "master: initial superadmin is the master"
    assert_exit "$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='superadmin';")" 1 "master: superadmin id is 1, not 0"
    # No second superadmin — not via create (API + CLI), not via
    # role change (API + CLI).
    out="$(api POST /api/v1/users "$token" "$mgr_idt" '{"username":"second","role":"superadmin","password":"SecondPass1","email":"second@example.com"}')"; split "$out"
    assert_exit "$status" 400 "master: second superadmin refused via API (400)"
    assert_contains "$body" "only one superadmin" "master: second superadmin error names the rule"
    out="$(api PATCH /api/v1/users/usr "$token" "$mgr_idt" '{"role":"superadmin"}')"; split "$out"
    assert_exit "$status" 400 "master: promote to superadmin refused via API (400)"
    assert_contains "$body" "only one superadmin" "master: promote error names the rule"
    out="$(wg_cli user create second --role superadmin --password 'SecondPass123' --email 'second@example.com' 2>&1)"; local rc=$?
    assert_contains "$out" "only one superadmin" "master: second superadmin refused via CLI"
    [[ "$rc" != "0" ]] && pass "master: second superadmin via CLI exits non-zero" || fail "master: second superadmin via CLI exits non-zero"
    out="$(wg_cli user set-role usr --role superadmin 2>&1)"
    assert_contains "$out" "only one superadmin" "master: promote to superadmin refused via CLI"
    # The master role cannot be changed — API (by a manager) or CLI.
    out="$(api PATCH /api/v1/users/superadmin "$token" "$mgr_idt" '{"role":"manager"}')"; split "$out"
    assert_exit "$status" 400 "master: role change refused via API (400)"
    assert_contains "$body" "master user role cannot be changed" "master: role change error names the rule"
    out="$(wg_cli user set-role superadmin --role manager 2>&1)"
    assert_contains "$out" "master user role cannot be changed" "master: role change refused via CLI"
    # The master cannot be deleted — API (by a manager) or CLI.
    out="$(api DELETE /api/v1/users/superadmin "$token" "$mgr_idt")"; split "$out"
    assert_exit "$status" 400 "master: delete refused via API (400)"
    assert_contains "$body" "master user cannot be deleted" "master: delete error names the rule"
    out="$(wg_cli user delete superadmin 2>&1)"
    assert_contains "$out" "master user cannot be deleted" "master: delete refused via CLI"
    # Other admins cannot edit the master profile — but the
    # master himself can.
    out="$(api PATCH /api/v1/users/superadmin "$token" "$mgr_idt" '{"email":"hacked@example.com"}')"; split "$out"
    assert_exit "$status" 400 "master: profile edit by another admin refused (400)"
    assert_contains "$body" "master user can only be changed by the master user" "master: profile edit error names the rule"
    out="$(api PATCH /api/v1/account/email "$token" "$super_idt" '{"email":"master@example.com"}')"; split "$out"
    assert_exit "$status" 200 "master: own e-mail change works (200)"
    # Rename the master himself: the flag follows the ROW, not
    # the name — and the old name stops working. The password
    # change below uses the generated initial password.
    out="$(api POST /api/v1/auth/change-password "$token" "$super_idt" '{"current_password":"'"$SUPER_PASS"'","new_password":"MasterPass123"}')"; split "$out"
    assert_exit "$status" 200 "master: first-login password change works (200)"
    assert_exit "$status" 200 "master: initial password change works (200)"
    # (router.js: identity_revoked) — re-sign, the way Express
    # signs a fresh token for every agent call.
    super_idt="$(sign "$super_id" superadmin superadmin)"
    out="$(api PATCH /api/v1/account/username "$token" "$super_idt" '{"username":"master"}')"; split "$out"
    assert_exit "$status" 200 "master: own rename works (200)"
    assert_contains "$body" '"username":"master"' "master: rename returns the new name"
    assert_exit "$(sqlite3 "$BASE/users.db" "SELECT is_master FROM users WHERE username='master';")" 1 "master: flag follows the renamed row"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"superadmin","password":"'"$SUPER_PASS"'"}')"; split "$out"
    assert_exit "$status" 401 "master: old username no longer logs in (401)"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"master","password":"MasterPass123"}')"; split "$out"
    assert_exit "$status" 200 "master: new username logs in (200)"
    out="$(wg_cli user delete master 2>&1)"
    assert_contains "$out" "master user cannot be deleted" "master: renamed master still cannot be deleted"
    # A plain user cannot rename someone else (structural: the
    # route only ever acts on the identity user — here the agent
    # sees usr renaming... itself; renaming to a taken name
    # fails, renaming to a free name works for the caller only).
    out="$(api PATCH /api/v1/account/username "$token" "$usr_idt" '{"username":"master"}')"; split "$out"
    assert_exit "$status" 400 "master: rename to a taken name rejected (400)"
    stop_agent
    teardown_env
}

# test_users_schema_migration: an existing users.db from 0.1.0
# (no is_master column — the exact 0.1.0 schema, see
# agent/lib/users.js at commit 43ef9623) is migrated by
# ensureUsersDb: the column is added and the OLDEST superadmin
# becomes the master. The fixture has TWO superadmin rows, so
# the backfill choice (lowest id wins) is covered too.
test_users_schema_migration() {
    if ! command -v node >/dev/null 2>&1; then fail "migration: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "migration: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\n' >> "$BASE/installer.conf"
    local out rc
    ensure_superadmin
    # A second, legacy superadmin — inserted directly (createUser
    # refuses a second superadmin now): it reuses the stored
    # hash, so no secret ever passes through the shell.
    sqlite3 "$BASE/users.db" "INSERT INTO users (username, password_hash, role, must_change_password, created_at, updated_at, email) SELECT 'legacy', password_hash, 'superadmin', 0, created_at, updated_at, 'legacy@example.com' FROM users WHERE username='superadmin';" >/dev/null 2>&1
    # Roll the database back to the 0.1.0 schema: drop the column
    # the 0.2.5 code added. (SQLite DROP COLUMN needs 3.35+.)
    sqlite3 "$BASE/users.db" "ALTER TABLE users DROP COLUMN is_master;" >/dev/null 2>&1
    assert_not_contains "$(sqlite3 "$BASE/users.db" 'PRAGMA table_info(users);')" "is_master" "migration: fixture has no is_master column (0.1.0 schema)"
    # Any users.js entry point runs the migration: ensure-superadmin
    # returns early here (users already exist) but ensureUsersDb
    # runs first.
    ensure_superadmin
    assert_contains "$(sqlite3 "$BASE/users.db" 'PRAGMA table_info(users);')" "is_master" "migration: is_master column added"
    assert_exit "$(sqlite3 "$BASE/users.db" "SELECT is_master FROM users WHERE username='superadmin';")" 1 "migration: oldest superadmin becomes the master"
    assert_exit "$(sqlite3 "$BASE/users.db" "SELECT is_master FROM users WHERE username='legacy';")" 0 "migration: second superadmin is NOT the master"
    # The migrated master is protected; the other superadmin is not.
    out="$(wg_cli user delete superadmin 2>&1)"; rc=$?
    assert_contains "$out" "master user cannot be deleted" "migration: migrated master cannot be deleted"
    [[ "$rc" != "0" ]] && pass "migration: deleting the master exits non-zero" || fail "migration: deleting the master exits non-zero"
    out="$(wg_cli user set-role legacy --role manager 2>&1)"
    assert_contains "$out" "role: manager" "migration: non-master superadmin can still be demoted"
    teardown_env
}

# test_users_schema_upgrade: the 0.2.13 lockout (live on node1,
# 2026-12-10, Alex locked out of the GUI): after upgrading to
# 0.2.13, GUI login AND `wireguard user reset-password` failed
# with "no such column: totp_secret", because migrateUsersSchema
# only ran on write paths — never at agent startup and never on
# reads — so an existing pre-0.2.13 users.db was never migrated
# and nothing ever healed it (the failed login never reached
# recordLoginAt). The fixture is a 0.2.12 database (no totp
# columns/table, and no is_master either, to cover the 0.2.5
# path too). Three phases, each proving one migration trigger:
# (A) the agent migrates at STARTUP — the first login after the
# upgrade is the incident path; (B) the CLI migrates on a read
# path — reset-password on the unmigrated database; (C) a plain
# getUser migrates — the read-path safety net, no agent involved.
# No write-path CLI call happens between the downgrade and the
# step under test in any phase, or the test would prove nothing.
test_users_schema_upgrade() {
    if ! command -v node >/dev/null 2>&1; then fail "upgrade: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "upgrade: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\n' >> "$BASE/installer.conf"
    local port=51899
    local out status body agent_pid="" token
    api() { node "$ROOT/tests/agent_http.js" "$port" "$1" "$2" "${3:-}" "${4:-}" "${5:-}"; }
    split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | tail -n +2)"
    }
    start_agent() {
        WG_AGENT_CLI="$ROOT/bin/wireguard" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_agent() {
        if [[ -n "${agent_pid:-}" ]]; then
            kill "$agent_pid" 2>/dev/null || true
            wait "$agent_pid" 2>/dev/null || true
            agent_pid=""
        fi
    }
    # downgrade_db: roll the database back to the pre-0.2.13 (and
    # pre-0.2.5) schema — drop the columns the 0.2.5/0.2.13 code
    # added and the backup-codes table. (SQLite DROP COLUMN
    # needs 3.35+.)
    downgrade_db() {
        sqlite3 "$BASE/users.db" "ALTER TABLE users DROP COLUMN is_master; ALTER TABLE users DROP COLUMN totp_secret; ALTER TABLE users DROP COLUMN totp_enabled; ALTER TABLE users DROP COLUMN totp_enabled_at; DROP TABLE totp_backup_codes;" >/dev/null 2>&1
    }
    assert_downgraded() {
        assert_not_contains "$(sqlite3 "$BASE/users.db" 'PRAGMA table_info(users);')" "totp_secret" "upgrade: fixture has no totp columns (pre-0.2.13 schema)"
        assert_not_contains "$(sqlite3 "$BASE/users.db" 'PRAGMA table_info(users);')" "is_master" "upgrade: fixture has no is_master column (pre-0.2.5 schema)"
        assert_not_contains "$(sqlite3 "$BASE/users.db" "SELECT name FROM sqlite_master WHERE type='table' AND name='totp_backup_codes';")" "totp_backup_codes" "upgrade: fixture has no backup codes table"
    }
    assert_migrated() {
        assert_contains "$(sqlite3 "$BASE/users.db" 'PRAGMA table_info(users);')" "totp_secret" "upgrade: migration adds totp_secret"
        assert_contains "$(sqlite3 "$BASE/users.db" 'PRAGMA table_info(users);')" "totp_enabled" "upgrade: migration adds totp_enabled"
        assert_contains "$(sqlite3 "$BASE/users.db" 'PRAGMA table_info(users);')" "totp_enabled_at" "upgrade: migration adds totp_enabled_at"
        assert_contains "$(sqlite3 "$BASE/users.db" 'PRAGMA table_info(users);')" "is_master" "upgrade: migration adds is_master"
        assert_contains "$(sqlite3 "$BASE/users.db" "SELECT name FROM sqlite_master WHERE type='table' AND name='totp_backup_codes';")" "totp_backup_codes" "upgrade: migration recreates the backup codes table"
        assert_exit "$(sqlite3 "$BASE/users.db" "SELECT is_master FROM users WHERE username='superadmin';")" 1 "upgrade: migrated superadmin is the master"
    }

    token="$(wg_cli agent token-create 2>/dev/null | tail -n 1)"
    ensure_superadmin
    # Phase A: the agent migrates at startup; the first login
    # after the upgrade is the incident path.
    downgrade_db
    assert_downgraded
    if ! start_agent; then fail "upgrade: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi
    out="$(api POST /api/v1/auth/login "$token" '' "{\"username\":\"superadmin\",\"password\":\"$SUPER_PASS\"}")"; split "$out"
    assert_exit "$status" 200 "upgrade: login on the old-schema db succeeds (200)"
    assert_contains "$body" "user_id" "upgrade: login returns the full user record"
    assert_not_contains "$body" "no such column" "upgrade: login has no missing-column error"
    out="$(wg_cli user reset-password superadmin 2>&1)"
    assert_contains "$out" "Reset token for superadmin" "upgrade: CLI reset-password prints a token"
    assert_not_contains "$out" "no such column" "upgrade: CLI reset-password has no missing-column error"
    out="$(wg_cli user 2fa status superadmin 2>&1)"
    assert_contains "$out" "enabled: no" "upgrade: CLI 2fa status works on the migrated db"
    out="$(wg_cli user list 2>&1)"
    assert_contains "$out" "superadmin" "upgrade: CLI list works on the migrated db"
    assert_migrated
    stop_agent

    # Phase B: the CLI migrates on a read path — reset-password
    # on the unmigrated database, with no agent running at all.
    downgrade_db
    assert_downgraded
    out="$(wg_cli user reset-password superadmin 2>&1)"
    assert_contains "$out" "Reset token for superadmin" "upgrade: CLI reset-password migrates the unmigrated db"
    assert_not_contains "$out" "no such column" "upgrade: CLI reset-password on old schema has no missing-column error"
    assert_migrated

    # Phase C: a plain getUser migrates — the read-path safety
    # net, no agent and no CLI write path involved.
    downgrade_db
    assert_downgraded
    cat > "$TMP/read_net.js" <<'EOF'
const assert = require('node:assert');
const users = require(process.argv[2]);
const config = { BASE: process.argv[3] };
(async () => {
  const user = await users.getUser(config, 'superadmin');
  assert.ok(user, 'getUser returns the user on the old-schema db');
  assert.strictEqual(user.username, 'superadmin', 'username is superadmin');
  console.log('read-path migration ok');
})().catch((e) => { console.error(e.message); process.exit(1); });
EOF
    out="$(node "$TMP/read_net.js" "$ROOT/agent/lib/users.js" "$BASE" 2>&1)"; local rc=$?
    [[ "$rc" == "0" ]] && pass "upgrade: getUser on the old-schema db succeeds" || fail "upgrade: getUser on the old-schema db succeeds ($out)"
    assert_contains "$out" "read-path migration ok" "upgrade: read-path script reports success"
    assert_migrated

    teardown_env
}

# test_audit_log (0.2.16): the audit-log reader — GET
# /api/v1/audit on the real agent. The audit data has existed
# since the beginning (agent/lib/audit.js -> audit.db); only
# the reader was missing. Seeded rows use BOTH stored timestamp
# formats (agent 'YYYY-MM-DD HH:MM:SS', CLI ISO with T/Z).
# Checks: pagination, action/search/date filters, invalid
# params rejected with 400, and permission denial for a
# non-superadmin (audit:read, superadmin only).
test_audit_log() {
    if ! command -v node >/dev/null 2>&1; then fail "audit: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "audit: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\n' >> "$BASE/installer.conf"
    local port=51899
    local out status body agent_pid="" token
    api() { node "$ROOT/tests/agent_http.js" "$port" "$1" "$2" "${3:-}" "${4:-}" "${5:-}"; }
    sign() { node "$ROOT/tests/agent_identity.js" "$BASE/agent-identity-secret" "$1" "$2" "$3" "${4:-}"; }
    split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | tail -n +2)"
    }
    start_agent() {
        WG_AGENT_CLI="$ROOT/bin/wireguard" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_agent() {
        if [[ -n "${agent_pid:-}" ]]; then
            kill "$agent_pid" 2>/dev/null || true
            wait "$agent_pid" 2>/dev/null || true
            agent_pid=""
        fi
    }
    token="$(wg_cli agent token-create 2>/dev/null | tail -n 1)"
    ensure_superadmin
    wg_cli user create dev --role developer --password 'DevPass123' --email 'dev@example.com' >/dev/null 2>&1
    # Seed audit.db directly (both timestamp formats, newest last
    # so id order is deterministic): the agent writes the same
    # table via audit(), this only skips the running agent.
    sqlite3 "$BASE/audit.db" "DROP TABLE IF EXISTS audit_log; CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, client TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL); INSERT INTO audit_log (action, client, detail, created_at) VALUES ('login', 'superadmin', 'ok', '2026-12-11 01:00:00'), ('user-create', 'superadmin', 'user=dev', '2026-12-11T01:30:00Z'), ('settings-change', 'dev', 'key=APP_TITLE', '2026-12-11 02:00:00');" >/dev/null 2>&1
    if ! start_agent; then fail "audit: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi
    out="$(api POST /api/v1/auth/login "$token" '' "{\"username\":\"superadmin\",\"password\":\"$SUPER_PASS\"}")"; split "$out"
    assert_exit "$status" 200 "audit: superadmin login succeeds"
    local super_id
    super_id="$(printf '%s' "$body" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).user_id)}catch(e){}})")"
    local super_idt dev_idt
    super_idt="$(sign "$super_id" superadmin superadmin)"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"dev","password":"DevPass123"}')"; split "$out"
    assert_exit "$status" 200 "audit: developer login succeeds"
    local dev_id
    dev_id="$(printf '%s' "$body" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).user_id)}catch(e){}})")"
    dev_idt="$(sign "$dev_id" dev developer)"

    out="$(api GET "/api/v1/audit" "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 200 "audit: superadmin reads the log (200)"
    assert_contains "$body" '"total":3' "audit: total counts all three seeded rows"
    assert_contains "$body" '"actions":["login","settings-change","user-create"]' "audit: actions lists the distinct actions"
    assert_contains "$body" '"created_at":"2026-12-11T02:00:00.000Z"' "audit: the space-format timestamp normalises to ISO"
    assert_contains "$body" '"created_at":"2026-12-11T01:30:00.000Z"' "audit: the ISO timestamp normalises to ISO"
    out="$(api GET "/api/v1/audit?limit=1" "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 200 "audit: limit=1 succeeds"
    assert_contains "$body" '"total":3' "audit: limit does not change the total"
    assert_contains "$body" '"action":"settings-change"' "audit: limit=1 returns the newest row first"
    out="$(api GET "/api/v1/audit?limit=1&offset=2" "$token" "$super_idt")"; split "$out"
    assert_contains "$body" '"action":"login"' "audit: offset pages to the oldest row"
    out="$(api GET "/api/v1/audit?action=user-create" "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 200 "audit: action filter succeeds"
    assert_contains "$body" '"total":1' "audit: action filter narrows to one row"
    out="$(api GET "/api/v1/audit?action=nope" "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 400 "audit: unknown action is rejected (400)"
    out="$(api GET "/api/v1/audit?search=dev" "$token" "$super_idt")"; split "$out"
    assert_contains "$body" '"total":2' "audit: search matches client and detail"
    out="$(api GET "/api/v1/audit?from=2026-12-11T01:15:00Z&to=2026-12-11T01:45:00Z" "$token" "$super_idt")"; split "$out"
    assert_contains "$body" '"total":1' "audit: from/to range matches across both timestamp formats"
    out="$(api GET "/api/v1/audit?from=2026-12-11T02:00:00Z&to=2026-12-11T01:00:00Z" "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 400 "audit: from after to is rejected (400)"
    out="$(api GET "/api/v1/audit?from=not-a-date" "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 400 "audit: unparsable from is rejected (400)"
    out="$(api GET "/api/v1/audit?limit=abc" "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 400 "audit: non-integer limit is rejected (400)"
    out="$(api GET "/api/v1/audit?limit=999" "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 200 "audit: oversized limit is clamped, not rejected"
    out="$(api GET "/api/v1/audit" "$token" "$dev_idt")"; split "$out"
    assert_exit "$status" 403 "audit: developer is denied (audit:read is superadmin only)"
    assert_not_contains "$body" "settings-change" "audit: denial leaks no rows"
    out="$(api GET "/api/v1/audit" "$token" '')"; split "$out"
    assert_exit "$status" 403 "audit: no identity is denied (403)"
    stop_agent
    teardown_env
}

# test_user_preferences (0.2.16): language + theme are stored
# with the user in users.db ('' = app default), APP_LANGUAGE /
# APP_THEME are installer.conf defaults via the settings API.
# Checks: (A) a pre-0.2.16 database gains the columns on read
# and login still works; (B) the own-account prefs round-trip
# through the agent (get/set, bad values rejected, one user
# cannot write another user's prefs — the route is structural,
# identity user only); (C) the settings keys round-trip through
# the agent settings API and land in installer.conf.
test_user_preferences() {
    if ! command -v node >/dev/null 2>&1; then fail "prefs: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "prefs: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\n' >> "$BASE/installer.conf"
    local port=51899
    local out status body agent_pid="" token
    api() { node "$ROOT/tests/agent_http.js" "$port" "$1" "$2" "${3:-}" "${4:-}" "${5:-}"; }
    sign() { node "$ROOT/tests/agent_identity.js" "$BASE/agent-identity-secret" "$1" "$2" "$3" "${4:-}"; }
    split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | tail -n +2)"
    }
    start_agent() {
        WG_AGENT_CLI="$ROOT/bin/wireguard" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_agent() {
        if [[ -n "${agent_pid:-}" ]]; then
            kill "$agent_pid" 2>/dev/null || true
            wait "$agent_pid" 2>/dev/null || true
            agent_pid=""
        fi
    }
    token="$(wg_cli agent token-create 2>/dev/null | tail -n 1)"
    ensure_superadmin
    wg_cli user create dev --role developer --password 'DevPass123' --email 'dev@example.com' >/dev/null 2>&1

    # Phase A: the pre-0.2.16 database (no language/theme
    # columns) is migrated by a plain read, and the user comes
    # back with '' (= app default) for both.
    sqlite3 "$BASE/users.db" "ALTER TABLE users DROP COLUMN language; ALTER TABLE users DROP COLUMN theme;" >/dev/null 2>&1
    assert_not_contains "$(sqlite3 "$BASE/users.db" 'PRAGMA table_info(users);')" "language" "prefs: fixture has no language column (pre-0.2.16 schema)"
    cat > "$TMP/prefs_migrate.js" <<'EOF'
const assert = require('node:assert');
const users = require(process.argv[2]);
const config = { BASE: process.argv[3] };
(async () => {
  const user = await users.getUser(config, 'superadmin');
  assert.ok(user, 'getUser returns the user on the old-schema db');
  assert.strictEqual(user.language, '', 'language defaults to empty (app default)');
  assert.strictEqual(user.theme, '', 'theme defaults to empty (app default)');
  console.log('prefs migration ok');
})().catch((e) => { console.error(e.message); process.exit(1); });
EOF
    out="$(node "$TMP/prefs_migrate.js" "$ROOT/agent/lib/users.js" "$BASE" 2>&1)"; local rc=$?
    [[ "$rc" == "0" ]] && pass "prefs: getUser migrates the old-schema db" || fail "prefs: getUser migrates the old-schema db ($out)"
    assert_contains "$out" "prefs migration ok" "prefs: migration script reports success"
    assert_contains "$(sqlite3 "$BASE/users.db" 'PRAGMA table_info(users);')" "language" "prefs: migration adds the language column"
    assert_contains "$(sqlite3 "$BASE/users.db" 'PRAGMA table_info(users);')" "theme" "prefs: migration adds the theme column"

    # Phase B: own prefs through the agent.
    if ! start_agent; then fail "prefs: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi
    out="$(api POST /api/v1/auth/login "$token" '' "{\"username\":\"superadmin\",\"password\":\"$SUPER_PASS\"}")"; split "$out"
    assert_exit "$status" 200 "prefs: superadmin login succeeds on the migrated db"
    local super_id
    super_id="$(printf '%s' "$body" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).user_id)}catch(e){}})")"
    local super_idt dev_idt
    super_idt="$(sign "$super_id" superadmin superadmin)"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"dev","password":"DevPass123"}')"; split "$out"
    local dev_id
    dev_id="$(printf '%s' "$body" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).user_id)}catch(e){}})")"
    dev_idt="$(sign "$dev_id" dev developer)"
    out="$(api GET /api/v1/account "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 200 "prefs: own account reads (200)"
    assert_contains "$body" '"language":""' "prefs: fresh user has no own language (app default)"
    assert_contains "$body" '"theme":""' "prefs: fresh user has no own theme (app default)"
    out="$(api PATCH /api/v1/account/profile "$token" "$super_idt" '{"language":"de","theme":"dark"}')"; split "$out"
    assert_exit "$status" 200 "prefs: own language/theme save succeeds (200)"
    assert_contains "$body" '"language":"de"' "prefs: save returns the language"
    assert_contains "$body" '"theme":"dark"' "prefs: save returns the theme"
    out="$(api GET /api/v1/account "$token" "$super_idt")"; split "$out"
    assert_contains "$body" '"language":"de"' "prefs: language persists on re-read"
    assert_contains "$body" '"theme":"dark"' "prefs: theme persists on re-read"
    out="$(api PATCH /api/v1/account/profile "$token" "$super_idt" '{"language":"xx"}')"; split "$out"
    assert_exit "$status" 400 "prefs: unknown language is rejected (400)"
    out="$(api PATCH /api/v1/account/profile "$token" "$super_idt" '{"theme":"neon"}')"; split "$out"
    assert_exit "$status" 400 "prefs: unknown theme is rejected (400)"
    out="$(api GET /api/v1/account "$token" "$super_idt")"; split "$out"
    assert_contains "$body" '"language":"de"' "prefs: rejected save leaves the stored language alone"
    # One user cannot write another user's prefs: the route is
    # structural (identity user only) — dev saving their own
    # prefs must not touch the superadmin's.
    out="$(api PATCH /api/v1/account/profile "$token" "$dev_idt" '{"language":"ru","theme":"light"}')"; split "$out"
    assert_exit "$status" 200 "prefs: developer saves their OWN prefs (200)"
    out="$(api GET /api/v1/account "$token" "$super_idt")"; split "$out"
    assert_contains "$body" '"language":"de"' "prefs: another user's save does not touch the superadmin"
    out="$(api GET /api/v1/account "$token" "$dev_idt")"; split "$out"
    assert_contains "$body" '"language":"ru"' "prefs: developer's own prefs are stored separately"
    # A prefs-only save must not clear the display name.
    out="$(api PATCH /api/v1/account/profile "$token" "$super_idt" '{"display_name":"Alex"}')"; split "$out"
    assert_contains "$body" '"display_name":"Alex"' "prefs: display name save still works"
    out="$(api PATCH /api/v1/account/profile "$token" "$super_idt" '{"theme":"auto"}')"; split "$out"
    assert_contains "$body" '"display_name":"Alex"' "prefs: prefs-only save keeps the display name"

    # Phase C: the app defaults round-trip through the agent
    # settings API and land in installer.conf.
    out="$(api POST /api/v1/settings "$token" "$super_idt" '{"settings":{"APP_LANGUAGE":"ru","APP_THEME":"dark"}}')"; split "$out"
    assert_exit "$status" 200 "prefs: APP_LANGUAGE/APP_THEME save succeeds (200)"
    assert_contains "$(cat "$BASE/installer.conf")" "APP_LANGUAGE=ru" "prefs: APP_LANGUAGE lands in installer.conf"
    assert_contains "$(cat "$BASE/installer.conf")" "APP_THEME=dark" "prefs: APP_THEME lands in installer.conf"
    out="$(api POST /api/v1/settings "$token" "$super_idt" '{"settings":{"APP_LANGUAGE":"xx"}}')"; split "$out"
    assert_exit "$status" 400 "prefs: unknown APP_LANGUAGE is rejected (400)"
    out="$(api POST /api/v1/settings "$token" "$super_idt" '{"settings":{"APP_THEME":"neon"}}')"; split "$out"
    assert_exit "$status" 400 "prefs: unknown APP_THEME is rejected (400)"
    out="$(api POST /api/v1/settings "$token" "$dev_idt" '{"settings":{"APP_LANGUAGE":"de"}}')"; split "$out"
    assert_exit "$status" 403 "prefs: developer cannot write settings (settings:write is superadmin only)"
    stop_agent
    teardown_env
}

# test_logstream (0.2.16): the SSE live tail, unit-tested —
# journalctl argument construction, query validation, line
# sanitising and the kill-on-disconnect lifecycle (fake spawn,
# see tests/logstream-check.js). The live stream itself is NOT
# tested here: there is no systemd journal in the sandbox, so
# no real journalctl -f is ever spawned in the suite.
test_logstream() {
    if ! command -v node >/dev/null 2>&1; then fail "logstream: node is not installed"; return 0; fi
    local out
    out="$(node "$ROOT/tests/logstream-check.js" 2>&1)" || { printf '%s\n' "$out"; fail "logstream: unit check failed"; return 0; }
    local count
    count="$(printf '%s' "$out" | grep -c '^\[PASS\]')"
    PASS=$((PASS + count))
    printf '%s\n' "$out" | grep '^\[PASS\]'
    assert_contains "$(cat "$ROOT/agent/lib/router.js")" "logs/stream" "logstream: agent route exists"
    assert_contains "$(cat "$ROOT/agent/lib/router.js")" "permission: 'server:logs'" "logstream: stream reuses the server:logs permission (no new permission)"
    assert_contains "$(cat "$ROOT/web/server/routes/server.js")" "logs/stream" "logstream: Express SSE proxy exists"
    assert_contains "$(cat "$ROOT/web/frontend/src/lib/api.ts")" "serverLogsStreamUrl" "logstream: frontend stream URL helper exists"
    assert_contains "$(cat "$ROOT/web/frontend/src/components/LiveConsole.tsx")" "EventSource" "logstream: frontend uses EventSource (auto-reconnect)"
}
# (mocked wg/systemctl/journalctl, temp BASE) and
# exercise the GUI API end to end: login, session cookie,
# must-change-password gate, permission matrix per route (new
# roles: user/manager/developer/superadmin), reset token single
# use, agent-unreachable handling, and no private keys in
# responses except the export.
test_gui_api() {
    if ! command -v node >/dev/null 2>&1; then fail "gui api: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "gui api: sqlite3 is not installed"; return 0; fi
    if [[ ! -d "$ROOT/web/server/node_modules" ]]; then
        (cd "$ROOT/web/server" && npm ci --no-audit --no-fund >/dev/null 2>&1) \
            || { fail "gui api: npm ci for the backend failed"; return 0; }
    fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\nGUI_BIND=127.0.0.1\nGUI_PORT=51898\n' >> "$BASE/installer.conf"
    export WG_AGENT_PORT=51899 WG_GUI_PORT=51898 WG_GUI_BIND=127.0.0.1
    export WG_SYSCTL_D_FILE="$TMP/sysctl-d.conf"
    local gui_port=51898 agent_port=51899
    local out status body super_cookie dev_cookie mgr_cookie usr_cookie
    local agent_pid="" gui_pid="" reset_token created_name

    # gui <method> <path> [cookie] [body]: one GUI HTTP call.
    gui() { node "$ROOT/tests/gui_http.js" "$gui_port" "$1" "$2" "${3:-}" "${4:-}"; }
    # gui_split <output>: STATUS = first line, BODY = the rest
    # (without the Set-Cookie trailer).
    gui_split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | grep -v '^Set-Cookie:' | tail -n +2)"
    }
    # gui_cookie <output>: the session cookie value from Set-Cookie.
    gui_cookie() {
        printf '%s' "$1" | grep '^Set-Cookie:' | sed 's/^Set-Cookie: //; s/;.*//' | head -n 1
    }
    # gui_login <username> <password> <var>: log in, store the
    # session cookie in $var, and assert the login succeeded.
    gui_login() {
        local _out _cookie
        _out="$(gui POST /api/auth/login '' "{\"username\":\"$1\",\"password\":\"$2\"}")"
        gui_split "$_out"
        _cookie="$(gui_cookie "$_out")"
        if [[ "$status" != "200" ]]; then fail "gui: login as $1 -> $status (expected 200)"; return 1; fi
        printf -v "$3" '%s' "$_cookie"
        return 0
    }
    start_agent_gui() {
        WG_AGENT_CLI="$ROOT/bin/wireguard" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$agent_port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_agent_gui() {
        if [[ -n "${agent_pid:-}" ]]; then
            kill "$agent_pid" 2>/dev/null || true
            wait "$agent_pid" 2>/dev/null || true
            agent_pid=""
        fi
    }
    start_gui() {
        node "$ROOT/web/server/server.js" >>"$TMP/gui.log" 2>&1 &
        gui_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/gui_http.js" "$gui_port" GET /api/health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_gui() {
        if [[ -n "${gui_pid:-}" ]]; then
            kill "$gui_pid" 2>/dev/null || true
            wait "$gui_pid" 2>/dev/null || true
            gui_pid=""
        fi
    }
    stop_all_gui() { stop_gui; stop_agent_gui; }

    # Token (plain file for Express now exists too), users, services up.
    wg_cli agent token-create >/dev/null 2>&1
    assert_file "$BASE/agent-token.hash" "gui: token hash created"
    assert_file "$BASE/agent-token" "gui: plain agent token file for Express created"
    assert_file "$BASE/agent-identity-secret" "gui: identity secret created"
    ensure_superadmin
    wg_cli user create dev --role developer --password 'DevPass123' --email 'dev@example.com' >/dev/null 2>&1
    wg_cli user create mgr --role manager --password 'MgrPass123' --email 'mgr@example.com' >/dev/null 2>&1
    wg_cli user create usr --role user --password 'UsrPass123' --email 'usr@example.com' >/dev/null 2>&1
    if ! start_agent_gui; then fail "gui: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi
    if ! start_gui; then fail "gui: backend did not start (see $TMP/gui.log)"; stop_all_gui; teardown_env; return 0; fi

    # Backend health + the React app are served.
    out="$(gui GET /api/health)"; gui_split "$out"
    assert_exit "$status" 200 "gui: /api/health 200"
    out="$(gui GET /)"; gui_split "$out"
    assert_exit "$status" 200 "gui: / serves the frontend"
    assert_contains "$body" 'id="root"' "gui: frontend is the React app"

    # No session, no API: 401. Wrong password: 401.
    out="$(gui GET /api/clients)"; gui_split "$out"
    assert_exit "$status" 401 "gui: no session -> 401"
    out="$(gui GET /api/auth/me)"; gui_split "$out"
    assert_exit "$status" 401 "gui: /api/auth/me without session -> 401"
    out="$(gui POST /api/auth/login '' '{"username":"superadmin","password":"wrong"}')"; gui_split "$out"
    assert_exit "$status" 401 "gui: login with wrong password -> 401"

    # Superadmin with the initial password: NO gate anymore
    # (0.2.11, Alex 2026-12-10) — login lands on the dashboard
    # and clients are readable right away; the dashboard warns
    # instead.
    out="$(gui POST /api/auth/login '' '{"username":"superadmin","password":"'"$SUPER_PASS"'"}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: login with initial password -> 200"
    assert_contains "$body" "must_change_password\":true" "gui: login reports must_change_password"
    super_cookie="$(gui_cookie "$out")"
    [[ -n "$super_cookie" ]] && pass "gui: login sets a session cookie" || fail "gui: login sets a session cookie"
    out="$(gui GET /api/clients "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: no first-login gate on clients (200)"
    assert_not_contains "$body" "password_change_required" "gui: no password_change_required anymore"
    out="$(gui POST /api/auth/change-password "$super_cookie" '{"current_password":"wrong","new_password":"NewSuperPass1"}')"; gui_split "$out"
    assert_exit "$status" 401 "gui: change-password with wrong current password -> 401"
    out="$(gui POST /api/auth/change-password "$super_cookie" '{"current_password":"'"$SUPER_PASS"'","new_password":"NewSuperPass1"}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: change-password -> 200"
    out="$(gui GET /api/auth/me "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 401 "gui: session is cleared after password change (401)"
    gui_login superadmin NewSuperPass1 super_cookie || { stop_all_gui; teardown_env; return 0; }
    # The placeholder e-mail never blocks anything anymore — it
    # only drives the dashboard warning until it is changed.
    out="$(gui GET /api/clients "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: clients readable with placeholder e-mail (200)"
    out="$(gui PATCH /api/account/email "$super_cookie" '{"email":"superadmin@example.com"}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: superadmin changes placeholder e-mail (200)"
    # The e-mail change re-issues the session cookie (the old one
    # still carries superadmin@local) — adopt it like a browser.
    super_cookie="$(gui_cookie "$out")"
    [[ -n "$super_cookie" ]] && pass "gui: e-mail change re-issues the session cookie" || fail "gui: e-mail change re-issues the session cookie"
    out="$(gui GET /api/clients "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: clients readable after password + e-mail change (200)"
    out="$(gui GET /api/auth/me "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: /api/auth/me with session -> 200"
    assert_contains "$body" "superadmin" "gui: me reports the superadmin user"

    # The `user` role: dashboard + own account only, nothing else.
    gui_login usr UsrPass123 usr_cookie || { stop_all_gui; teardown_env; return 0; }
    out="$(gui GET /api/server/dashboard "$usr_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: user reads the dashboard (200)"
    assert_contains "$body" "clients_total" "gui: dashboard summary has client counts"
    out="$(gui GET /api/account "$usr_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: user reads own account (200)"
    assert_contains "$body" '"username":"usr"' "gui: own account is usr"
    out="$(gui PATCH /api/account/email "$usr_cookie" '{"email":"usr2@example.com"}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: user changes own e-mail (200)"
    # The e-mail change re-issues the session cookie — adopt it
    # like a browser (0.2.10: the superseded cookie is revoked
    # at re-issue, so the old one stops working).
    local old_usr_cookie="$usr_cookie"
    usr_cookie="$(gui_cookie "$out")"
    [[ -n "$usr_cookie" ]] && pass "gui: e-mail change re-issues the session cookie" || fail "gui: e-mail change re-issues the session cookie"
    out="$(gui GET /api/auth/me "$old_usr_cookie")"; gui_split "$out"
    assert_exit "$status" 401 "gui: superseded cookie dies on re-issue (401)"
    out="$(gui PATCH /api/account/email "$usr_cookie" '{"email":"bad"}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: invalid own e-mail rejected (400)"
    # Rename your own account (0.2.5): the username is editable
    # on /account. The session cookie is re-issued with the new
    # name — adopt it like a browser, exactly like the e-mail
    # change above.
    out="$(gui PATCH /api/account/username "$usr_cookie" '{"username":"usr2"}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: user renames own account (200)"
    assert_contains "$body" '"username":"usr2"' "gui: rename returns the new name"
    usr_cookie="$(gui_cookie "$out")"
    out="$(gui GET /api/account "$usr_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: renamed account still readable (200)"
    assert_contains "$body" '"username":"usr2"' "gui: account shows the new name"
    out="$(gui PATCH /api/account/username "$usr_cookie" '{"username":"dev"}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: rename to a taken name rejected (400)"
    out="$(gui PATCH /api/account/username "$usr_cookie" '{"username":"bad name!"}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: invalid rename rejected (400)"
    out="$(gui POST /api/auth/login '' '{"username":"usr","password":"UsrPass123"}')"; gui_split "$out"
    assert_exit "$status" 401 "gui: old username no longer logs in (401)"
    gui_login usr2 UsrPass123 usr_cookie || { stop_all_gui; teardown_env; return 0; }
    # Rename back: the rest of this test still addresses the user
    # as "usr" (reset token, login-as-usr below).
    out="$(gui PATCH /api/account/username "$usr_cookie" '{"username":"usr"}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: rename back to the original name (200)"
    usr_cookie="$(gui_cookie "$out")"
    out="$(gui GET /api/clients "$usr_cookie")"; gui_split "$out"
    assert_exit "$status" 403 "gui: user may not list clients (403)"
    out="$(gui POST /api/clients "$usr_cookie" '{}')"; gui_split "$out"
    assert_exit "$status" 403 "gui: user may not create clients (403)"
    out="$(gui POST /api/server/restart "$usr_cookie" '{"confirm":"YES"}')"; gui_split "$out"
    assert_exit "$status" 403 "gui: user may not restart the server (403)"
    out="$(gui GET /api/users "$usr_cookie")"; gui_split "$out"
    assert_exit "$status" 403 "gui: user may not list users (403)"
    out="$(gui PATCH /api/users/dev "$usr_cookie" '{"email":"hacked@example.com"}')"; gui_split "$out"
    assert_exit "$status" 403 "gui: user may not change another user's e-mail (403)"
    out="$(gui GET /api/settings "$usr_cookie")"; gui_split "$out"
    assert_exit "$status" 403 "gui: user may not read settings (403)"

    # Manager: clients + users, but no server and no settings.
    gui_login mgr MgrPass123 mgr_cookie || { stop_all_gui; teardown_env; return 0; }
    out="$(gui POST /api/clients "$mgr_cookie" '{"name":"bad;rm -rf /"}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: shell injection in name rejected (400)"
    out="$(gui POST /api/clients "$mgr_cookie" '{}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: manager creates a client (200)"
    created_name="$(printf '%s' "$body" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')"
    assert_contains "$body" "tunnel_ip" "gui: created client has a tunnel IP"
    out="$(gui GET /api/clients "$mgr_cookie")"; gui_split "$out"
    assert_contains "$body" "$created_name" "gui: client list contains the new client"
    assert_not_contains "$body" "PrivateKey" "gui: client list still has no private key"
    out="$(gui GET "/api/clients/$created_name/export" "$mgr_cookie")"; gui_split "$out"
    assert_exit "$status" 400 "gui: export without confirm rejected (400)"
    out="$(gui GET "/api/clients/$created_name/export?confirm=YES" "$mgr_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: export with confirm -> 200"
    assert_contains "$body" "PrivateKey" "gui: export is the one response with a private key"
    out="$(gui DELETE "/api/clients/$created_name" "$mgr_cookie")"; gui_split "$out"
    assert_exit "$status" 400 "gui: revoke without confirm rejected (400)"
    out="$(gui DELETE "/api/clients/$created_name?confirm=YES" "$mgr_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: revoke with confirm -> 200"
    out="$(gui GET /api/server/status "$mgr_cookie")"; gui_split "$out"
    assert_exit "$status" 403 "gui: manager may not read server status (403)"
    out="$(gui POST /api/server/restart "$mgr_cookie" '{"confirm":"YES"}')"; gui_split "$out"
    assert_exit "$status" 403 "gui: manager may not restart the server (403)"
    out="$(gui POST /api/server/sync "$mgr_cookie" '{}')"; gui_split "$out"
    assert_exit "$status" 403 "gui: manager may not sync (403)"
    out="$(gui GET /api/settings "$mgr_cookie")"; gui_split "$out"
    assert_exit "$status" 403 "gui: manager may not read settings (403)"

    # Developer: server only — no clients, no users, no settings.
    gui_login dev DevPass123 dev_cookie || { stop_all_gui; teardown_env; return 0; }
    out="$(gui GET /api/server/status "$dev_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: server status -> 200"
    out="$(gui GET /api/server/show "$dev_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: server show -> 200"
    assert_contains "$body" "10.66.66.1" "gui: server show has the server IP"
    out="$(gui GET /api/server/logs "$dev_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: logs -> 200"
    out="$(gui GET /api/server/doctor "$dev_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: doctor -> 200"
    out="$(gui POST /api/server/restart "$dev_cookie" '{}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: restart without confirm rejected (400)"
    out="$(gui POST /api/server/restart "$dev_cookie" '{"confirm":"YES"}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: restart with confirm -> 200"
    out="$(gui POST /api/server/sync "$dev_cookie" '{}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: developer syncs (200)"
    out="$(gui GET /api/clients "$dev_cookie")"; gui_split "$out"
    assert_exit "$status" 403 "gui: developer may not list clients (403)"
    out="$(gui POST /api/clients "$dev_cookie" '{}')"; gui_split "$out"
    assert_exit "$status" 403 "gui: developer may not create clients (403)"
    out="$(gui GET /api/users "$dev_cookie")"; gui_split "$out"
    assert_exit "$status" 403 "gui: developer may not list users (403)"
    out="$(gui GET /api/settings "$dev_cookie")"; gui_split "$out"
    assert_exit "$status" 403 "gui: developer may not read settings (403)"

    # User management: manager and superadmin, no self-delete.
    out="$(gui GET /api/users "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: superadmin lists users (200)"
    assert_contains "$body" "usr2@example.com" "gui: user list carries the changed e-mail"
    out="$(gui POST /api/users "$dev_cookie" '{"username":"apiuser","role":"user","password":"ApiUserPass1"}')"; gui_split "$out"
    assert_exit "$status" 403 "gui: developer may not create users (403)"
    out="$(gui POST /api/users "$mgr_cookie" '{"username":"apiuser","role":"user","email":"apiuser@example.com"}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: manager creates a user via API (200)"
    assert_contains "$body" "generated_password" "gui: created user without password returns a generated one once"
    out="$(gui DELETE /api/users/superadmin "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 400 "gui: cannot delete own account (400)"
    out="$(gui DELETE /api/users/apiuser "$mgr_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: manager deletes a user (200)"

    # User management, extended: role change, e-mail change,
    # reset token via the GUI, last login, no private data leaked.
    out="$(gui POST /api/users "$super_cookie" '{"username":"apiuser2","role":"user","password":"ApiUser2Pass1","email":"api2@example.com"}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: superadmin creates a second user (200)"
    out="$(gui GET /api/users "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: superadmin lists users again (200)"
    assert_contains "$body" "last_login_at" "gui: user list carries last_login_at"
    assert_contains "$body" "api2@example.com" "gui: user list carries the e-mail"
    assert_not_contains "$body" "password_hash" "gui: user list leaks no password hash"
    assert_not_contains "$body" "reset_token_hash" "gui: user list leaks no reset token hash"
    assert_not_contains "$body" "reset_token" "gui: user list leaks no reset token"
    out="$(gui PATCH /api/users/apiuser2 "$dev_cookie" '{"role":"manager"}')"; gui_split "$out"
    assert_exit "$status" 403 "gui: developer may not change roles (403)"
    out="$(gui PATCH /api/users/apiuser2 "$usr_cookie" '{"role":"manager"}')"; gui_split "$out"
    assert_exit "$status" 403 "gui: user may not change roles (403)"
    out="$(gui PATCH /api/users/apiuser2 "$super_cookie" '{"role":"manager"}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: superadmin changes a role (200)"
    assert_contains "$body" '"role":"manager"' "gui: role change reports the new role"
    out="$(gui PATCH /api/users/apiuser2 "$super_cookie" '{"email":"api2b@example.com"}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: superadmin changes a user's e-mail (200)"
    assert_contains "$body" "api2b@example.com" "gui: e-mail change reports the new address"
    out="$(gui PATCH /api/users/superadmin "$super_cookie" '{"role":"manager"}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: cannot change own role (400)"
    out="$(gui PATCH /api/users/apiuser2 "$super_cookie" '{"role":"nobody"}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: unknown role rejected (400)"
    out="$(gui PATCH /api/users/ghost "$super_cookie" '{"role":"manager"}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: role change for unknown user rejected (400)"
    # Reset token issued from the GUI: same flow as the CLI
    # (one-time, 1 hour), consumed by /api/auth/forgot-password.
    out="$(gui POST /api/users/usr/reset-token "$dev_cookie" '{}')"; gui_split "$out"
    assert_exit "$status" 403 "gui: developer may not issue reset tokens (403)"
    out="$(gui POST /api/users/usr/reset-token "$mgr_cookie" '{}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: manager issues a reset token (200)"
    assert_contains "$body" "reset_token" "gui: reset token is returned once"
    assert_contains "$body" "expires_at" "gui: reset token carries an expiry"
    assert_not_contains "$body" "reset_token_hash" "gui: reset token response leaks no hash"
    gui_reset_token="$(printf '%s' "$body" | sed -n 's/.*"reset_token":"\([^"]*\)".*/\1/p')"
    out="$(gui POST /api/auth/forgot-password '' "{\"username\":\"usr\",\"reset_token\":\"$gui_reset_token\",\"new_password\":\"UsrGuiPass1\"}")"; gui_split "$out"
    assert_exit "$status" 200 "gui: GUI-issued reset token works (200)"
    out="$(gui POST /api/auth/forgot-password '' "{\"username\":\"usr\",\"reset_token\":\"$gui_reset_token\",\"new_password\":\"UsrGuiPass2\"}")"; gui_split "$out"
    assert_exit "$status" 400 "gui: GUI-issued reset token is single-use (400)"
    gui_login usr UsrGuiPass1 usr_cookie || { stop_all_gui; teardown_env; return 0; }
    out="$(gui GET /api/users "$super_cookie")"; gui_split "$out"
    assert_contains "$body" "last_login_at\":\"20" "gui: last_login_at is stamped after a login"
    out="$(gui DELETE /api/users/apiuser2 "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: superadmin deletes the second user (200)"

    # Settings via the GUI: read, write as superadmin, 403 for
    # the other roles, validation, atomic save, IP forwarding
    # application, audit trail.
    out="$(gui GET /api/settings "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: settings read (200)"
    assert_contains "$body" "APP_TITLE" "gui: settings expose APP_TITLE"
    assert_contains "$body" "TRUST_PROXY" "gui: settings expose TRUST_PROXY"
    out="$(gui POST /api/settings "$usr_cookie" '{"settings":{"APP_TITLE":"X"}}')"; gui_split "$out"
    assert_exit "$status" 403 "gui: user may not write settings (403)"
    out="$(gui POST /api/settings "$dev_cookie" '{"settings":{"APP_TITLE":"X"}}')"; gui_split "$out"
    assert_exit "$status" 403 "gui: developer may not write settings (403)"
    out="$(gui POST /api/settings "$mgr_cookie" '{"settings":{"APP_TITLE":"X"}}')"; gui_split "$out"
    assert_exit "$status" 403 "gui: manager may not write settings (403)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"APP_URL":"not a url"}}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: invalid APP_URL rejected (400)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"APP_URL":"ftp://example.com"}}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: non-http APP_URL rejected (400)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"APP_LOGO_URL":"not a url"}}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: invalid APP_LOGO_URL rejected (400)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"APP_LOGO_URL":"ftp://example.com/logo.png"}}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: non-http APP_LOGO_URL rejected (400)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"APP_LOGO_URL":"https://example.com/logo.png"}}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: valid APP_LOGO_URL saved (200)"
    out="$(gui GET /api/branding)"; gui_split "$out"
    assert_exit "$status" 200 "gui: branding endpoint is public (200)"
    assert_contains "$body" "logo.png" "gui: branding returns the logo URL"
    # SPINNER_COLOR round-trip (0.2.21): save -> settings
    # read-back + public branding; unknown color rejected.
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"SPINNER_COLOR":"violet"}}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: SPINNER_COLOR saved (200)"
    assert_contains "$(cat "$BASE/installer.conf")" "SPINNER_COLOR=violet" "gui: SPINNER_COLOR lands in installer.conf"
    out="$(gui GET /api/settings "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: settings read-back after SPINNER_COLOR save (200)"
    assert_contains "$body" '"SPINNER_COLOR":"violet"' "gui: SPINNER_COLOR reads back in settings"
    out="$(gui GET /api/branding)"; gui_split "$out"
    assert_contains "$body" '"spinner_color":"violet"' "gui: branding returns the spinner color (pre-login)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"SPINNER_COLOR":"neon"}}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: unknown SPINNER_COLOR rejected (400)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"GUI_PORT":"51820"}}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: GUI_PORT 51820 rejected (400)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"GUI_BIND":"0.0.0.0"}}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: GUI_BIND 0.0.0.0 rejected (400)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"TRUST_PROXY":"maybe"}}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: TRUST_PROXY must be yes/no (400)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"AGENT_BIND":"0.0.0.0"}}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: AGENT_BIND is not editable (400)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"BASE":"/tmp/evil"}}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: BASE is not editable (400)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"NOPE":"x"}}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: unknown setting rejected (400)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"APP_TITLE":"../../etc/passwd"}}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: path-looking APP_TITLE is stored as data, not a path (200)"
    assert_contains "$(cat "$BASE/installer.conf")" "APP_TITLE=../../etc/passwd" "gui: installer.conf holds the title verbatim (data, never executed)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"APP_TITLE":"My VPN","TRUST_PROXY":"yes"}}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: superadmin writes settings (200)"
    assert_contains "$body" '"restart_required":{"gui":true' "gui: TRUST_PROXY change reports a GUI restart"
    assert_contains "$(cat "$BASE/installer.conf")" "APP_TITLE=My VPN" "gui: installer.conf updated atomically"
    assert_contains "$(cat "$BASE/installer.conf")" "TRUST_PROXY=yes" "gui: TRUST_PROXY saved"
    assert_file "$BASE/backups/installer.conf."* "gui: settings write takes a backup first"
    out="$(gui GET /api/settings "$super_cookie")"; gui_split "$out"
    assert_contains "$body" "My VPN" "gui: settings GET re-reads the file (fresh values)"
    # Regression test for 0.2.15 (Alex 2026-12-11): a GUI settings
    # save rewrote installer.conf as root:root 0600, so the
    # unprivileged Express backend could no longer read it — GET
    # /api/settings silently fell back to the startup config and
    # TRUST_PROXY showed "no" again, and a GUI restart then failed
    # outright (Express exits when it cannot read installer.conf
    # at startup). A save must preserve the file's mode and
    # owner/group. Simulate the install-time grant (root:<group>
    # 0640, lib/web.sh _web_grant_secret_access) and prove the
    # grant survives the save — the read-back through the API and
    # the read as an unprivileged user (nobody stands in for the
    # wireguard-gui user) both have to see the saved value.
    chmod 640 "$BASE/installer.conf"
    if [[ "$EUID" -eq 0 ]] && getent group nogroup >/dev/null 2>&1; then
        chgrp nogroup "$BASE/installer.conf"
    fi
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"TRUST_PROXY":"no"}}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: TRUST_PROXY flip for grant test saved (200)"
    assert_contains "$(cat "$BASE/installer.conf")" "TRUST_PROXY=no" "gui: TRUST_PROXY flipped in the file"
    assert_exit "$(stat -c %a "$BASE/installer.conf")" 640 "gui: settings save preserves the installer.conf mode"
    if [[ "$EUID" -eq 0 ]] && command -v setpriv >/dev/null 2>&1 && getent group nogroup >/dev/null 2>&1; then
        assert_exit "$(stat -c %G "$BASE/installer.conf")" "nogroup" "gui: settings save preserves the installer.conf group"
        # The production split, simulated: the temp tree is 0700,
        # so open the path for traversal first (no listing).
        chmod 711 "$TMP" "$BASE"
        setpriv --reuid=65534 --regid=65534 --clear-groups cat "$BASE/installer.conf" >"$TMP/nobody-read.out" 2>"$TMP/nobody-read.err"
        assert_exit "$?" 0 "gui: unprivileged backend user can still read installer.conf after a save"
        assert_contains "$(cat "$TMP/nobody-read.out")" "TRUST_PROXY=no" "gui: unprivileged read sees the saved value"
    else
        printf '[SKIP] installer.conf unprivileged-read test needs root + setpriv + nogroup\n'
    fi
    out="$(gui GET /api/settings "$super_cookie")"; gui_split "$out"
    assert_contains "$body" '"TRUST_PROXY":"no"' "gui: settings GET reads TRUST_PROXY back after the save"
    # Restore TRUST_PROXY=yes for the rest of the test.
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"TRUST_PROXY":"yes"}}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: TRUST_PROXY restored (200)"
    # GUI startup-style read (0.2.15): Express loadConfig() is
    # what the backend runs at startup — it has no fallback and
    # exits when installer.conf is unreadable, which is exactly
    # how the restart left the GUI down on node1. Run it as the
    # unprivileged user and prove it sees the saved value.
    if [[ "$EUID" -eq 0 ]] && command -v setpriv >/dev/null 2>&1 && getent group nogroup >/dev/null 2>&1; then
        # config.js lives under $ROOT (root-owned home, not
        # traversable by nobody), so run a byte-identical copy
        # from the temp tree instead — same code, same read.
        # chmod 644: the umask here is 007, so the copy would
        # otherwise be unreadable; cd into $TMP: node resolves
        # the -e script's parent package.json from the cwd and
        # /home/hatch/package.json is unreadable for nobody.
        cp "$ROOT/web/server/lib/config.js" "$TMP/config-check.js"
        chmod 644 "$TMP/config-check.js"
        (cd "$TMP" && setpriv --reuid=65534 --regid=65534 --clear-groups env WG_BASE="$BASE" WG_INSTALLER_CONF="$BASE/installer.conf" node -e 'const c=require(process.argv[1]).loadConfig(); console.log(c.TRUST_PROXY);' "$TMP/config-check.js" >"$TMP/nobody-load.out" 2>"$TMP/nobody-load.err")
        assert_exit "$?" 0 "gui: unprivileged backend user can load the config at startup after a save"
        assert_contains "$(cat "$TMP/nobody-load.out")" "yes" "gui: startup-style read sees the saved TRUST_PROXY"
    fi
    # IP forwarding: applied live via the sysctl mock + NAT rules
    # in wg0.conf, and the failure path reports instead of lying.
    # (setup_env already writes IP_FORWARDING=yes, so flip it to
    # no first — otherwise the change to yes is a no-op.)
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"IP_FORWARDING":"no"}}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: IP forwarding off saved (200)"
    assert_contains "$body" "net.ipv4.ip_forward=0" "gui: IP forwarding off applied live"
    # Same defect as TRUST_PROXY above (same writeConfig): the
    # IP_FORWARDING save must preserve the grant too.
    assert_exit "$(stat -c %a "$BASE/installer.conf")" 640 "gui: IP forwarding save preserves the installer.conf mode"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"IP_FORWARDING":"yes"}}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: IP forwarding change saved (200)"
    assert_contains "$body" "net.ipv4.ip_forward=1" "gui: IP forwarding applied live"
    assert_contains "$body" '"interface":true' "gui: IP forwarding reports an interface restart for the NAT rules"
    assert_contains "$(cat "$MOCK_STATE/sysctl-calls.log")" "net.ipv4.ip_forward=1" "gui: sysctl was called for IP forwarding"
    assert_contains "$(cat "$BASE/wg0.conf")" "MASQUERADE" "gui: NAT rules written to wg0.conf"
    assert_file "$TMP/sysctl-d.conf" "gui: persistent sysctl file written"
    out="$(gui POST /api/settings/restart-services "$usr_cookie" '{}')"; gui_split "$out"
    assert_exit "$status" 403 "gui: user may not restart services (403)"
    out="$(gui POST /api/settings/restart-services "$super_cookie" '{}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: restart-services scheduled (200)"
    assert_contains "$body" "restart_scheduled" "gui: restart response confirms scheduling"
    # The restart is scheduled 500 ms after the response, so the
    # agent is still alive to answer the next calls.
    sleep 1
    assert_contains "$(cat "$MOCK_STATE/calls.log")" "restart wireguard-gui wireguard-agent" "gui: restart calls systemctl for both services"
    # Failure path: sysctl fails -> saved, but apply_failed, never
    # a plain success. The agent is restarted with the failing
    # mock to prove it (the mock reads its env at call time).
    stop_agent_gui
    export WG_MOCK_SYSCTL_FAIL=1
    if ! start_agent_gui; then fail "gui: agent did not restart for sysctl-fail test"; unset WG_MOCK_SYSCTL_FAIL; stop_all_gui; teardown_env; return 0; fi
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"IP_FORWARDING":"no"}}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: IP forwarding off is still saved when applying fails (200)"
    assert_contains "$body" "apply_failed" "gui: failed application is reported, not hidden"
    assert_contains "$body" "could not be applied live" "gui: failure reason is surfaced"
    assert_contains "$(cat "$BASE/installer.conf")" "IP_FORWARDING=no" "gui: value saved even when applying failed"
    stop_agent_gui
    unset WG_MOCK_SYSCTL_FAIL
    if ! start_agent_gui; then fail "gui: agent did not restart after sysctl-fail test"; stop_all_gui; teardown_env; return 0; fi
    # Audit trail: the agent log carries the user + settings actions.
    assert_contains "$(cat "$TMP/agent.log")" "user-role-change" "gui: role change is audit-logged"
    assert_contains "$(cat "$TMP/agent.log")" "user-reset-token" "gui: reset token issue is audit-logged"
    assert_contains "$(cat "$TMP/agent.log")" "settings-change" "gui: settings change is audit-logged"
    assert_contains "$(cat "$TMP/agent.log")" "settings-restart-services" "gui: service restart is audit-logged"
    assert_not_contains "$(cat "$TMP/agent.log")" "reset_token\":\"" "gui: audit log never contains a reset token"

    # Forgot password: one-time token, reuse rejected.
    reset_token="$(wg_cli user reset-password usr 2>/dev/null | sed -n '2p')"
    out="$(gui POST /api/auth/forgot-password '' "{\"username\":\"usr\",\"reset_token\":\"$reset_token\",\"new_password\":\"UsrNewPass1\"}")"; gui_split "$out"
    assert_exit "$status" 200 "gui: forgot-password with valid token -> 200"
    out="$(gui POST /api/auth/forgot-password '' "{\"username\":\"usr\",\"reset_token\":\"$reset_token\",\"new_password\":\"UsrNewPass2\"}")"; gui_split "$out"
    assert_exit "$status" 400 "gui: reset token reuse rejected (400)"
    gui_login usr UsrNewPass1 usr_cookie || { stop_all_gui; teardown_env; return 0; }

    # Agent unreachable: the backend answers 502, not a hang or a 500.
    stop_agent_gui
    out="$(gui GET /api/clients "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 502 "gui: agent unreachable -> 502"
    assert_contains "$body" "agent_unavailable" "gui: agent unreachable reports agent_unavailable"
    out="$(gui GET /api/settings "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: settings still answer when the agent is down (200)"
    assert_contains "$body" "reachable\":false" "gui: settings report the agent unreachable"
    if ! start_agent_gui; then fail "gui: agent did not restart"; stop_all_gui; teardown_env; return 0; fi
    out="$(gui GET /api/clients "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: clients work again after agent restart (200)"

    # Logout clears the session.
    out="$(gui POST /api/auth/logout "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: logout -> 200"
    out="$(gui GET /api/auth/me "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 401 "gui: session is gone after logout (401)"

    stop_all_gui
    unset WG_AGENT_PORT WG_GUI_PORT WG_GUI_BIND WG_SYSCTL_D_FILE
    teardown_env
}

# test_initial_superadmin_password: the random initial password
# (0.2.11, Alex 2026-12-10). Fresh users.db with no superadmin
# -> ensure-superadmin generates a random password (two runs on
# two fresh DBs differ), the hash verifies (login works), the
# plaintext never lands in logs or files, the credentials are
# printed once by the CLI, and an existing superadmin is never
# regenerated (second call: no creation, old password still
# works). update.sh never calls ensure-superadmin.
test_initial_superadmin_password() {
    if ! command -v node >/dev/null 2>&1; then fail "initial password: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "initial password: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\n' >> "$BASE/installer.conf"
    local port=51899
    local token out status body super_id super_idt pw1 pw2
    local agent_pid=""

    api() { node "$ROOT/tests/agent_http.js" "$port" "$1" "$2" "${3:-}" "${4:-}" "${5:-}"; }
    sign() { node "$ROOT/tests/agent_identity.js" "$BASE/agent-identity-secret" "$1" "$2" "$3" "${4:-}"; }
    split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | tail -n +2)"
    }
    start_agent() {
        WG_AGENT_CLI="$ROOT/bin/wireguard" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_agent() {
        if [[ -n "${agent_pid:-}" ]]; then
            kill "$agent_pid" 2>/dev/null || true
            wait "$agent_pid" 2>/dev/null || true
            agent_pid=""
        fi
    }

    wg_cli agent token-create >/dev/null 2>&1
    token="$(cat "$BASE/agent-token")"
    # First creation: random password, printed once, no default.
    out="$(node "$ROOT/agent/user-cli.js" ensure-superadmin 2>&1)"
    assert_contains "$out" "Initial superadmin account created" "initial password: superadmin created on a fresh DB"
    assert_contains "$out" "Initial password (shown once" "initial password: CLI shows the generated password once"
    assert_not_contains "$out" "superadmin / superadmin" "initial password: no default password printed"
    assert_not_contains "$out" "default password" "initial password: no default password mentioned"
    pw1="$(printf '%s' "$out" | tail -n 1)"
    [[ "${#pw1}" -ge 16 ]] && pass "initial password: generated password is at least 16 chars" || fail "initial password: generated password is at least 16 chars (got ${#pw1})"
    # The hash verifies: login with the generated password works.
    super_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='superadmin';")"
    super_idt="$(sign "$super_id" superadmin superadmin)"
    if ! start_agent; then fail "initial password: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"superadmin","password":"'"$pw1"'"}')"; split "$out"
    assert_exit "$status" 200 "initial password: login with the generated password works (200)"
    assert_contains "$body" "must_change_password\":true" "initial password: login reports must_change_password"
    # The one-time log line: present once, names NO password.
    assert_contains "$(cat "$TMP/agent.log")" "Initial superadmin still uses its generated initial password" "initial password: agent log has the reminder line"
    assert_not_contains "$(cat "$TMP/agent.log")" "superadmin / superadmin" "initial password: agent log prints no password"
    [[ "$(grep -c 'Initial superadmin still uses' "$TMP/agent.log")" == "1" ]] \
        && pass "initial password: log line appears exactly once" \
        || fail "initial password: log line appears exactly once"
    # The plaintext never lands in any file under BASE or in the log.
    if grep -rF -- "$pw1" "$BASE" "$TMP/agent.log" >/dev/null 2>&1; then
        fail "initial password: plaintext password found in a file or log"
    else
        pass "initial password: plaintext password in no file or log"
    fi
    # Existing superadmin: no regeneration, old password still works.
    out="$(node "$ROOT/agent/user-cli.js" ensure-superadmin 2>&1)"
    assert_contains "$out" "Users already exist" "initial password: second call creates nothing"
    assert_not_contains "$out" "Initial password (shown once" "initial password: second call shows no password"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"superadmin","password":"'"$pw1"'"}')"; split "$out"
    assert_exit "$status" 200 "initial password: first password still works after the second call (200)"
    stop_agent
    teardown_env
    # Second fresh DB: a DIFFERENT random password.
    setup_env
    out="$(node "$ROOT/agent/user-cli.js" ensure-superadmin 2>&1)"
    pw2="$(printf '%s' "$out" | tail -n 1)"
    if [[ "$pw1" != "$pw2" ]]; then
        pass "initial password: two fresh installs get different passwords"
    else
        fail "initial password: two fresh installs get different passwords"
    fi
    teardown_env
    # update.sh never touches the superadmin.
    assert_not_contains "$(cat "$ROOT/update.sh")" "ensure-superadmin" "initial password: update.sh never creates a superadmin"
}

# test_security_reminder_alert: no first-login force anymore
# (0.2.11, Alex 2026-12-10) — after login the dashboard shows a
# dismissible warning alert while the initial password and/or
# the placeholder e-mail are still active. The gate (agent,
# Express, frontend) is gone entirely; the /change-password
# page stays as the voluntary change route.
test_security_reminder_alert() {
    local dash="$ROOT/web/frontend/src/pages/Dashboard.tsx"
    local auth="$ROOT/web/frontend/src/lib/auth.tsx"
    local login="$ROOT/web/frontend/src/pages/Login.tsx"
    local app="$ROOT/web/frontend/src/App.tsx"
    local api="$ROOT/web/frontend/src/lib/api.ts"
    local page="$ROOT/web/frontend/src/pages/ChangePassword.tsx"
    local account="$ROOT/web/frontend/src/pages/Account.tsx"
    local security="$ROOT/web/frontend/src/pages/Security.tsx"
    # The reminder logic: three variants, dismiss for this session only.
    assert_contains "$(cat "$auth")" "securityReminder" "alert: securityReminder helper exists"
    assert_contains "$(cat "$auth")" "SECURITY_ALERT_DISMISSED_KEY" "alert: dismiss key exists"
    assert_contains "$(cat "$auth")" "sessionStorage.removeItem(SECURITY_ALERT_DISMISSED_KEY)" "alert: logout clears the dismiss key"
    assert_not_contains "$(cat "$auth")" "isFirstLoginPending" "alert: first-login gate helper gone"
    # The dashboard shows it, with actions + dismiss.
    assert_contains "$(cat "$dash")" "securityReminder(user)" "alert: dashboard computes the reminder"
    assert_contains "$(cat "$dash")" 'variant="warning"' "alert: dashboard warning alert"
    assert_contains "$(cat "$dash")" 'to="/security?tab=password"' "alert: action links to the password tab"
    assert_contains "$(cat "$dash")" 'to="/account?tab=email"' "alert: action links to the e-mail tab"
    assert_contains "$(cat "$dash")" "sessionStorage.setItem(SECURITY_ALERT_DISMISSED_KEY" "alert: dismiss stores the username for this session"
    assert_contains "$(cat "$dash")" "securityAlert.dismiss" "alert: dismiss button has an accessible label"
    # ?tab= deep links work on both pages (through the shared
    # usePersistentTab hook since 0.2.15, not a direct
    # useSearchParams read anymore).
    assert_contains "$(cat "$account")" "usePersistentTab" "alert: /account honours ?tab="
    assert_contains "$(cat "$security")" "usePersistentTab" "alert: /security honours ?tab="
    # No forced redirect anywhere.
    assert_not_contains "$(cat "$app")" "isFirstLoginPending" "alert: app has no first-login redirect"
    assert_not_contains "$(cat "$app")" 'navigate("/change-password"' "alert: app never forces the change page"
    assert_not_contains "$(cat "$login")" "isFirstLoginPending" "alert: login has no first-login redirect"
    assert_contains "$(cat "$login")" 'navigate("/"' "alert: login always lands on the dashboard"
    assert_not_contains "$(cat "$api")" "skipFirstLogin" "alert: skip API gone"
    assert_not_contains "$(cat "$page")" "isFirstLoginPending" "alert: change page has no gate"
    # The gate is gone on the backend too.
    assert_not_contains "$(cat "$ROOT/agent/lib/router.js")" "password_change_required" "alert: agent has no gate error anymore"
    assert_not_contains "$(cat "$ROOT/web/server/lib/auth.js")" "requirePasswordChanged" "alert: Express gate helper gone"
    assert_not_contains "$(cat "$ROOT/web/server/routes/auth.js")" "skip-first-login" "alert: Express skip route gone"
    # i18n for the alert text in all three languages.
    for lang in de en ru; do
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/dashboard.json")" "securityAlert" "alert: dashboard strings exist ($lang)"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/dashboard.json")" "changePassword" "alert: password action exists ($lang)"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/dashboard.json")" "changeEmail" "alert: e-mail action exists ($lang)"
        assert_contains "$(cat "$ROOT/web/frontend/src/locales/$lang/dashboard.json")" "dismiss" "alert: dismiss string exists ($lang)"
    done
}

# test_default_logo: the shield is the default logo (0.2.11,
# Alex 2026-12-10, image image-3e37962b.png) — bundled in the
# frontend, default when no custom URL is set, favicon too.
test_default_logo() {
    local logo="$ROOT/web/frontend/src/components/AppLogo.tsx"
    local index="$ROOT/web/frontend/index.html"
    local dist="$ROOT/web/frontend/dist/index.html"
    assert_file "$ROOT/web/frontend/public/logo.png" "logo: bundled shield exists"
    # The file is the PNG Alex sent (PNG magic bytes).
    local magic
    magic="$(head -c 8 "$ROOT/web/frontend/public/logo.png" | od -An -tx1 | tr -d ' \n')"
    [[ "$magic" == "89504e470d0a1a0a" ]] && pass "logo: bundled file is a PNG" || fail "logo: bundled file is a PNG (magic $magic)"
    assert_contains "$(cat "$index")" 'rel="icon"' "logo: favicon link in index.html"
    assert_contains "$(cat "$index")" 'href="/logo.png"' "logo: favicon points at the bundled shield"
    assert_contains "$(cat "$logo")" 'DEFAULT_LOGO = "/logo.png"' "logo: default logo is the bundled shield"
    assert_contains "$(cat "$logo")" "logoUrl && !failed ? logoUrl : DEFAULT_LOGO" "logo: custom URL wins, shield is the fallback"
    assert_not_contains "$(cat "$logo")" '"W"' "logo: no W lettermark anymore"
    assert_not_contains "$(cat "$logo")" "<span" "logo: no lettermark element anymore (only the img)"
    # The built output serves the favicon (test_frontend_build ran
    # before this test and rebuilt dist/).
    if [[ -f "$dist" ]]; then
        assert_contains "$(cat "$dist")" "logo.png" "logo: built index.html references the shield favicon"
        assert_file "$ROOT/web/frontend/dist/logo.png" "logo: built output contains the shield"
    else
        fail "logo: dist/index.html missing (frontend build did not run?)"
    fi
}

# test_gui_revocations_unprivileged: the live change-password
# 500 (0.2.4, node1 2026-12-10). The GUI backend runs as the
# unprivileged wireguard-gui user and must WRITE
# <base>/express-session-revocations.json on every logout,
# password change and password reset — but BASE is 710 (group
# traverse-only), so the backend can never CREATE the file
# itself. The installer pre-creates it (see
# _web_ensure_revocations_file in lib/web.sh); this test runs
# the backend against a BASE it cannot write to and asserts the
# password change + logout still answer 200. Root-only skip:
# root bypasses directory permissions, so the failure cannot
# reproduce under root — the non-root CI run covers it.
test_gui_revocations_unprivileged() {
    if [[ "$EUID" -eq 0 ]]; then
        printf '[SKIP] revocations test needs a non-root backend user (root bypasses directory permissions; covered by the non-root run)\n'
        return 0
    fi
    if ! command -v node >/dev/null 2>&1; then fail "revocations: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "revocations: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\nGUI_BIND=127.0.0.1\nGUI_PORT=51898\n' >> "$BASE/installer.conf"
    export WG_AGENT_PORT=51899 WG_GUI_PORT=51898 WG_GUI_BIND=127.0.0.1
    # On a real host the agent runs as root, so its SQLite writes
    # succeed whatever BASE's mode is. In this sim the agent runs
    # as the same UID as the backend, so a 555 BASE would wrongly
    # block the agent's DB writes too (SQLite needs the directory
    # writable for its journal). Keep the DBs on a writable side
    # directory and symlink them into BASE: SQLite follows the
    # symlink and journals next to the real file, while the
    # backend still cannot create files in BASE itself.
    mkdir -p "$TMP/db"
    ln -s "$TMP/db/users.db" "$BASE/users.db"
    ln -s "$TMP/db/audit.db" "$BASE/audit.db"
    local gui_port=51898 agent_port=51899
    local out status body super_cookie agent_pid="" gui_pid=""

    gui() { node "$ROOT/tests/gui_http.js" "$gui_port" "$1" "$2" "${3:-}" "${4:-}"; }
    gui_split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | grep -v '^Set-Cookie:' | tail -n +2)"
    }
    gui_cookie() {
        printf '%s' "$1" | grep '^Set-Cookie:' | sed 's/^Set-Cookie: //; s/;.*//' | head -n 1
    }
    start_agent_gui() {
        WG_AGENT_CLI="$ROOT/bin/wireguard" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$agent_port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    start_gui() {
        node "$ROOT/web/server/server.js" >>"$TMP/gui.log" 2>&1 &
        gui_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/gui_http.js" "$gui_port" GET /api/health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_all() {
        if [[ -n "${gui_pid:-}" ]]; then kill "$gui_pid" 2>/dev/null || true; wait "$gui_pid" 2>/dev/null || true; gui_pid=""; fi
        if [[ -n "${agent_pid:-}" ]]; then kill "$agent_pid" 2>/dev/null || true; wait "$agent_pid" 2>/dev/null || true; agent_pid=""; fi
    }

    wg_cli agent token-create >/dev/null 2>&1
    ensure_superadmin
    # The session secret must exist before the backend starts
    # (the installer pre-creates it; the backend creates it on
    # first start only when BASE is writable — it is not here).
    openssl rand -hex 32 > "$BASE/express-session-secret" 2>/dev/null || node -e "require('fs').writeFileSync(process.env.WG_BASE + '/express-session-secret', require('crypto').randomBytes(32).toString('hex'))"
    chmod 600 "$BASE/express-session-secret"
    # The installer's grant step, exactly as lib/web.sh does it.
    # (wireguard-gui does not exist in the test env, so the
    # chown is skipped and the file stays owned by the test
    # user — the same effective access.)
    # shellcheck disable=SC1091
    source "$ROOT/lib/web.sh"
    _web_ensure_revocations_file
    assert_file "$BASE/express-session-revocations.json" "revocations: installer grant creates the file"
    assert_exit "$(stat -c '%a' "$BASE/express-session-revocations.json")" 600 "revocations: grant sets mode 600"
    if ! start_agent_gui; then fail "revocations: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi
    # BASE becomes non-writable now — the backend can still read
    # the secrets (owner r-x) but cannot create files in it.
    chmod 555 "$BASE"
    if ! start_gui; then fail "revocations: backend did not start (see $TMP/gui.log)"; stop_all; chmod 755 "$BASE"; teardown_env; return 0; fi
    out="$(gui POST /api/auth/login '' '{"username":"superadmin","password":"'"$SUPER_PASS"'"}')"; gui_split "$out"
    assert_exit "$status" 200 "revocations: login on a non-writable BASE (200)"
    super_cookie="$(gui_cookie "$out")"
    # This is the exact live failure: without the grant the
    # password change answers 500 AFTER the agent already
    # changed the password (revocations write fails).
    out="$(gui POST /api/auth/change-password "$super_cookie" '{"current_password":"'"$SUPER_PASS"'","new_password":"NewSuperPass1"}')"; gui_split "$out"
    assert_exit "$status" 200 "revocations: password change on a non-writable BASE (200)"
    assert_contains "$(cat "$BASE/express-session-revocations.json")" "superadmin" "revocations: password change wrote the revocations file"
    out="$(gui POST /api/auth/logout "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "revocations: logout on a non-writable BASE (200)"
    stop_all
    chmod 755 "$BASE"
    teardown_env
}

# test_email_required: e-mail is REQUIRED for every user (Alex,
# 2026-12-09) — otherwise forgot-password is pointless. The
# initial superadmin is the ONE documented exception with the
# placeholder superadmin@local; `wireguard user create` and the API
# require a real, valid, unique address. The initial credentials
# are documented in README.md, docs/GUI.md and docs/SECURITY.md.
test_email_required() {
    if ! command -v node >/dev/null 2>&1; then fail "email required: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "email required: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\n' >> "$BASE/installer.conf"
    local out rc
    ensure_superadmin
    out="$(sqlite3 "$BASE/users.db" "SELECT email FROM users WHERE username='superadmin';")"
    assert_contains "$out" "superadmin@local" "email: initial superadmin has the placeholder e-mail"
    out="$(wg_cli user create noemail --role user --password 'NoMailPass123' 2>&1)"; rc=$?
    assert_contains "$out" "Usage" "email: create without e-mail shows usage"
    [[ "$rc" != "0" ]] && pass "email: create without e-mail exits non-zero" || fail "email: create without e-mail exits non-zero"
    out="$(wg_cli user create badmail --role user --password 'BadMailPass1' --email 'not-an-email' 2>&1)"; rc=$?
    assert_contains "$out" "Invalid e-mail" "email: create with invalid e-mail rejected"
    [[ "$rc" != "0" ]] && pass "email: invalid e-mail exits non-zero" || fail "email: invalid e-mail exits non-zero"
    out="$(wg_cli user create upper --role user --password 'UpperPass123' --email 'UPPER@EXAMPLE.COM' 2>&1)"
    assert_contains "$out" "User created: upper" "email: create with upper-case address works"
    out="$(sqlite3 "$BASE/users.db" "SELECT email FROM users WHERE username='upper';")"
    assert_contains "$out" "upper@example.com" "email: stored address is lower-cased"
    out="$(wg_cli user create dup --role user --password 'DupPass1234' --email 'Upper@Example.com' 2>&1)"; rc=$?
    assert_contains "$out" "already in use" "email: duplicate address (case-insensitive) rejected"
    [[ "$rc" != "0" ]] && pass "email: duplicate e-mail exits non-zero" || fail "email: duplicate e-mail exits non-zero"
    # The initial credentials are documented where Alex asked:
    # a RANDOM initial password, shown once — no default password.
    for f in "$ROOT/README.md" "$ROOT/docs/GUI.md" "$ROOT/docs/SECURITY.md"; do
        grep -qi 'random initial password' "$f" \
            && pass "email: $(basename "$f") documents the random initial password" \
            || fail "email: $(basename "$f") documents the random initial password"
        grep -q 'superadmin@local' "$f" \
            && pass "email: $(basename "$f") documents the placeholder e-mail" \
            || fail "email: $(basename "$f") documents the placeholder e-mail"
    done
    teardown_env
}

# test_smtp: SMTP settings via the GUI (agent), SMTP password in
# a separate mode-600 file (never in installer.conf, never in a
# response or a log), test e-mail, and forgot-password by e-mail
# against a mock SMTP server (tests/smtp_mock.js). No real mail
# is ever sent. Unknown addresses get the same response as known
# ones (no user enumeration).
test_smtp() {
    if ! command -v node >/dev/null 2>&1; then fail "smtp: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "smtp: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\n' >> "$BASE/installer.conf"
    local port=51899
    local token out status body super_id super_idt smtp_pid="" smtp_port="" agent_pid=""
    local mail_count_before mail_count_after reset_token

    api() { node "$ROOT/tests/agent_http.js" "$port" "$1" "$2" "${3:-}" "${4:-}" "${5:-}"; }
    sign() { node "$ROOT/tests/agent_identity.js" "$BASE/agent-identity-secret" "$1" "$2" "$3" "${4:-}"; }
    split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | tail -n +2)"
    }
    mail_count() { [[ -f "$TMP/smtp-mail.jsonl" ]] && tr -d ' ' <<< "$(wc -l < "$TMP/smtp-mail.jsonl")" || echo 0; }
    start_agent() {
        WG_AGENT_CLI="$ROOT/bin/wireguard" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_all() {
        if [[ -n "${agent_pid:-}" ]]; then kill "$agent_pid" 2>/dev/null || true; wait "$agent_pid" 2>/dev/null || true; agent_pid=""; fi
        if [[ -n "${smtp_pid:-}" ]]; then kill "$smtp_pid" 2>/dev/null || true; wait "$smtp_pid" 2>/dev/null || true; smtp_pid=""; fi
    }

    token="$(wg_cli agent token-create 2>/dev/null | tail -n 1)"
    ensure_superadmin
    wg_cli user create usr --role user --password 'UsrPass123' --email 'usr@example.com' >/dev/null 2>&1
    super_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='superadmin';")"
    super_idt="$(sign "$super_id" superadmin superadmin)"
    if ! start_agent; then fail "smtp: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi
    # First-login gate: password + placeholder e-mail change.
    out="$(api POST /api/v1/auth/change-password "$token" "$super_idt" '{"current_password":"'"$SUPER_PASS"'","new_password":"NewSuperPass1"}')"; split "$out"
    assert_exit "$status" 200 "smtp: superadmin changes initial password (200)"
    super_idt="$(sign "$super_id" superadmin superadmin)"
    out="$(api PATCH /api/v1/account/email "$token" "$super_idt" '{"email":"superadmin@example.com"}')"; split "$out"
    assert_exit "$status" 200 "smtp: superadmin changes placeholder e-mail (200)"

    # SMTP not configured yet: forgot-password by e-mail reports
    # that, creates no token and sends nothing.
    out="$(api POST /api/v1/auth/forgot-password-request "$token" '' '{"email":"usr@example.com"}')"; split "$out"
    assert_exit "$status" 200 "smtp: forgot-request without SMTP -> 200 (generic)"
    assert_contains "$body" '"smtp_configured":false' "smtp: forgot-request reports SMTP not configured"
    out="$(sqlite3 "$BASE/users.db" "SELECT reset_token_hash FROM users WHERE username='usr';")"
    [[ -z "$out" ]] && pass "smtp: no reset token created without SMTP" || fail "smtp: no reset token created without SMTP"

    # Mock SMTP server (plain, AUTH LOGIN, captures mail).
    node "$ROOT/tests/smtp_mock.js" "$TMP/smtp-mail.jsonl" > "$TMP/smtp-mock.out" 2>&1 &
    smtp_pid=$!
    local _
    for _ in $(seq 1 50); do
        grep -q '^PORT=' "$TMP/smtp-mock.out" 2>/dev/null && break
        sleep 0.1
    done
    smtp_port="$(sed -n 's/^PORT=//p' "$TMP/smtp-mock.out")"
    [[ -n "$smtp_port" ]] && pass "smtp: mock server listening" || { fail "smtp: mock server listening"; stop_all; teardown_env; return 0; }

    # Invalid SMTP settings are rejected; the password is not a
    # setting (it lives in its own file, never in installer.conf).
    out="$(api POST /api/v1/settings "$token" "$super_idt" '{"settings":{"SMTP_PORT":"99999"}}')"; split "$out"
    assert_exit "$status" 400 "smtp: invalid SMTP port rejected (400)"
    out="$(api POST /api/v1/settings "$token" "$super_idt" '{"settings":{"SMTP_FROM":"bad"}}')"; split "$out"
    assert_exit "$status" 400 "smtp: invalid SMTP_FROM rejected (400)"
    out="$(api POST /api/v1/settings "$token" "$super_idt" '{"settings":{"SMTP_HOST":"not a host!!"}}')"; split "$out"
    assert_exit "$status" 400 "smtp: invalid SMTP_HOST rejected (400)"
    out="$(api POST /api/v1/settings "$token" "$super_idt" '{"settings":{"SMTP_SECURE":"weird"}}')"; split "$out"
    assert_exit "$status" 400 "smtp: invalid SMTP_SECURE rejected (400)"
    out="$(api POST /api/v1/settings "$token" "$super_idt" '{"settings":{"SMTP_PASSWORD":"secret"}}')"; split "$out"
    assert_exit "$status" 400 "smtp: SMTP_PASSWORD is not a setting (400)"
    out="$(api POST /api/v1/settings "$token" "$super_idt" "{\"settings\":{\"SMTP_HOST\":\"127.0.0.1\",\"SMTP_PORT\":\"$smtp_port\",\"SMTP_FROM\":\"gui@example.com\",\"SMTP_SECURE\":\"none\",\"SMTP_USER\":\"smtpuser\"}}")"; split "$out"
    assert_exit "$status" 200 "smtp: SMTP settings saved (200)"
    assert_contains "$(cat "$BASE/installer.conf")" "SMTP_HOST=127.0.0.1" "smtp: installer.conf holds SMTP_HOST"
    assert_not_contains "$(cat "$BASE/installer.conf")" "SmtpPass123" "smtp: installer.conf never holds the password"

    # The password lives in its own mode-600 file and is never
    # returned by any API or written to any log.
    out="$(api POST /api/v1/settings/smtp-password "$token" "$super_idt" '{"password":"SmtpPass123"}')"; split "$out"
    assert_exit "$status" 200 "smtp: SMTP password stored (200)"
    assert_contains "$body" '"password_set":true' "smtp: password response reports password_set"
    assert_not_contains "$body" "SmtpPass123" "smtp: password response leaks no password"
    assert_file "$BASE/smtp-password" "smtp: password file exists"
    assert_contains "$(stat -c %a "$BASE/smtp-password")" "600" "smtp: password file is mode 600"
    out="$(api GET /api/v1/settings/smtp "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 200 "smtp: SMTP status read (200)"
    assert_contains "$body" '"password_set":true' "smtp: status reports password_set"
    assert_contains "$body" '"configured":true' "smtp: status reports configured"
    assert_not_contains "$body" "SmtpPass123" "smtp: status response leaks no password"
    assert_not_contains "$(cat "$TMP/agent.log")" "SmtpPass123" "smtp: agent log leaks no password"

    # Test e-mail goes to the superadmin's own address.
    out="$(api POST /api/v1/settings/test-email "$token" "$super_idt" '{}')"; split "$out"
    assert_exit "$status" 200 "smtp: test e-mail sent (200)"
    assert_contains "$body" "superadmin@example.com" "smtp: test e-mail goes to the superadmin"
    [[ "$(mail_count)" == "1" ]] && pass "smtp: mock received the test e-mail" || fail "smtp: mock received the test e-mail"
    assert_contains "$(cat "$TMP/smtp-mail.jsonl")" "test e-mail" "smtp: test mail has the right subject"

    # Forgot-password by e-mail: known address gets a mail with
    # a one-time token; the token works once, then is consumed.
    out="$(api POST /api/v1/auth/forgot-password-request "$token" '' '{"email":"usr@example.com"}')"; split "$out"
    assert_exit "$status" 200 "smtp: forgot-request for a known address -> 200"
    assert_contains "$body" '"smtp_configured":true' "smtp: forgot-request reports SMTP configured"
    [[ "$(mail_count)" == "2" ]] && pass "smtp: mock received the reset e-mail" || fail "smtp: mock received the reset e-mail"
    reset_token="$(node -e "const fs=require('fs'); const lines=fs.readFileSync('$TMP/smtp-mail.jsonl','utf8').trim().split('\n'); const m=JSON.parse(lines[lines.length-1]); const t=(m.data.match(/[0-9a-f]{64}/)||[])[0]; console.log(t||'');")"
    [[ -n "$reset_token" ]] && pass "smtp: reset e-mail carries a token" || fail "smtp: reset e-mail carries a token"
    out="$(api POST /api/v1/auth/reset-password "$token" '' "{\"username\":\"usr\",\"reset_token\":\"$reset_token\",\"new_password\":\"UsrMailPass1\"}")"; split "$out"
    assert_exit "$status" 200 "smtp: reset with the e-mailed token works (200)"
    out="$(api POST /api/v1/auth/reset-password "$token" '' "{\"username\":\"usr\",\"reset_token\":\"$reset_token\",\"new_password\":\"UsrMailPass2\"}")"; split "$out"
    assert_exit "$status" 400 "smtp: e-mailed token is single-use (400)"

    # Unknown address: the SAME response, no mail, no token.
    mail_count_before="$(mail_count)"
    out="$(api POST /api/v1/auth/forgot-password-request "$token" '' '{"email":"nobody@example.com"}')"; split "$out"
    assert_exit "$status" 200 "smtp: forgot-request for an unknown address -> 200 (same response)"
    assert_contains "$body" '"request_received":true' "smtp: unknown address gets the generic response"
    assert_contains "$body" '"smtp_configured":true' "smtp: unknown address still reports SMTP configured"
    mail_count_after="$(mail_count)"
    [[ "$mail_count_before" == "$mail_count_after" ]] && pass "smtp: unknown address sends no mail" || fail "smtp: unknown address sends no mail"

    # Rate limit: 5 requests per address per 10 minutes, the
    # 6th is rejected (unknown address, so no mail is involved).
    local i
    for i in 1 2 3 4 5; do
        out="$(api POST /api/v1/auth/forgot-password-request "$token" '' '{"email":"ratelimit@example.com"}')"; split "$out"
        assert_exit "$status" 200 "smtp: rate-limit request $i -> 200"
    done
    out="$(api POST /api/v1/auth/forgot-password-request "$token" '' '{"email":"ratelimit@example.com"}')"; split "$out"
    assert_exit "$status" 429 "smtp: 6th forgot-request in 10 minutes -> 429"

    # Clearing the password removes the file; auth then fails.
    out="$(api POST /api/v1/settings/smtp-password "$token" "$super_idt" '{"password":""}')"; split "$out"
    assert_exit "$status" 200 "smtp: clearing the SMTP password works (200)"
    assert_contains "$body" '"password_set":false' "smtp: cleared password reports password_set false"
    [[ ! -f "$BASE/smtp-password" ]] && pass "smtp: password file removed" || fail "smtp: password file removed"
    out="$(api POST /api/v1/settings/test-email "$token" "$super_idt" '{}')"; split "$out"
    assert_exit "$status" 400 "smtp: test e-mail without a password fails cleanly (400)"

    stop_all
    teardown_env
}

# test_twofa: two-factor authentication (0.2.13) at the agent
# level — the TOTP unit checks with the real code (no mocks),
# then the agent API end to end: default optional login, setup
# start/confirm, login requires 2FA, wrong code 401, valid code
# 200, backup code works once then dead, policy required-all
# forces setup via the pending token, policy required-roles
# forces only listed roles, 5 bad codes -> 429, CLI 2fa status /
# reset (and reset without --yes fails), non-superadmin cannot
# change the policy (403 settings:write), and the schema
# migration for a pre-0.2.13 users.db (columns + backup-codes
# table added by ensureUsersDb).
test_twofa() {
    if ! command -v node >/dev/null 2>&1; then fail "twofa: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "twofa: sqlite3 is not installed"; return 0; fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\n' >> "$BASE/installer.conf"
    local port=51899
    local token out status body agent_pid=""
    local super_id dev_id mgr_id usr_id lim_id super_idt dev_idt mgr_idt usr_idt lim_idt
    local secret code backup_code pending

    # api <method> <path> [token] [identity] [body]: one HTTP call.
    api() { node "$ROOT/tests/agent_http.js" "$port" "$1" "$2" "${3:-}" "${4:-}" "${5:-}"; }
    sign() { node "$ROOT/tests/agent_identity.js" "$BASE/agent-identity-secret" "$1" "$2" "$3" "${4:-}"; }
    split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | tail -n +2)"
    }
    # totp_code <secret> [offset_ms]: the TOTP code for a moment,
    # computed with the real agent code (agent/lib/totp.js).
    totp_code() { node "$ROOT/tests/totp_code.js" "$@"; }
    # json_field <json> <field>: one string field out of a JSON body.
    json_field() { node "$ROOT/tests/json_field.js" "$1" "$2"; }
    start_agent() {
        WG_AGENT_CLI="$ROOT/bin/wireguard" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_agent() {
        if [[ -n "${agent_pid:-}" ]]; then
            kill "$agent_pid" 2>/dev/null || true
            wait "$agent_pid" 2>/dev/null || true
            agent_pid=""
        fi
    }

    # --- Node-level TOTP unit checks with the real code. ---
    cat > "$TMP/totp_unit.js" <<'EOF'
const assert = require('node:assert');
const totp = require(process.argv[2]);
const secret = totp.generateSecret();
assert.strictEqual(totp.base32Decode(secret).length, 20, 'secret is 20 bytes');
assert.strictEqual(totp.base32Encode(totp.base32Decode(secret)), secret, 'base32 round-trip');
const now = Date.now();
const code = totp.totpCode(secret, now);
assert.ok(totp.verifyTotp(secret, code, now), 'current code verifies');
assert.ok(totp.verifyTotp(secret, totp.totpCode(secret, now - 30000), now), 'previous step verifies (clock skew)');
assert.ok(totp.verifyTotp(secret, totp.totpCode(secret, now + 30000), now), 'next step verifies (clock skew)');
assert.ok(!totp.verifyTotp(secret, totp.totpCode(secret, now - 60000), now), 'two steps away fails');
assert.ok(!totp.verifyTotp(secret, '000000', now) || code === '000000', 'wrong code fails');
assert.ok(!totp.verifyTotp(secret, '12345', now), 'short code fails');
assert.ok(!totp.verifyTotp('not-base32!!', code, now), 'malformed secret fails');
const url = totp.otpauthUrl('WireGuard Installer', 'usr', secret);
assert.ok(url.startsWith('otpauth://totp/'), 'otpauth URL scheme');
assert.ok(url.includes('secret=' + secret), 'otpauth URL carries the secret');
assert.ok(url.includes('algorithm=SHA1') && url.includes('digits=6') && url.includes('period=30'), 'otpauth URL parameters');
const bc = totp.generateBackupCodes();
assert.strictEqual(bc.plain.length, 10, 'ten backup codes');
assert.strictEqual(bc.hashes.length, 10, 'ten backup code hashes');
assert.ok(bc.plain.every((c) => /^\d{4}-\d{4}$/.test(c)), 'backup codes are XXXX-XXXX');
assert.strictEqual(new Set(bc.plain).size, 10, 'backup codes are unique');
assert.ok(!bc.plain.some((c) => bc.hashes.includes(c)), 'only hashes are stored, never the plain codes');
const enc = totp.encryptSecret({ BASE: process.argv[3] }, secret);
assert.ok(enc.startsWith('totp-v1$'), 'encrypted secret format');
assert.strictEqual(totp.decryptSecret({ BASE: process.argv[3] }, enc), secret, 'secret decrypts');
assert.strictEqual(totp.decryptSecret({ BASE: process.argv[3] }, 'totp-v1$00$00$00'), null, 'bad ciphertext fails closed');
assert.ok(!totp.verifyTotp(secret, bc.plain[0].replace('-', ''), now), 'a backup code is not a TOTP code');
console.log('totp unit checks passed');
EOF
    out="$(node "$TMP/totp_unit.js" "$ROOT/agent/lib/totp.js" "$BASE" 2>&1)"; local rc=$?
    [[ "$rc" == "0" ]] && pass "twofa: TOTP unit checks with the real code" || fail "twofa: TOTP unit checks with the real code ($out)"
    assert_contains "$out" "totp unit checks passed" "twofa: unit script reports success"

    # --- Agent-level: users + agent up. ---
    token="$(wg_cli agent token-create 2>/dev/null | tail -n 1)"
    ensure_superadmin
    wg_cli user create dev --role developer --password 'DevPass123' --email 'dev@example.com' >/dev/null 2>&1
    wg_cli user create mgr --role manager --password 'MgrPass123' --email 'mgr@example.com' >/dev/null 2>&1
    wg_cli user create usr --role user --password 'UsrPass123' --email 'usr@example.com' >/dev/null 2>&1
    wg_cli user create lim --role user --password 'LimPass123' --email 'lim@example.com' >/dev/null 2>&1
    wg_cli user create usr2 --role user --password 'Usr2Pass123' --email 'usr2@example.com' >/dev/null 2>&1
    super_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='superadmin';")"
    dev_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='dev';")"
    mgr_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='mgr';")"
    usr_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='usr';")"
    lim_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='lim';")"
    super_idt="$(sign "$super_id" superadmin superadmin)"
    dev_idt="$(sign "$dev_id" dev developer)"
    mgr_idt="$(sign "$mgr_id" mgr manager)"
    usr_idt="$(sign "$usr_id" usr user)"
    lim_idt="$(sign "$lim_id" lim user)"
    if ! start_agent; then fail "twofa: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi

    # Default policy is optional: a login without 2FA is a full login.
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"usr","password":"UsrPass123"}')"; split "$out"
    assert_exit "$status" 200 "twofa: optional policy — login without 2FA is a full login (200)"
    assert_contains "$body" "user_id" "twofa: optional login returns the full user record"
    assert_contains "$body" '"twofa_required":false' "twofa: optional login is not 2FA-required"
    # A user without 2FA may not disable or regenerate (nothing to disable).
    out="$(api POST /api/v1/auth/2fa/disable "$token" "$usr_idt" '{"password":"UsrPass123","code":"123456"}')"; split "$out"
    assert_exit "$status" 400 "twofa: disable without 2FA -> 400"
    out="$(api POST /api/v1/auth/2fa/backup-codes "$token" "$usr_idt" '{"code":"123456"}')"; split "$out"
    assert_exit "$status" 400 "twofa: regenerate without 2FA -> 400"

    # Setup: start returns the otpauth URL + secret; confirm with
    # a wrong code fails, with the real code activates 2FA and
    # mints 10 backup codes (shown once).
    # Step 1 of the stepped setup modal (0.2.15): setup/start
    # verifies the CURRENT PASSWORD server-side before it mints
    # a secret — a missing or wrong password never reaches
    # step 2.
    out="$(api POST /api/v1/auth/2fa/setup/start "$token" "$usr_idt" '{}')"; split "$out"
    assert_exit "$status" 400 "twofa: setup start without a password -> 400"
    out="$(api POST /api/v1/auth/2fa/setup/start "$token" "$usr_idt" '{"password":"WrongPass123"}')"; split "$out"
    assert_exit "$status" 401 "twofa: setup start with a wrong password -> 401"
    out="$(api POST /api/v1/auth/2fa/setup/start "$token" "$usr_idt" '{"password":"UsrPass123"}')"; split "$out"
    assert_exit "$status" 200 "twofa: setup start -> 200"
    assert_contains "$body" "otpauth://totp/" "twofa: setup start returns the otpauth URL"
    secret="$(json_field "$body" secret)"
    [[ -n "$secret" ]] && pass "twofa: setup start returns the secret" || fail "twofa: setup start returns the secret"
    out="$(api POST /api/v1/auth/2fa/setup/confirm "$token" "$usr_idt" "{\"code\":\"$(totp_code "$secret" -60000)\"}")"; split "$out"
    assert_exit "$status" 401 "twofa: setup confirm with a wrong code -> 401"
    code="$(totp_code "$secret")"
    out="$(api POST /api/v1/auth/2fa/setup/confirm "$token" "$usr_idt" "{\"code\":\"$code\"}")"; split "$out"
    assert_exit "$status" 200 "twofa: setup confirm with the real code -> 200"
    assert_contains "$body" '"enabled":true' "twofa: setup confirm reports enabled"
    backup_code="$(json_field "$body" backup_codes | head -n 1)"
    [[ "$(json_field "$body" backup_codes | grep -c .)" == "10" ]] && pass "twofa: setup mints 10 backup codes" || fail "twofa: setup mints 10 backup codes"
    # The secret is stored encrypted, never in plaintext.
    assert_not_contains "$(sqlite3 "$BASE/users.db" "SELECT totp_secret FROM users WHERE username='usr';")" "$secret" "twofa: secret is stored encrypted, not in plaintext"
    assert_contains "$(sqlite3 "$BASE/users.db" "SELECT totp_secret FROM users WHERE username='usr';")" "totp-v1\$" "twofa: stored secret has the totp-v1 format"
    assert_exit "$(sqlite3 "$BASE/users.db" "SELECT totp_enabled FROM users WHERE username='usr';")" 1 "twofa: totp_enabled is set in the database"
    assert_exit "$(sqlite3 "$BASE/users.db" "SELECT COUNT(*) FROM totp_backup_codes WHERE user_id=$usr_id;")" 10 "twofa: 10 backup code hashes stored"

    # Login now requires the second factor: password OK returns
    # the pending token (200, no session), the code completes it.
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"usr","password":"UsrPass123"}')"; split "$out"
    assert_exit "$status" 200 "twofa: login with 2FA enabled -> 200 (pending, not a session)"
    assert_contains "$body" '"twofa_required":true' "twofa: login answers twofa_required"
    assert_not_contains "$body" "user_id" "twofa: pending login returns no user record"
    pending="$(json_field "$body" pending_token)"
    [[ -n "$pending" ]] && pass "twofa: pending login carries a pending token" || fail "twofa: pending login carries a pending token"
    # The wrong code is the code from two steps away — outside
    # the ±1 window, so it is deterministically wrong (a fixed
    # "000000" could theoretically BE the current code).
    out="$(api POST /api/v1/auth/login/2fa "$token" '' "{\"pending_token\":\"$pending\",\"code\":\"$(totp_code "$secret" -60000)\"}")"; split "$out"
    assert_exit "$status" 401 "twofa: second login step with a wrong code -> 401"
    # A code from the adjacent time step passes (clock skew window).
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"usr","password":"UsrPass123"}')"; split "$out"
    pending="$(json_field "$body" pending_token)"
    code="$(totp_code "$secret" -30000)"
    out="$(api POST /api/v1/auth/login/2fa "$token" '' "{\"pending_token\":\"$pending\",\"code\":\"$code\"}")"; split "$out"
    assert_exit "$status" 200 "twofa: code from the previous time step passes (window)"
    assert_contains "$body" "user_id" "twofa: second step returns the full user record"
    # A pending token is single use.
    out="$(api POST /api/v1/auth/login/2fa "$token" '' "{\"pending_token\":\"$pending\",\"code\":\"$code\"}")"; split "$out"
    assert_exit "$status" 401 "twofa: a used pending token is dead (401)"

    # Backup code: works once, then dead.
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"usr","password":"UsrPass123"}')"; split "$out"
    pending="$(json_field "$body" pending_token)"
    out="$(api POST /api/v1/auth/login/2fa "$token" '' "{\"pending_token\":\"$pending\",\"code\":\"${backup_code//-/}\"}")"; split "$out"
    assert_exit "$status" 200 "twofa: backup code logs in (200)"
    out="$(api GET /api/v1/account "$token" "$usr_idt")"; split "$out"
    assert_contains "$body" '"twofa_backup_codes_left":9' "twofa: one backup code consumed (9 left)"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"usr","password":"UsrPass123"}')"; split "$out"
    pending="$(json_field "$body" pending_token)"
    out="$(api POST /api/v1/auth/login/2fa "$token" '' "{\"pending_token\":\"$pending\",\"code\":\"${backup_code//-/}\"}")"; split "$out"
    assert_exit "$status" 401 "twofa: the same backup code is dead after one use (401)"

    # Rate limiting: a fresh user with 2FA — 5 wrong codes are
    # 401, the 6th is 429 (same limit as failed logins).
    out="$(api POST /api/v1/auth/2fa/setup/start "$token" "$lim_idt" '{"password":"LimPass123"}')"; split "$out"
    secret="$(json_field "$body" secret)"
    code="$(totp_code "$secret")"
    out="$(api POST /api/v1/auth/2fa/setup/confirm "$token" "$lim_idt" "{\"code\":\"$code\"}")"; split "$out"
    assert_exit "$status" 200 "twofa: rate-limit user setup succeeds (200)"
    for i in 1 2 3 4 5; do
        out="$(api POST /api/v1/auth/login "$token" '' '{"username":"lim","password":"LimPass123"}')"; split "$out"
        pending="$(json_field "$body" pending_token)"
        out="$(api POST /api/v1/auth/login/2fa "$token" '' "{\"pending_token\":\"$pending\",\"code\":\"$(totp_code "$secret" -60000)\"}")"; split "$out"
        assert_exit "$status" 401 "twofa: wrong code $i/5 -> 401"
    done
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"lim","password":"LimPass123"}')"; split "$out"
    pending="$(json_field "$body" pending_token)"
    out="$(api POST /api/v1/auth/login/2fa "$token" '' "{\"pending_token\":\"$pending\",\"code\":\"$(totp_code "$secret" -60000)\"}")"; split "$out"
    assert_exit "$status" 429 "twofa: 6th wrong code in 10 minutes -> 429"

    # Policy required-all: a user without 2FA is forced into setup.
    printf 'TWOFA_POLICY=required-all\n' >> "$BASE/installer.conf"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"dev","password":"DevPass123"}')"; split "$out"
    assert_exit "$status" 200 "twofa: required-all login -> 200 (pending setup, not a session)"
    assert_contains "$body" '"twofa_setup_required":true' "twofa: required-all login answers twofa_setup_required"
    assert_not_contains "$body" "user_id" "twofa: forced setup returns no user record"
    pending="$(json_field "$body" pending_token)"
    out="$(api POST /api/v1/auth/2fa/setup/start-pending "$token" '' "{\"pending_token\":\"$pending\"}")"; split "$out"
    assert_exit "$status" 200 "twofa: forced setup start-pending -> 200"
    secret="$(json_field "$body" secret)"
    code="$(totp_code "$secret")"
    out="$(api POST /api/v1/auth/2fa/setup/confirm-pending "$token" '' "{\"pending_token\":\"$pending\",\"code\":\"$code\"}")"; split "$out"
    assert_exit "$status" 200 "twofa: forced setup confirm-pending completes the login (200)"
    assert_contains "$body" "user_id" "twofa: forced setup returns the full user record"
    assert_contains "$body" "backup_codes" "twofa: forced setup returns the backup codes once"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"dev","password":"DevPass123"}')"; split "$out"
    assert_contains "$body" '"twofa_required":true' "twofa: dev now has 2FA (login requires the second step)"

    # Policy required-roles (manager only): mgr is forced, usr2 is not.
    printf 'TWOFA_POLICY=required-roles\nTWOFA_REQUIRED_ROLES=manager\n' >> "$BASE/installer.conf"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"mgr","password":"MgrPass123"}')"; split "$out"
    assert_contains "$body" '"twofa_setup_required":true' "twofa: required-roles forces the listed role (manager)"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"usr2","password":"Usr2Pass123"}')"; split "$out"
    assert_exit "$status" 200 "twofa: required-roles leaves other roles alone (200)"
    assert_contains "$body" "user_id" "twofa: unlisted role logs in fully"
    assert_not_contains "$body" "twofa_setup_required" "twofa: unlisted role has no setup requirement"
    # Unknown role names match nobody; an unknown mode falls back to optional.
    printf 'TWOFA_REQUIRED_ROLES=nosuchrole\n' >> "$BASE/installer.conf"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"mgr","password":"MgrPass123"}')"; split "$out"
    assert_contains "$body" "user_id" "twofa: unknown role name matches nobody (full login)"
    # Back to optional for the remaining checks.
    sed -i '/^TWOFA_POLICY=/d; /^TWOFA_REQUIRED_ROLES=/d' "$BASE/installer.conf"
    printf 'TWOFA_POLICY=optional\n' >> "$BASE/installer.conf"

    # Non-superadmin cannot change the policy (403 settings:write).
    out="$(api POST /api/v1/settings "$token" "$usr_idt" '{"settings":{"TWOFA_POLICY":"required-all"}}')"; split "$out"
    assert_exit "$status" 403 "twofa: non-superadmin cannot change the policy (403)"
    # Superadmin can — and the change takes effect immediately.
    out="$(api POST /api/v1/settings "$token" "$super_idt" '{"settings":{"TWOFA_POLICY":"required-all"}}')"; split "$out"
    assert_exit "$status" 200 "twofa: superadmin changes the policy (200)"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"usr2","password":"Usr2Pass123"}')"; split "$out"
    assert_contains "$body" '"twofa_setup_required":true' "twofa: policy change via API takes effect immediately"
    out="$(api POST /api/v1/settings "$token" "$super_idt" '{"settings":{"TWOFA_POLICY":"optional"}}')"; split "$out"
    assert_exit "$status" 200 "twofa: policy reset to optional (200)"
    # Invalid policy values are rejected by validation.
    out="$(api POST /api/v1/settings "$token" "$super_idt" '{"settings":{"TWOFA_POLICY":"always"}}')"; split "$out"
    assert_exit "$status" 400 "twofa: invalid policy value -> 400"
    out="$(api POST /api/v1/settings "$token" "$super_idt" '{"settings":{"TWOFA_REQUIRED_ROLES":"bad role!"}}')"; split "$out"
    assert_exit "$status" 400 "twofa: invalid role list -> 400"

    # CLI recovery: status shows the state; reset refuses without
    # --yes and disables 2FA with it.
    out="$(wg_cli user 2fa status usr 2>&1)"
    assert_contains "$out" "enabled: yes" "twofa: CLI status shows 2FA enabled"
    assert_contains "$out" "backup codes left: 9" "twofa: CLI status shows the backup codes left"
    out="$(wg_cli user 2fa reset usr 2>&1)"; local rc=$?
    assert_contains "$out" "--yes" "twofa: CLI reset without --yes refuses"
    [[ "$rc" != "0" ]] && pass "twofa: CLI reset without --yes exits non-zero" || fail "twofa: CLI reset without --yes exits non-zero"
    out="$(wg_cli user 2fa reset usr --yes 2>&1)"
    assert_contains "$out" "disabled" "twofa: CLI reset with --yes disables 2FA"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"usr","password":"UsrPass123"}')"; split "$out"
    assert_contains "$body" "user_id" "twofa: after CLI reset the user logs in without 2FA"

    # Schema migration for a pre-0.2.13 users.db: drop the new
    # columns + table, re-run ensureUsersDb, they come back.
    sqlite3 "$BASE/users.db" "ALTER TABLE users DROP COLUMN totp_secret; ALTER TABLE users DROP COLUMN totp_enabled; ALTER TABLE users DROP COLUMN totp_enabled_at; DROP TABLE totp_backup_codes;" >/dev/null 2>&1
    assert_not_contains "$(sqlite3 "$BASE/users.db" 'PRAGMA table_info(users);')" "totp_secret" "twofa: fixture has no totp columns (pre-0.2.13 schema)"
    ensure_superadmin
    assert_contains "$(sqlite3 "$BASE/users.db" 'PRAGMA table_info(users);')" "totp_secret" "twofa: migration adds totp_secret"
    assert_contains "$(sqlite3 "$BASE/users.db" 'PRAGMA table_info(users);')" "totp_enabled" "twofa: migration adds totp_enabled"
    assert_contains "$(sqlite3 "$BASE/users.db" "SELECT name FROM sqlite_master WHERE type='table' AND name='totp_backup_codes';")" "totp_backup_codes" "twofa: migration recreates the backup codes table"

    stop_agent
    teardown_env
}

# test_twofa_gui: the 2FA flow through the real Express backend —
# GUI login with 2FA (second step via /api/auth/login/2fa),
# enable via the GUI (setup start/confirm), other sessions are
# revoked on enable (their /api/auth/me is 401), and the policy
# change via the GUI Settings API (superadmin only).
test_twofa_gui() {
    if ! command -v node >/dev/null 2>&1; then fail "twofa gui: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "twofa gui: sqlite3 is not installed"; return 0; fi
    if [[ ! -d "$ROOT/web/server/node_modules" ]]; then
        (cd "$ROOT/web/server" && npm ci --no-audit --no-fund >/dev/null 2>&1) \
            || { fail "twofa gui: npm ci for the backend failed"; return 0; }
    fi
    setup_env
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\nGUI_BIND=127.0.0.1\nGUI_PORT=51898\n' >> "$BASE/installer.conf"
    export WG_AGENT_PORT=51899 WG_GUI_PORT=51898 WG_GUI_BIND=127.0.0.1
    export WG_SYSCTL_D_FILE="$TMP/sysctl-d.conf"
    local gui_port=51898 agent_port=51899
    local out status body agent_pid="" gui_pid=""
    local secret code pending cookie_a cookie_b

    gui() { node "$ROOT/tests/gui_http.js" "$gui_port" "$1" "$2" "${3:-}" "${4:-}"; }
    gui_split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | grep -v '^Set-Cookie:' | tail -n +2)"
    }
    gui_cookie() {
        printf '%s' "$1" | grep '^Set-Cookie:' | sed 's/^Set-Cookie: //; s/;.*//' | head -n 1
    }
    totp_code() { node "$ROOT/tests/totp_code.js" "$@"; }
    json_field() { node "$ROOT/tests/json_field.js" "$1" "$2"; }
    start_agent_gui() {
        WG_AGENT_CLI="$ROOT/bin/wireguard" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
        agent_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/agent_http.js" "$agent_port" GET /health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_agent_gui() {
        if [[ -n "${agent_pid:-}" ]]; then
            kill "$agent_pid" 2>/dev/null || true
            wait "$agent_pid" 2>/dev/null || true
            agent_pid=""
        fi
    }
    start_gui() {
        node "$ROOT/web/server/server.js" >>"$TMP/gui.log" 2>&1 &
        gui_pid=$!
        local _
        for _ in $(seq 1 50); do
            out="$(node "$ROOT/tests/gui_http.js" "$gui_port" GET /api/health 2>/dev/null || true)"
            if [[ "$out" == 200* ]]; then return 0; fi
            sleep 0.1
        done
        return 1
    }
    stop_gui() {
        if [[ -n "${gui_pid:-}" ]]; then
            kill "$gui_pid" 2>/dev/null || true
            wait "$gui_pid" 2>/dev/null || true
            gui_pid=""
        fi
    }
    stop_all_gui() { stop_gui; stop_agent_gui; }

    wg_cli agent token-create >/dev/null 2>&1
    ensure_superadmin
    wg_cli user create usr --role user --password 'UsrPass123' --email 'usr@example.com' >/dev/null 2>&1
    if ! start_agent_gui; then fail "twofa gui: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi
    if ! start_gui; then fail "twofa gui: backend did not start (see $TMP/gui.log)"; stop_all_gui; teardown_env; return 0; fi

    # Two browsers log in as usr (policy optional, no 2FA yet).
    out="$(gui POST /api/auth/login '' '{"username":"usr","password":"UsrPass123"}')"; gui_split "$out"
    assert_exit "$status" 200 "twofa gui: first login without 2FA -> 200"
    cookie_a="$(gui_cookie "$out")"
    out="$(gui POST /api/auth/login '' '{"username":"usr","password":"UsrPass123"}')"; gui_split "$out"
    cookie_b="$(gui_cookie "$out")"
    [[ -n "$cookie_a" && -n "$cookie_b" && "$cookie_a" != "$cookie_b" ]] && pass "twofa gui: two sessions exist" || fail "twofa gui: two sessions exist"
    out="$(gui GET /api/auth/me "$cookie_b")"; gui_split "$out"
    assert_exit "$status" 200 "twofa gui: second session is alive before 2FA (200)"

    # Enable 2FA from browser A: setup start + confirm. Step 1
    # of the modal verifies the current password server-side —
    # a wrong password blocks the setup (401) before any secret
    # is minted.
    out="$(gui POST /api/auth/2fa/setup/start "$cookie_a" '{"password":"WrongPass123"}')"; gui_split "$out"
    assert_exit "$status" 401 "twofa gui: setup start with a wrong password -> 401"
    out="$(gui POST /api/auth/2fa/setup/start "$cookie_a" '{"password":"UsrPass123"}')"; gui_split "$out"
    assert_exit "$status" 200 "twofa gui: setup start via GUI -> 200"
    secret="$(json_field "$body" secret)"
    code="$(totp_code "$secret")"
    out="$(gui POST /api/auth/2fa/setup/confirm "$cookie_a" "{\"code\":\"$code\"}")"; gui_split "$out"
    assert_exit "$status" 200 "twofa gui: setup confirm via GUI -> 200"
    assert_contains "$body" '"enabled":true' "twofa gui: setup confirm reports enabled"
    # Browser A keeps working; browser B is revoked (must log in
    # again, with the new second factor).
    out="$(gui GET /api/auth/me "$cookie_a")"; gui_split "$out"
    assert_exit "$status" 200 "twofa gui: enabling session stays alive (200)"
    out="$(gui GET /api/auth/me "$cookie_b")"; gui_split "$out"
    assert_exit "$status" 401 "twofa gui: other session revoked on enable (401)"
    # The account endpoint reports the 2FA state.
    out="$(gui GET /api/account "$cookie_a")"; gui_split "$out"
    assert_contains "$body" '"twofa_enabled":true' "twofa gui: account reports twofa_enabled"
    assert_contains "$body" '"twofa_backup_codes_left":10' "twofa gui: account reports 10 backup codes left"

    # GUI login with 2FA: password step answers pending (200, no
    # cookie), the second step completes the login.
    out="$(gui POST /api/auth/login '' '{"username":"usr","password":"UsrPass123"}')"; gui_split "$out"
    assert_exit "$status" 200 "twofa gui: login with 2FA -> 200 (pending)"
    assert_contains "$body" '"twofa_required":true' "twofa gui: login answers twofa_required"
    [[ -z "$(gui_cookie "$out")" ]] && pass "twofa gui: pending login sets no cookie" || fail "twofa gui: pending login sets no cookie"
    pending="$(json_field "$body" pending_token)"
    out="$(gui POST /api/auth/login/2fa '' "{\"pending_token\":\"$pending\",\"code\":\"$(totp_code "$secret" -60000)\"}")"; gui_split "$out"
    assert_exit "$status" 401 "twofa gui: wrong second-step code -> 401"
    code="$(totp_code "$secret")"
    out="$(gui POST /api/auth/login/2fa '' "{\"pending_token\":\"$pending\",\"code\":\"$code\"}")"; gui_split "$out"
    assert_exit "$status" 200 "twofa gui: second login step -> 200"
    [[ -n "$(gui_cookie "$out")" ]] && pass "twofa gui: second step sets a session cookie" || fail "twofa gui: second step sets a session cookie"

    # Policy change via the GUI Settings API (superadmin only):
    # a plain user gets 403, the superadmin sets required-all.
    out="$(gui POST /api/auth/login '' '{"username":"superadmin","password":"'"$SUPER_PASS"'"}')"; gui_split "$out"
    local super_cookie; super_cookie="$(gui_cookie "$out")"
    out="$(gui POST /api/settings "$cookie_a" '{"settings":{"TWOFA_POLICY":"required-all"}}')"; gui_split "$out"
    assert_exit "$status" 403 "twofa gui: non-superadmin cannot change the policy via GUI (403)"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"TWOFA_POLICY":"required-all"}}')"; gui_split "$out"
    assert_exit "$status" 200 "twofa gui: superadmin changes the policy via GUI (200)"
    out="$(gui GET /api/settings "$super_cookie")"; gui_split "$out"
    assert_contains "$body" '"TWOFA_POLICY":"required-all"' "twofa gui: settings read back the new policy"
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"TWOFA_POLICY":"optional"}}')"; gui_split "$out"
    assert_exit "$status" 200 "twofa gui: policy reset to optional (200)"

    # Stepped setup modal (0.2.14 amendment): the Security tab
    # opens a 4-step modal like the password modal — no inline
    # wizard anymore. Step 1 verifies the current password
    # server-side (proved above: wrong password -> 401), step 2
    # shows the QR + a manual key masked by default, step 4
    # gates Finish on the "saved" checkbox; the policy dropdown
    # shows readable labels, not raw values.
    local modal="$ROOT/web/frontend/src/components/TwoFactorSetupModal.tsx"
    local setup_tsx="$ROOT/web/frontend/src/components/TwoFactorSetup.tsx"
    local settings_page="$ROOT/web/frontend/src/pages/Settings.tsx"
    local security_page="$ROOT/web/frontend/src/pages/Security.tsx"
    assert_contains "$(cat "$modal")" "Dialog" "twofa gui: setup modal renders a real dialog"
    assert_contains "$(cat "$modal")" "step" "twofa gui: setup modal has a step state"
    assert_contains "$(cat "$modal")" 'api.twofaSetupStart(password)' "twofa gui: step 1 verifies the password via setup/start"
    assert_contains "$(cat "$modal")" 'twoFactor.modal.wrongPassword' "twofa gui: step 1 shows an error for a wrong password"
    assert_contains "$(cat "$modal")" 'type={keyVisible ? "text" : "password"}' "twofa gui: step 2 manual key is masked by default"
    assert_contains "$(cat "$modal")" 'twoFactor.modal.keyShow' "twofa gui: step 2 manual key has a reveal toggle"
    assert_contains "$(cat "$modal")" 'twoFactor.modal.keyCopy' "twofa gui: step 2 manual key has a copy button"
    assert_contains "$(cat "$modal")" 'api.twofaSetupConfirm(code.trim())' "twofa gui: step 3 confirms the code like the wizard"
    assert_contains "$(cat "$modal")" "requireSaved" "twofa gui: step 4 requires the saved-codes checkbox"
    assert_contains "$(cat "$modal")" "showDownload" "twofa gui: step 4 offers the backup codes download"
    assert_contains "$(cat "$setup_tsx")" "requireSaved && !saved" "twofa gui: checkbox gates the Finish button"
    assert_contains "$(cat "$security_page")" "<TwoFactorSetupModal" "twofa gui: Security tab renders the setup modal"
    assert_contains "$(cat "$security_page")" "setupOpen" "twofa gui: modal open state"
    assert_not_contains "$(cat "$security_page")" "settingUp" "twofa gui: no inline setup wizard state anymore"
    assert_not_contains "$(cat "$security_page")" "start={startSetup}" "twofa gui: no inline setup wizard callbacks anymore"
    assert_contains "$(cat "$settings_page")" "policyLabel" "twofa gui: policy dropdown shows readable labels"
    assert_contains "$(cat "$settings_page")" '{(value: string | null) => policyLabel(value ?? twofaForm.TWOFA_POLICY ?? "optional")}' "twofa gui: policy dropdown renders the label, not the raw value"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/de/security.json")" "backupCodesSavedConfirm" "twofa gui: checkbox string exists (de)"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/en/security.json")" "backupCodesSavedConfirm" "twofa gui: checkbox string exists (en)"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/ru/security.json")" "backupCodesSavedConfirm" "twofa gui: checkbox string exists (ru)"
    assert_contains "$(cat "$ROOT/web/frontend/src/locales/de/security.json")" "modal" "twofa gui: modal strings exist (de)"

    stop_all_gui
    teardown_env
}

main() {
    chmod a+x "$ROOT/tests/mocks/"* 2>/dev/null || true
    test_syntax
    test_shellcheck
    test_node_check
    test_file_add_list
    test_file_auto_name_and_ip
    test_file_duplicate_and_invalid
    test_file_revoke
    test_file_sync_and_doctor
    test_file_backup
    test_installer_dry_run_file
    test_installer_nonroot_skip
    test_cli_installed_lib_dir
    test_cli_renamed_no_shadow
    test_web_install_backend_deps
    test_installer_dry_run_gui
    test_installer_adopts_existing_peers
    test_installer_empty_and_interface_only_proceed
    test_installer_remote_bootstrap_adopts
    test_installer_remote_rerun_existing_dir
    test_installer_remote_cwd_not_writable
    test_migrate_interactive_preview_default_no
    test_installer_adopted_install
    test_installer_local_no_download
    test_gui_toggle
    test_agent_api
    test_agent_resolves_real_wg
    test_agent_server_status_shadowed_path
    test_permissions_model
    test_initial_superadmin_password
    test_email_required
    test_smtp
    test_frontend_build
    test_default_logo
    test_i18n
    test_i18n_init_gate
    test_language_switcher_label
    test_gravatar
    test_useragent
    test_sessions_lib
    test_responsive_action_buttons
    test_topbar_account
    test_header_tailadmin
    test_sidebar_collapse
    test_account_tabs_security
    test_change_password_modal
    test_security_reminder_alert
    test_sessions
    test_toast_viewport_root
    test_logparse
    test_history
    test_client_history
    test_client_history_ui
    test_client_details_table
    test_placeholder_texts
    test_settings_tabs
    test_server_tabs_logs
    test_tabs_persist_in_url
    test_tabs_pills
    test_datetime_theme
    test_tabs_spacing
    test_audit_console_gui
    test_table_helpers
    test_pagination_generic
    test_list_actions_users_filters_client_tabs
    test_spinner
    test_audit_actors
    test_prefs_gui
    test_server_details_agent_rows
    test_server_details_table
    test_login_split
    test_modal_tailadmin
    test_gui_api
    test_twofa
    test_twofa_gui
    test_cli_user_set_role
    test_master_user_immunity
    test_users_schema_migration
    test_users_schema_upgrade
    test_audit_log
    test_user_preferences
    test_logstream
    test_gui_revocations_unprivileged
    test_migrate_dry_run
    test_migrate_file
    test_migrate_other_extra_ip_preserved
    test_migrate_mismatch
    test_migrate_broken_config
    test_migrate_adopt
    test_migrate_adopts_dir_peers
    test_migrate_force_readopts
    test_migrate_adopts_after_install_adopt
    test_update_refuses_without_install
    test_update_noop_when_current
    test_update_downgrade_refused_and_allowed
    test_update_upgrades_and_preserves
    test_update_renames_legacy_binary
    test_update_frontend_dist_kept_without_source_dist
    test_update_restarts_services_when_gui_on
    test_update_health_failure_reported
    test_update_health_retries_until_agent_ready
    test_update_backend_npm_ci
    test_update_prompt_visible_on_pty
    test_installer_refuses_reinstall
    test_cli_surface
    printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
    if [[ "$FAIL" -gt 0 ]]; then
        printf 'Failed tests:\n'
        printf ' - %s\n' "${FAILED_TESTS[@]}"
        exit 1
    fi
    exit 0
}

main "$@"
