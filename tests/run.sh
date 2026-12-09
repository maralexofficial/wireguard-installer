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
# Actions). Harmless when the bits are already set.
chmod +x "$ROOT/install.sh" "$ROOT/uninstall.sh" "$ROOT/bin/wg" \
    "$ROOT/scripts/migrate.sh" "$ROOT/tests/run.sh" \
    "$ROOT/tests/mocks/"* 2>/dev/null || true

assert_contains() { # assert_contains <haystack> <needle> <name>
    if printf '%s' "$1" | grep -Fq "$2"; then pass "$3"; else fail "$3 (missing: $2)"; fi
}
assert_not_contains() {
    if printf '%s' "$1" | grep -Fq "$2"; then fail "$3 (unexpected: $2)"; else pass "$3"; fi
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

# setup_env <storage_mode>: fresh temp base + config + server config.
setup_env() {
    local mode="${1:-file}"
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
STORAGE_MODE=$mode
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

wg_cli() {
    "$ROOT/bin/wg" "$@"
}

# --- syntax and lint -------------------------------------------------------

test_syntax() {
    local f rc=0
    while IFS= read -r -d '' f; do
        if ! bash -n "$f"; then
            fail "bash -n: $f"
            rc=1
        fi
    done < <(find "$ROOT/bin" "$ROOT/lib" "$ROOT/scripts" "$ROOT/tests" "$ROOT/install.sh" "$ROOT/uninstall.sh" -type f -name '*.sh' -print0; find "$ROOT/bin" "$ROOT/install.sh" "$ROOT/uninstall.sh" "$ROOT/tests/run.sh" -type f -print0)
    # Also check the extensionless entry points explicitly.
    for f in "$ROOT/bin/wg" "$ROOT/install.sh" "$ROOT/uninstall.sh" "$ROOT/scripts/migrate.sh"; do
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
    out="$(shellcheck -S warning "$ROOT/bin/wg" "$ROOT/install.sh" "$ROOT/uninstall.sh" "$ROOT/scripts/migrate.sh" "$ROOT/lib/"*.sh "$ROOT/tests/run.sh" 2>&1 || true)"
    if [[ -n "$out" ]]; then
        printf '%s\n' "$out"
        fail "shellcheck warnings/errors"
    else
        pass "shellcheck clean"
    fi
}

# --- file mode --------------------------------------------------------------

test_file_add_list() {
    setup_env file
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
    setup_env file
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
    setup_env file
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
    setup_env file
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
    setup_env file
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
    setup_env file
    wg_cli add alice >/dev/null 2>&1
    local count=0 f
    for f in "$BASE/backups"/wg0.conf.*; do
        [[ -e "$f" ]] && count=$((count + 1))
    done
    if [[ "$count" -ge 1 ]]; then pass "file: backup taken before change"; else fail "file: backup taken before change"; fi
    teardown_env
}

# --- sqlite mode ------------------------------------------------------------

test_sqlite_add_list_revoke() {
    setup_env sqlite
    if ! command -v sqlite3 >/dev/null 2>&1; then
        printf '[SKIP] sqlite3 not installed\n'
        teardown_env
        return 0
    fi
    local out
    out="$(wg_cli add bob 2>&1)"
    assert_contains "$out" "Client successfully created." "sqlite: add bob"
    assert_contains "$out" "Tunnel IP: 10.66.66.2" "sqlite: first client gets .2"
    assert_file "$BASE/clients.db" "sqlite: database created"
    assert_contains "$(cat "$BASE/wg0.conf")" "# Client: bob" "sqlite: wg0.conf generated from DB"
    assert_contains "$(cat "$BASE/wg0.conf")" "do not edit" "sqlite: generated config is marked as generated"
    out="$(wg_cli list 2>&1)"
    assert_contains "$out" "bob" "sqlite: list reads from DB"
    out="$(printf 'YES\n' | wg_cli revoke bob 2>&1)"
    assert_contains "$out" "successfully revoked" "sqlite: revoke with YES succeeds"
    assert_not_contains "$(wg_cli list 2>&1)" "bob" "sqlite: revoked client gone from DB list"
    teardown_env
}

test_sqlite_migration() {
    setup_env file
    if ! command -v sqlite3 >/dev/null 2>&1; then
        printf '[SKIP] sqlite3 not installed\n'
        teardown_env
        return 0
    fi
    wg_cli add alice >/dev/null 2>&1
    wg_cli add carol >/dev/null 2>&1
    local out
    out="$(wg_cli migrate-to-sqlite 2>&1)"
    assert_contains "$out" "Imported 2 client(s)" "sqlite: file->sqlite import"
    # Switch the mode in the config, then list from the DB.
    sed -i 's/STORAGE_MODE=file/STORAGE_MODE=sqlite/' "$BASE/installer.conf"
    out="$(wg_cli list 2>&1)"
    assert_contains "$out" "alice" "sqlite: migrated alice listed from DB"
    assert_contains "$out" "carol" "sqlite: migrated carol listed from DB"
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
    export WG_INSTALL_STORAGE=file
    export PATH="$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(bash "$ROOT/install.sh" 2>&1)"
    assert_contains "$out" "Installation complete." "installer: dry run completes (file)"
    assert_contains "$out" "Storage mode: file" "installer: dry run reports file mode"
    assert_file "$install_base/installer.conf" "installer: installer.conf written"
    assert_file "$install_base/wg0.conf" "installer: wg0.conf written"
    assert_file "$install_base/.dry-run/wg" "installer: CLI installed in dry run"
    assert_contains "$(cat "$install_base/installer.conf")" "BASE=$install_base" "installer: base path recorded"
    rm -rf "$tmp"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE WG_INSTALL_STORAGE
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
    cp -a "$ROOT/install.sh" "$ROOT/uninstall.sh" "$ROOT/bin" "$ROOT/lib" \
        "$ROOT/scripts" "$ROOT/tests" "$ROOT/agent" "$ROOT/web" \
        "$ROOT/VERSION" "$ROOT/README.md" "$ROOT/CHANGELOG.md" "$copy/"
    chmod -R a+rX "$copy"
    # With the skip variable the dry-run install completes as UID 1000.
    out="$(setpriv --reuid=1000 --regid=1000 --clear-groups env \
        PATH="$ROOT/tests/mocks:/usr/bin:/bin" \
        WG_INSTALL_DRY_RUN=1 WG_INSTALL_IF=wg0 WG_INSTALL_CIDR=10.66.66.0/24 \
        WG_INSTALL_SERVER_IP=10.66.66.1 WG_INSTALL_PORT=51820 \
        WG_INSTALL_ENDPOINT=203.0.113.10:51820 WG_INSTALL_DNS=1.1.1.1 \
        WG_INSTALL_FORWARDING=yes WG_INSTALL_BASE="$install_base" \
        WG_INSTALL_STORAGE=file WG_SKIP_ROOT_CHECK=1 \
        bash "$copy/install.sh" < /dev/null 2>&1)"
    assert_contains "$out" "Installation complete." "installer: non-root dry run completes with skip"
    assert_file "$install_base/installer.conf" "installer: non-root dry run writes installer.conf"
    # Without the variable the same user is still refused at the root check.
    out="$(setpriv --reuid=1000 --regid=1000 --clear-groups env \
        PATH="$ROOT/tests/mocks:/usr/bin:/bin" \
        bash "$copy/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_contains "$out" "ERROR: Run as root." "installer: non-root without skip is refused"
    # A dry run changes nothing on the system, so it needs no root
    # either — this is the case the CI installer tests exercise
    # (they all run with WG_INSTALL_DRY_RUN=1 and no skip variable).
    out="$(setpriv --reuid=1000 --regid=1000 --clear-groups env \
        PATH="$ROOT/tests/mocks:/usr/bin:/bin" \
        WG_INSTALL_DRY_RUN=1 WG_INSTALL_IF=wg0 WG_INSTALL_CIDR=10.66.66.0/24 \
        WG_INSTALL_SERVER_IP=10.66.66.1 WG_INSTALL_PORT=51820 \
        WG_INSTALL_ENDPOINT=203.0.113.10:51820 WG_INSTALL_DNS=1.1.1.1 \
        WG_INSTALL_FORWARDING=yes WG_INSTALL_BASE="$install_base" \
        WG_INSTALL_STORAGE=file \
        bash "$copy/install.sh" < /dev/null 2>&1)"
    assert_contains "$out" "Installation complete." "installer: non-root dry run completes without skip"
    rm -rf "$tmp"
}

test_installer_sqlite_fallback_missing_binary() {
    local tmp install_base nobin out
    tmp="$(mktemp -d)"
    install_base="$tmp/install"
    nobin="$tmp/nobin"
    mkdir -p "$nobin"
    # A PATH with the mocks and core tools, but deliberately no sqlite3.
    for tool in bash sh cat cp mkdir chmod rm mv grep sed awk date mktemp install openssl xxd base64 sha256sum head printf tr cut dirname basename; do
        command -v "$tool" >/dev/null 2>&1 && ln -sf "$(command -v "$tool")" "$nobin/$tool"
    done
    ln -sf "$ROOT/tests/mocks/wg" "$nobin/wg"
    ln -sf "$ROOT/tests/mocks/wg-quick" "$nobin/wg-quick"
    ln -sf "$ROOT/tests/mocks/ip" "$nobin/ip"
    ln -sf "$ROOT/tests/mocks/curl" "$nobin/curl"
    export WG_INSTALL_DRY_RUN=1
    export WG_INSTALL_IF=wg0 WG_INSTALL_CIDR=10.66.66.0/24
    export WG_INSTALL_SERVER_IP=10.66.66.1 WG_INSTALL_PORT=51820
    export WG_INSTALL_ENDPOINT=203.0.113.10:51820 WG_INSTALL_DNS=1.1.1.1
    export WG_INSTALL_FORWARDING=yes WG_INSTALL_BASE="$install_base"
    export WG_INSTALL_STORAGE=sqlite
    out="$(PATH="$nobin" bash "$ROOT/install.sh" 2>&1)"
    assert_contains "$out" "SQLite is unavailable" "installer: sqlite fallback reports unavailability"
    assert_contains "$out" "Falling back to file storage" "installer: sqlite fallback message"
    assert_contains "$out" "Installation complete." "installer: install continues after fallback"
    assert_contains "$(cat "$install_base/installer.conf")" "STORAGE_MODE=file" "installer: config records file mode after fallback"
    assert_no_file "$install_base/clients.db" "installer: no half database left behind"
    rm -rf "$tmp"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE WG_INSTALL_STORAGE
    export PATH="$ORIGINAL_PATH"
}

# --- migration (scripts/migrate.sh) ----------------------------------------
# Fixture: the REAL v1 layout as verified live on node1 2026-12-09.
# wg0.conf has NO "# Client:" markers — peers carry plain comments
# ("# Samsung Galaxy S22" -> .2, "# Laptop" -> .3). Client dirs are
# android-s22 (profile file named client.conf, with an extra
# AllowedIPs 10.255.250.1/32 that migration PRESERVES verbatim —
# migration migrates everything as-is; Alex deletes that dead IP
# himself as a separate manual step) and laptop (laptop.conf). No
# installer.conf, no tunnel-ip, no clients.db, exports/ empty.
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
    "$ROOT/scripts/migrate.sh" --base "$BASE" --yes "$@"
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

test_migrate_sqlite() {
    setup_v1_env
    if ! command -v sqlite3 >/dev/null 2>&1; then
        printf '[SKIP] sqlite3 not installed\n'
        teardown_env
        return 0
    fi
    local out rc
    out="$(migrate_cmd --storage sqlite 2>&1)"; rc=$?
    assert_exit "$rc" "0" "migrate: sqlite migration exits 0"
    assert_file "$BASE/clients.db" "migrate: sqlite database created"
    assert_contains "$(cat "$BASE/installer.conf")" "STORAGE_MODE=sqlite" "migrate: installer.conf records sqlite mode"
    out="$(sqlite3 "$BASE/clients.db" "SELECT name || '|' || tunnel_ip FROM clients ORDER BY name;")"
    assert_contains "$out" "android-s22|10.66.66.2" "migrate: sqlite has android-s22"
    assert_contains "$out" "laptop|10.66.66.3" "migrate: sqlite has laptop"
    out="$(sqlite3 "$BASE/clients.db" "SELECT action || ':' || client FROM audit_log ORDER BY client;")"
    assert_contains "$out" "migrate:android-s22" "migrate: audit log records android-s22"
    out="$(wg_cli list 2>&1)"
    assert_contains "$out" "android-s22" "migrate: sqlite list reads from DB"
    teardown_env
}

test_migrate_sqlite_fallback() {
    setup_v1_env
    local tmp nobin out rc
    tmp="$(mktemp -d)"
    nobin="$tmp/nobin"
    mkdir -p "$nobin"
    for tool in bash sh cat cp mkdir chmod rm mv grep sed awk date mktemp install printf tr cut dirname basename find sort; do
        command -v "$tool" >/dev/null 2>&1 && ln -sf "$(command -v "$tool")" "$nobin/$tool"
    done
    ln -sf "$ROOT/tests/mocks/wg" "$nobin/wg"
    ln -sf "$ROOT/tests/mocks/wg-quick" "$nobin/wg-quick"
    ln -sf "$ROOT/tests/mocks/ip" "$nobin/ip"
    ln -sf "$ROOT/tests/mocks/curl" "$nobin/curl"
    out="$(PATH="$nobin" migrate_cmd --storage sqlite 2>&1)"; rc=$?
    assert_exit "$rc" "0" "migrate: sqlite fallback exits 0"
    assert_contains "$out" "SQLite is unavailable" "migrate: sqlite fallback reports unavailability"
    assert_contains "$out" "Falling back to file storage" "migrate: sqlite fallback message"
    assert_contains "$(cat "$BASE/installer.conf")" "STORAGE_MODE=file" "migrate: config records file mode after fallback"
    assert_no_file "$BASE/clients.db" "migrate: no half database left behind"
    rm -rf "$tmp"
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

test_sqlite_old_schema_nullable() {
    local tmp db out
    tmp="$(mktemp -d)"
    db="$tmp/clients.db"
    sqlite3 "$db" "CREATE TABLE clients (name TEXT PRIMARY KEY, tunnel_ip TEXT UNIQUE NOT NULL, public_key TEXT NOT NULL, private_key TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active'); CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, client TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL); INSERT INTO clients VALUES ('old', '10.66.66.5', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=', '2026-01-01', '2026-01-01', '', 'active');"
    out="$(WG_BASE="$tmp" bash -c 'source "$0/lib/common.sh"; source "$0/lib/config.sh"; source "$0/lib/storage_sqlite.sh"; load_config; DB_PATH="$1"; sqlite_init; sqlite_query "SELECT \"notnull\" FROM pragma_table_info('\''clients'\'') WHERE name='\''private_key'\'';"; sqlite_query "SELECT name FROM clients;"' "$ROOT" "$db" 2>&1)"
    assert_contains "$out" "0" "sqlite: old schema migrated to nullable private_key"
    assert_contains "$out" "old" "sqlite: old schema migration preserves rows"
    rm -rf "$tmp"
}

# --- CLI surface --------------------------------------------------------------

test_cli_surface() {
    setup_env file
    local out
    out="$(wg_cli --help 2>&1)"
    assert_contains "$out" "wg server start" "cli: help lists server commands"
    assert_contains "$out" "wg doctor" "cli: help lists doctor"
    out="$(wg_cli --version 2>&1)"
    assert_contains "$out" "wireguard-installer 0.1.0" "cli: version is 0.1.0"
    out="$(wg_cli server show 2>&1)"
    assert_contains "$out" "Server IP:" "cli: server show prints server IP"
    assert_contains "$out" "Storage mode: file" "cli: server show prints storage mode"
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
    for f in "$ROOT/agent/server.js" "$ROOT/agent/user-cli.js" "$ROOT/agent/lib/"*.js "$ROOT/tests/agent_http.js" "$ROOT/tests/agent_identity.js" "$ROOT/tests/gui_http.js" "$ROOT/tests/smtp_mock.js" "$ROOT/web/server/server.js" "$ROOT/web/server/app.js" "$ROOT/web/server/lib/"*.js "$ROOT/web/server/routes/"*.js; do
        if ! node --check "$f"; then
            fail "node --check: $f"
            rc=1
        fi
    done
    [[ "$rc" -eq 0 ]] && pass "node --check on agent + GUI server JS files"
}

# test_agent_api: start the real agent (mocked wg/systemctl/journalctl,
# temp BASE, sqlite mode) and exercise the HTTP API end to end,
# including the Dual-Check identity model: forged booleans, missing
# and expired signatures, wrong role, role claimed in the token vs
# the database, must-change-password gate, and password-change
# revocation of old identity tokens. Roles are the new model
# (user/manager/developer/superadmin); the agent checks
# PERMISSIONS, never roles.
test_agent_api() {
    if ! command -v node >/dev/null 2>&1; then fail "agent api: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "agent api: sqlite3 is not installed"; return 0; fi
    setup_env sqlite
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
        WG_AGENT_CLI="$ROOT/bin/wg" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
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
    node "$ROOT/agent/user-cli.js" ensure-superadmin >/dev/null 2>&1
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

    # Superadmin with the initial password is gated until it changes.
    out="$(api GET /api/v1/clients "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 403 "agent: must-change-password gate (403)"
    assert_contains "$body" "password_change_required" "agent: gate reports password_change_required"

    # Login: wrong password 401, right password 200, no session token.
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"superadmin","password":"wrong"}')"; split "$out"
    assert_exit "$status" 401 "agent: login with wrong password -> 401"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"superadmin","password":"superadmin"}')"; split "$out"
    assert_exit "$status" 200 "agent: login with initial password -> 200"
    assert_contains "$body" "user_id" "agent: login returns user_id"
    assert_not_contains "$body" "session_token" "agent: login returns no session token"
    assert_contains "$body" "must_change_password\":true" "agent: login reports must_change_password"

    # Change the password; the old identity token dies with it.
    # The first-login gate is NOT lifted by the password change
    # alone: the e-mail is still the placeholder superadmin@local,
    # so clients stay blocked until the e-mail changes too.
    sleep 1
    out="$(api POST /api/v1/auth/change-password "$token" "$super_idt" '{"current_password":"superadmin","new_password":"NewSuperPass1"}')"; split "$out"
    assert_exit "$status" 200 "agent: change-password -> 200"
    out="$(api GET /api/v1/clients "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 403 "agent: identity issued before password change revoked (403)"
    assert_contains "$body" "identity_revoked" "agent: revoked identity reports identity_revoked"
    super_idt="$(sign "$super_id" superadmin superadmin)"
    out="$(api GET /api/v1/clients "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 403 "agent: gate still blocks with placeholder e-mail (403)"
    assert_contains "$body" "password_change_required" "agent: placeholder e-mail keeps the gate (password_change_required)"
    out="$(api PATCH /api/v1/account/email "$token" "$super_idt" '{"email":"superadmin@example.com"}')"; split "$out"
    assert_exit "$status" 200 "agent: superadmin changes placeholder e-mail (200)"
    assert_contains "$body" "superadmin@example.com" "agent: e-mail change reports the new address"
    out="$(api GET /api/v1/clients "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 200 "agent: gate lifts after password + e-mail change (200)"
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
test_permissions_model() {
    if ! command -v node >/dev/null 2>&1; then fail "permissions model: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "permissions model: sqlite3 is not installed"; return 0; fi
    setup_env sqlite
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
        WG_AGENT_CLI="$ROOT/bin/wg" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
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
    out="$(node -e "const {hasPermission}=require('$ROOT/agent/lib/permissions'); console.log(hasPermission(['*'],'future:thing')?'yes':'no'); console.log(hasPermission(['server:restart'],'server:stop')?'yes':'no'); console.log(hasPermission(['server:restart'],'server:restart')?'yes':'no');")"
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
    node "$ROOT/agent/user-cli.js" ensure-superadmin >/dev/null 2>&1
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
    out="$(api POST /api/v1/auth/change-password "$token" "$super_idt" '{"current_password":"superadmin","new_password":"NewSuperPass1"}')"; split "$out"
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

# test_gui_toggle: `wg gui on/off` toggles the agent service state
# (mocked systemctl tracks enabled/active), user management is
# refused while the GUI is off, and token-create also creates the
# identity secret.
test_gui_toggle() {
    setup_env file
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
    export WG_INSTALL_STORAGE=file
    export PATH="$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(bash "$ROOT/install.sh" 2>&1)"
    assert_contains "$out" "Installation complete." "installer gui on: dry run completes"
    assert_contains "$(cat "$install_base/.dry-run/agent-service")" "enabled" "installer gui on: agent service enabled"
    assert_file "$install_base/.dry-run/agent/server.js" "installer gui on: agent files installed"
    assert_file "$install_base/.dry-run/agent/lib/identity.js" "installer gui on: identity module installed"
    assert_file "$install_base/.dry-run/wireguard-agent.service" "installer gui on: unit installed"
    assert_file "$install_base/.dry-run/web/server/server.js" "installer gui on: web GUI backend installed"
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
    assert_contains "$(cat "$install_base/.dry-run/web-service")" "disabled" "installer gui off: web GUI service disabled"
    assert_contains "$(cat "$install_base/installer.conf")" "GUI_ENABLED=no" "installer gui off: GUI_ENABLED=no recorded"
    rm -rf "$tmp"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_GUI WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE WG_INSTALL_STORAGE
    export PATH="$ORIGINAL_PATH"
}

# test_installer_existing_peers_abort: install.sh must NEVER
# overwrite a wg0.conf that already has peers — rewriting it would
# delete every peer and kill all running tunnels. It aborts before
# any prompt, write or package install, and points at migrate.sh.
test_installer_existing_peers_abort() {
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
    export WG_INSTALL_STORAGE=file
    export PATH="$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(bash "$ROOT/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 1 "installer guard: aborts on existing peers (exit 1)"
    assert_contains "$out" "Existing WireGuard configuration with peers detected" "installer guard: abort message names the existing config"
    assert_contains "$out" "scripts/migrate.sh --dry-run" "installer guard: abort message points at migrate.sh"
    assert_not_contains "$out" "kept at" "installer guard: local mode has no kept-path message"
    assert_not_contains "$out" "Installation complete." "installer guard: no install after abort"
    after="$(sha256sum "$install_base/wg0.conf" | cut -d' ' -f1)"
    [[ "$before" == "$after" ]] && pass "installer guard: wg0.conf byte-identical after abort" || fail "installer guard: wg0.conf changed after abort"
    assert_no_file "$install_base/installer.conf" "installer guard: no installer.conf written"
    assert_no_file "$install_base/.dry-run" "installer guard: no dry-run output written"
    rm -rf "$tmp"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE WG_INSTALL_STORAGE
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
    export WG_INSTALL_STORAGE=file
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
    unset WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE WG_INSTALL_STORAGE
    export PATH="$ORIGINAL_PATH"
}

# test_installer_remote_bootstrap_guard: install.sh without a repo
# next to it (the piped one-liner case) downloads the repo tarball
# and runs the real installer from it — and the existing-config
# guard still fires before anything is written. The download uses
# a local file:// tarball, no GitHub access in tests.
test_installer_remote_bootstrap_guard() {
    local tmp install_base out rc before after tarball lone
    tmp="$(mktemp -d)"
    install_base="$tmp/install"
    mkdir -p "$install_base"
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
    export WG_INSTALL_STORAGE=file
    export WG_INSTALL_ARCHIVE_URL="file://$tarball"
    export PATH="$tmp/bin:$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(bash "$lone/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 1 "installer remote: guard aborts after tarball download (exit 1)"
    assert_contains "$out" "Downloading wireguard-installer from GitHub" "installer remote: bootstrap downloads the tarball"
    assert_contains "$out" "Existing WireGuard configuration with peers detected" "installer remote: guard fires in remote mode"
    # Non-TTY: no interactive question, abort with the kept path —
    # and the downloaded tree must actually still be there, with a
    # migrate.sh the user can run from it.
    assert_contains "$out" "The downloaded repository is kept at:" "installer remote: abort prints the kept repo path"
    kept="$(printf '%s' "$out" | tr -d '\r' | sed -n 's/^The downloaded repository is kept at: //p' | head -n 1)"
    assert_file "$kept/scripts/migrate.sh" "installer remote: kept tree has migrate.sh"
    export PATH="$ROOT/tests/mocks:$ORIGINAL_PATH"
    if WG_SKIP_ROOT_CHECK=1 bash "$kept/scripts/migrate.sh" --base "$install_base" --dry-run >/dev/null 2>&1; then
        pass "installer remote: migrate.sh --dry-run runs from the kept tree"
    else
        fail "installer remote: migrate.sh --dry-run runs from the kept tree"
    fi
    [[ -n "$kept" ]] && rm -rf "$(dirname "$kept")"
    after="$(sha256sum "$install_base/wg0.conf" | cut -d' ' -f1)"
    [[ "$before" == "$after" ]] && pass "installer remote: wg0.conf byte-identical after abort" || fail "installer remote: wg0.conf changed after abort"
    assert_no_file "$install_base/installer.conf" "installer remote: no installer.conf written"
    rm -rf "$tmp"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE WG_INSTALL_STORAGE WG_INSTALL_ARCHIVE_URL
    export PATH="$ORIGINAL_PATH"
}

# test_installer_remote_migrate_path_a: remote bootstrap + existing
# peers + terminal (pty via `script`): choosing A runs migrate.sh
# --dry-run, then the real migrate, then the rest of the
# installation automatically — no second question, no second
# install.sh run. wg0.conf keeps its peers byte-identical, and the
# downloaded tree is cleaned up after the complete run.
test_installer_remote_migrate_path_a() {
    if ! command -v script >/dev/null 2>&1; then
        printf '[SKIP] `script` not installed (not counted as pass/fail)\n'
        return 0
    fi
    local tmp install_base out rc before after tarball lone
    tmp="$(mktemp -d)"
    install_base="$tmp/install"
    mkdir -p "$install_base" "$tmp/bootstrap-tmp"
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
    tarball="$tmp/repo.tar.gz"
    tar -czf "$tarball" --exclude=.git --exclude=node_modules -C "$ROOT" . \
        || { fail "installer remote A: could not build test tarball"; rm -rf "$tmp"; return 0; }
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
    export WG_INSTALL_STORAGE=file
    export WG_SKIP_ROOT_CHECK=1 # mocked run: migrate.sh also needs the skip
    export WG_INSTALL_ARCHIVE_URL="file://$tarball"
    export TMPDIR="$tmp/bootstrap-tmp"
    export PATH="$tmp/bin:$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(printf 'A\n\n\n\n\n' | timeout 60 script -qec "bash $lone/install.sh" /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 0 "installer remote A: completes after migrate (exit 0)"
    assert_contains "$out" "Dry run OK" "installer remote A: dry run succeeded"
    assert_contains "$out" "Unmanaged peers kept verbatim (2)" "installer remote A: dry run lists the peers"
    assert_contains "$out" "Migration complete" "installer remote A: real migrate ran"
    assert_contains "$out" "Installation complete." "installer remote A: installation continued automatically"
    assert_not_contains "$out" "kept at" "installer remote A: successful run does not keep the tree"
    after="$(sha256sum "$install_base/wg0.conf" | cut -d' ' -f1)"
    [[ "$before" == "$after" ]] && pass "installer remote A: wg0.conf byte-identical after migrate" || fail "installer remote A: wg0.conf changed after migrate"
    assert_file "$install_base/installer.conf" "installer remote A: migrate wrote installer.conf"
    assert_file "$install_base/.dry-run/wg" "installer remote A: CLI installed (dry run)"
    if [[ -z "$(ls -A "$tmp/bootstrap-tmp" 2>/dev/null)" ]]; then
        pass "installer remote A: downloaded tree cleaned up after success"
    else
        fail "installer remote A: downloaded tree cleaned up after success"
    fi
    rm -rf "$tmp"
    unset WG_SKIP_ROOT_CHECK WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE WG_INSTALL_STORAGE WG_INSTALL_ARCHIVE_URL TMPDIR
    export PATH="$ORIGINAL_PATH"
}

# test_installer_remote_migrate_path_a_dry_run_fails: if the dry
# run in path A fails, everything stops — no real migrate, no
# installation steps — and the downloaded tree stays kept with
# its path printed. The tarball carries a stub migrate.sh that
# fails on --dry-run only.
test_installer_remote_migrate_path_a_dry_run_fails() {
    if ! command -v script >/dev/null 2>&1; then
        printf '[SKIP] `script` not installed (not counted as pass/fail)\n'
        return 0
    fi
    local tmp install_base out rc before after tarball lone kept
    tmp="$(mktemp -d)"
    install_base="$tmp/install"
    mkdir -p "$install_base"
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
    mkdir -p "$tmp/tree"
    tar --exclude=.git --exclude=node_modules -cf - -C "$ROOT" . | tar -xf - -C "$tmp/tree" \
        || { fail "installer remote A-fail: could not copy test tree"; rm -rf "$tmp"; return 0; }
    cat > "$tmp/tree/scripts/migrate.sh" <<'EOF'
#!/usr/bin/env bash
if [[ "$*" == *"--dry-run"* ]]; then echo "mock migrate: dry run fails"; exit 1; fi
echo "mock migrate: should not run"; exit 0
EOF
    chmod +x "$tmp/tree/scripts/migrate.sh"
    tarball="$tmp/repo.tar.gz"
    tar -czf "$tarball" -C "$tmp/tree" . \
        || { fail "installer remote A-fail: could not build test tarball"; rm -rf "$tmp"; return 0; }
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
    export WG_INSTALL_STORAGE=file
    export WG_SKIP_ROOT_CHECK=1 # mocked run: migrate.sh also needs the skip
    export WG_INSTALL_ARCHIVE_URL="file://$tarball"
    export PATH="$tmp/bin:$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(printf 'A\n' | timeout 60 script -qec "bash $lone/install.sh" /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 1 "installer remote A-fail: stops when the dry run fails (exit 1)"
    assert_contains "$out" "migrate.sh --dry-run failed" "installer remote A-fail: dry-run failure is shown"
    assert_not_contains "$out" "Installation complete." "installer remote A-fail: no installation after failed dry run"
    assert_contains "$out" "The downloaded repository is kept at:" "installer remote A-fail: kept path is printed"
    kept="$(printf '%s' "$out" | tr -d '\r' | sed -n 's/^The downloaded repository is kept at: //p' | head -n 1)"
    assert_file "$kept/scripts/migrate.sh" "installer remote A-fail: kept tree still exists"
    after="$(sha256sum "$install_base/wg0.conf" | cut -d' ' -f1)"
    [[ "$before" == "$after" ]] && pass "installer remote A-fail: wg0.conf byte-identical" || fail "installer remote A-fail: wg0.conf changed"
    assert_no_file "$install_base/installer.conf" "installer remote A-fail: no installer.conf written"
    [[ -n "$kept" ]] && rm -rf "$(dirname "$kept")"
    rm -rf "$tmp"
    unset WG_SKIP_ROOT_CHECK WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE WG_INSTALL_STORAGE WG_INSTALL_ARCHIVE_URL
    export PATH="$ORIGINAL_PATH"
}

# test_installer_remote_migrate_path_b: remote bootstrap + existing
# peers + terminal: choosing B shows the warning and migrates only
# after a literal YES confirmation, then the installation continues
# automatically. Without YES, nothing migrates and the tree stays kept.
test_installer_remote_migrate_path_b() {
    if ! command -v script >/dev/null 2>&1; then
        printf '[SKIP] `script` not installed (not counted as pass/fail)\n'
        return 0
    fi
    local tmp install_base out rc before after tarball lone kept
    tmp="$(mktemp -d)"
    install_base="$tmp/install"
    mkdir -p "$install_base" "$tmp/bootstrap-tmp"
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
        || { fail "installer remote B: could not build test tarball"; rm -rf "$tmp"; return 0; }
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
    export WG_INSTALL_STORAGE=file
    export WG_SKIP_ROOT_CHECK=1 # mocked run: migrate.sh also needs the skip
    export WG_INSTALL_ARCHIVE_URL="file://$tarball"
    export TMPDIR="$tmp/bootstrap-tmp"
    export PATH="$tmp/bin:$ROOT/tests/mocks:$ORIGINAL_PATH"
    # B without confirmation: nothing migrates, tree stays kept.
    out="$(printf 'B\nfoo\n' | timeout 60 script -qec "bash $lone/install.sh" /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 1 "installer remote B: no confirmation means abort (exit 1)"
    assert_contains "$out" "WARNING: Direct migration" "installer remote B: warning is shown"
    assert_contains "$out" "Aborting (no confirmation given)" "installer remote B: abort without YES"
    assert_not_contains "$out" "Installation complete." "installer remote B: no installation without confirmation"
    assert_contains "$out" "The downloaded repository is kept at:" "installer remote B: kept path is printed"
    kept="$(printf '%s' "$out" | tr -d '\r' | sed -n 's/^The downloaded repository is kept at: //p' | head -n 1)"
    assert_file "$kept/scripts/migrate.sh" "installer remote B: kept tree still exists"
    after="$(sha256sum "$install_base/wg0.conf" | cut -d' ' -f1)"
    [[ "$before" == "$after" ]] && pass "installer remote B: wg0.conf byte-identical without confirmation" || fail "installer remote B: wg0.conf changed without confirmation"
    assert_no_file "$install_base/installer.conf" "installer remote B: no installer.conf without confirmation"
    [[ -n "$kept" ]] && rm -rf "$(dirname "$kept")"
    # B with YES: migrate runs, then the installation continues.
    out="$(printf 'B\nYES\n\n\n' | timeout 60 script -qec "bash $lone/install.sh" /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 0 "installer remote B: YES confirms and completes (exit 0)"
    assert_contains "$out" "Migration complete" "installer remote B: real migrate ran"
    assert_contains "$out" "Installation complete." "installer remote B: installation continued automatically"
    after="$(sha256sum "$install_base/wg0.conf" | cut -d' ' -f1)"
    [[ "$before" == "$after" ]] && pass "installer remote B: wg0.conf byte-identical after migrate" || fail "installer remote B: wg0.conf changed after migrate"
    assert_file "$install_base/installer.conf" "installer remote B: migrate wrote installer.conf"
    assert_file "$install_base/.dry-run/wg" "installer remote B: CLI installed (dry run)"
    if [[ -z "$(ls -A "$tmp/bootstrap-tmp" 2>/dev/null)" ]]; then
        pass "installer remote B: downloaded tree cleaned up after success"
    else
        fail "installer remote B: downloaded tree cleaned up after success"
    fi
    rm -rf "$tmp"
    unset WG_SKIP_ROOT_CHECK WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE WG_INSTALL_STORAGE WG_INSTALL_ARCHIVE_URL TMPDIR
    export PATH="$ORIGINAL_PATH"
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
    export WG_INSTALL_STORAGE=file
    export PATH="$tmp/bin:$ROOT/tests/mocks:$ORIGINAL_PATH"
    out="$(bash "$ROOT/install.sh" < /dev/null 2>&1)"; rc=$?
    assert_exit "$rc" 0 "installer local: completes without download (exit 0)"
    assert_contains "$out" "Installation complete." "installer local: dry run completes"
    assert_no_file "$tmp/curl-called" "installer local: no download attempted"
    rm -rf "$tmp"
    unset WG_INSTALL_DRY_RUN WG_INSTALL_IF WG_INSTALL_CIDR WG_INSTALL_SERVER_IP WG_INSTALL_PORT WG_INSTALL_ENDPOINT WG_INSTALL_DNS WG_INSTALL_FORWARDING WG_INSTALL_BASE WG_INSTALL_STORAGE CURL_MARKER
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
test_i18n() {
    if ! command -v node >/dev/null 2>&1; then fail "i18n: node is not installed"; return 0; fi
    local out
    out="$(node "$ROOT/tests/i18n-check.js" 2>&1)" || { printf '%s\n' "$out"; fail "i18n: parity check failed"; return 0; }
    local count
    count="$(printf '%s' "$out" | grep -c '^\[PASS\]')"
    PASS=$((PASS + count))
    printf '%s\n' "$out" | grep '^\[PASS\]'
}

# test_cli_user_set_role: `wg user set-role` (CLI fallback for the
# GUI role editor), `wg user set-email`, `wg user create-role` and
# the last-superadmin guard on the CLI path.
test_cli_user_set_role() {
    if ! command -v node >/dev/null 2>&1; then fail "cli user set-role: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "cli user set-role: sqlite3 is not installed"; return 0; fi
    setup_env sqlite
    printf 'GUI_ENABLED=yes\n' >> "$BASE/installer.conf"
    local out
    node "$ROOT/agent/user-cli.js" ensure-superadmin >/dev/null 2>&1
    out="$(wg_cli user create alice --role user --password 'AlicePass123' --email 'alice@example.com' 2>&1)"
    assert_contains "$out" "User created: alice" "cli: user create alice"
    out="$(wg_cli user set-role alice --role manager 2>&1)"
    assert_contains "$out" "role: manager" "cli: user set-role alice -> manager"
    out="$(wg_cli user list 2>&1)"
    assert_contains "$out" "LAST LOGIN" "cli: user list shows the last-login column"
    assert_contains "$out" "alice" "cli: user list contains alice"
    out="$(wg_cli user set-role superadmin --role manager 2>&1)"; local rc=$?
    assert_contains "$out" "Cannot demote the last superadmin" "cli: cannot demote the last superadmin"
    [[ "$rc" != "0" ]] && pass "cli: demoting the last superadmin exits non-zero" || fail "cli: demoting the last superadmin exits non-zero"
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

# test_gui_api: start the real agent AND the real Express backend
# (mocked wg/systemctl/journalctl, temp BASE, sqlite mode) and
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
    setup_env sqlite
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
        WG_AGENT_CLI="$ROOT/bin/wg" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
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
    node "$ROOT/agent/user-cli.js" ensure-superadmin >/dev/null 2>&1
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

    # Superadmin with the initial password: gated until it changes.
    out="$(gui POST /api/auth/login '' '{"username":"superadmin","password":"superadmin"}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: login with initial password -> 200"
    assert_contains "$body" "must_change_password\":true" "gui: login reports must_change_password"
    super_cookie="$(gui_cookie "$out")"
    [[ -n "$super_cookie" ]] && pass "gui: login sets a session cookie" || fail "gui: login sets a session cookie"
    out="$(gui GET /api/clients "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 403 "gui: must-change-password gate on clients (403)"
    assert_contains "$body" "password_change_required" "gui: gate reports password_change_required"
    out="$(gui POST /api/auth/change-password "$super_cookie" '{"current_password":"wrong","new_password":"NewSuperPass1"}')"; gui_split "$out"
    assert_exit "$status" 401 "gui: change-password with wrong current password -> 401"
    out="$(gui POST /api/auth/change-password "$super_cookie" '{"current_password":"superadmin","new_password":"NewSuperPass1"}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: change-password -> 200"
    out="$(gui GET /api/auth/me "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 401 "gui: session is cleared after password change (401)"
    gui_login superadmin NewSuperPass1 super_cookie || { stop_all_gui; teardown_env; return 0; }
    # The first-login gate is NOT lifted by the password change
    # alone: the e-mail is still the placeholder superadmin@local.
    out="$(gui GET /api/clients "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 403 "gui: gate still blocks with placeholder e-mail (403)"
    out="$(gui PATCH /api/account/email "$super_cookie" '{"email":"superadmin@example.com"}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: superadmin changes placeholder e-mail (200)"
    # The e-mail change re-issues the session cookie (the old one
    # still carries superadmin@local) — adopt it like a browser.
    super_cookie="$(gui_cookie "$out")"
    [[ -n "$super_cookie" ]] && pass "gui: e-mail change re-issues the session cookie" || fail "gui: e-mail change re-issues the session cookie"
    out="$(gui GET /api/clients "$super_cookie")"; gui_split "$out"
    assert_exit "$status" 200 "gui: gate lifts after password + e-mail change (200)"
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
    out="$(gui PATCH /api/account/email "$usr_cookie" '{"email":"bad"}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: invalid own e-mail rejected (400)"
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
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"STORAGE_MODE":"sqlite"}}')"; gui_split "$out"
    assert_exit "$status" 400 "gui: STORAGE_MODE is not editable (400)"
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
    # IP forwarding: applied live via the sysctl mock + NAT rules
    # in wg0.conf, and the failure path reports instead of lying.
    # (setup_env already writes IP_FORWARDING=yes, so flip it to
    # no first — otherwise the change to yes is a no-op.)
    out="$(gui POST /api/settings "$super_cookie" '{"settings":{"IP_FORWARDING":"no"}}')"; gui_split "$out"
    assert_exit "$status" 200 "gui: IP forwarding off saved (200)"
    assert_contains "$body" "net.ipv4.ip_forward=0" "gui: IP forwarding off applied live"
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

# test_first_login_skip: the confirmed skip of the first-login
# change page (Alex, 2026-12-09). No modal: the forced
# change-password page has a Skip button + confirm dialog; the
# backend part tested here is: skip without identity -> 403,
# skip with identity -> 200 + audit entry, gate lifted, next
# login never shows the prompt again, a second skip -> 400.
# Also: the initial-superadmin log line is written exactly once
# (agent start), never again on restart.
test_first_login_skip() {
    if ! command -v node >/dev/null 2>&1; then fail "first-login skip: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "first-login skip: sqlite3 is not installed"; return 0; fi
    setup_env sqlite
    printf 'GUI_ENABLED=yes\nAGENT_BIND=127.0.0.1\nAGENT_PORT=51899\n' >> "$BASE/installer.conf"
    local port=51899
    local token out status body super_id super_idt
    local agent_pid=""

    api() { node "$ROOT/tests/agent_http.js" "$port" "$1" "$2" "${3:-}" "${4:-}" "${5:-}"; }
    sign() { node "$ROOT/tests/agent_identity.js" "$BASE/agent-identity-secret" "$1" "$2" "$3" "${4:-}"; }
    split() {
        status="$(printf '%s' "$1" | head -n 1)"
        body="$(printf '%s' "$1" | tail -n +2)"
    }
    start_agent() {
        WG_AGENT_CLI="$ROOT/bin/wg" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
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
    out="$(node "$ROOT/agent/user-cli.js" ensure-superadmin 2>&1)"
    assert_contains "$out" "Initial superadmin login: superadmin / superadmin" "skip: ensure-superadmin prints the initial credentials"
    assert_contains "$out" "superadmin@local" "skip: ensure-superadmin prints the placeholder e-mail"
    super_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='superadmin';")"
    super_idt="$(sign "$super_id" superadmin superadmin)"
    if ! start_agent; then fail "skip: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi
    # The one-time log line: present once after the first start.
    assert_contains "$(cat "$TMP/agent.log")" "Initial superadmin login: superadmin / superadmin" "skip: agent log has the initial-credentials line"
    [[ "$(grep -c 'Initial superadmin login' "$TMP/agent.log")" == "1" ]] \
        && pass "skip: log line appears exactly once" \
        || fail "skip: log line appears exactly once"
    # Login works with the example credentials; the gate blocks.
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"superadmin","password":"superadmin"}')"; split "$out"
    assert_exit "$status" 200 "skip: login with superadmin/superadmin works (200)"
    assert_contains "$body" "must_change_password\":true" "skip: login reports must_change_password"
    out="$(api GET /api/v1/clients "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 403 "skip: gate blocks before the skip (403)"
    # Skip without identity: rejected. With identity: allowed.
    out="$(api POST /api/v1/auth/skip-first-login "$token" '' '{}')"; split "$out"
    assert_exit "$status" 403 "skip: skip without identity rejected (403)"
    out="$(api POST /api/v1/auth/skip-first-login "$token" "$super_idt" '{}')"; split "$out"
    assert_exit "$status" 200 "skip: confirmed skip works (200)"
    assert_contains "$body" '"skipped":true' "skip: response confirms the skip"
    assert_contains "$(cat "$TMP/agent.log")" "first-login-skipped" "skip: audit log records the skip"
    # The gate is lifted: same identity, same login, no prompt.
    out="$(api GET /api/v1/clients "$token" "$super_idt")"; split "$out"
    assert_exit "$status" 200 "skip: gate lifts after the skip (200)"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"superadmin","password":"superadmin"}')"; split "$out"
    assert_exit "$status" 200 "skip: login still works after the skip (200)"
    assert_contains "$body" "must_change_password\":false" "skip: next login reports no pending change"
    assert_contains "$body" "first_login_skipped\":true" "skip: next login reports the skip"
    # A second skip is rejected; the old password still works
    # (deliberately kept — Alex's decision).
    out="$(api POST /api/v1/auth/skip-first-login "$token" "$super_idt" '{}')"; split "$out"
    assert_exit "$status" 400 "skip: second skip rejected (400)"
    out="$(api POST /api/v1/auth/login "$token" '' '{"username":"superadmin","password":"superadmin"}')"; split "$out"
    assert_exit "$status" 200 "skip: initial password deliberately still works (200)"
    # Restart: the log line is NOT written again.
    stop_agent
    if ! start_agent; then fail "skip: agent did not restart"; teardown_env; return 0; fi
    [[ "$(grep -c 'Initial superadmin login' "$TMP/agent.log")" == "1" ]] \
        && pass "skip: log line not repeated after restart" \
        || fail "skip: log line not repeated after restart"
    stop_agent
    teardown_env
}

# test_email_required: e-mail is REQUIRED for every user (Alex,
# 2026-12-09) — otherwise forgot-password is pointless. The
# initial superadmin is the ONE documented exception with the
# placeholder superadmin@local; `wg user create` and the API
# require a real, valid, unique address. The initial credentials
# are documented in README.md, docs/GUI.md and docs/SECURITY.md.
test_email_required() {
    if ! command -v node >/dev/null 2>&1; then fail "email required: node is not installed"; return 0; fi
    if ! command -v sqlite3 >/dev/null 2>&1; then fail "email required: sqlite3 is not installed"; return 0; fi
    setup_env sqlite
    printf 'GUI_ENABLED=yes\n' >> "$BASE/installer.conf"
    local out rc
    node "$ROOT/agent/user-cli.js" ensure-superadmin >/dev/null 2>&1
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
    # The initial credentials are documented where Alex asked.
    for f in "$ROOT/README.md" "$ROOT/docs/GUI.md" "$ROOT/docs/SECURITY.md"; do
        grep -q 'superadmin / superadmin' "$f" \
            && pass "email: $(basename "$f") documents the initial login" \
            || fail "email: $(basename "$f") documents the initial login"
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
    setup_env sqlite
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
        WG_AGENT_CLI="$ROOT/bin/wg" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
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
    node "$ROOT/agent/user-cli.js" ensure-superadmin >/dev/null 2>&1
    wg_cli user create usr --role user --password 'UsrPass123' --email 'usr@example.com' >/dev/null 2>&1
    super_id="$(sqlite3 "$BASE/users.db" "SELECT id FROM users WHERE username='superadmin';")"
    super_idt="$(sign "$super_id" superadmin superadmin)"
    if ! start_agent; then fail "smtp: agent did not start (see $TMP/agent.log)"; teardown_env; return 0; fi
    # First-login gate: password + placeholder e-mail change.
    out="$(api POST /api/v1/auth/change-password "$token" "$super_idt" '{"current_password":"superadmin","new_password":"NewSuperPass1"}')"; split "$out"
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

main() {
    chmod +x "$ROOT/tests/mocks/"* 2>/dev/null || true
    test_syntax
    test_shellcheck
    test_node_check
    test_file_add_list
    test_file_auto_name_and_ip
    test_file_duplicate_and_invalid
    test_file_revoke
    test_file_sync_and_doctor
    test_file_backup
    test_sqlite_add_list_revoke
    test_sqlite_migration
    test_installer_dry_run_file
    test_installer_nonroot_skip
    test_installer_sqlite_fallback_missing_binary
    test_installer_dry_run_gui
    test_installer_existing_peers_abort
    test_installer_empty_and_interface_only_proceed
    test_installer_remote_bootstrap_guard
    test_installer_remote_migrate_path_a
    test_installer_remote_migrate_path_a_dry_run_fails
    test_installer_remote_migrate_path_b
    test_installer_local_no_download
    test_gui_toggle
    test_agent_api
    test_permissions_model
    test_first_login_skip
    test_email_required
    test_smtp
    test_frontend_build
    test_i18n
    test_gui_api
    test_cli_user_set_role
    test_migrate_dry_run
    test_migrate_file
    test_migrate_other_extra_ip_preserved
    test_migrate_sqlite
    test_migrate_sqlite_fallback
    test_migrate_mismatch
    test_migrate_broken_config
    test_migrate_adopt
    test_sqlite_old_schema_nullable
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
