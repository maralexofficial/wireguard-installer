#!/usr/bin/env bash
# tests/phone-check/run-phone-check.sh - manual phone-width check
# for the GUI (NOT part of tests/run.sh): starts the real agent +
# real Express backend against the test mocks, logs in as a
# superadmin in a real browser at 390px, screenshots
# dashboard/clients/server/users/settings and reports page
# scrollWidth (must be <= 390: the page itself never scrolls
# sideways; tables scroll inside their container).
# Needs: node, playwright-core + a Playwright Chromium download
# (npx playwright install chromium) in /tmp/pwtest.
# Usage: bash tests/phone-check/run-phone-check.sh
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export PATH="$ROOT/tests/mocks:$PATH"
TMP="$(mktemp -d)"
BASE="$TMP/wg"; mkdir -p "$BASE" "$TMP/mock-state"
export WG_BASE="$BASE" WG_INSTALLER_CONF="$BASE/installer.conf" WG_SKIP_ROOT_CHECK=1 WG_LOCK_FILE="$TMP/wg.lock" WG_MOCK_STATE="$TMP/mock-state"
export WG_AGENT_PORT=51899 WG_GUI_PORT=51898 WG_GUI_BIND=127.0.0.1
cat > "$BASE/installer.conf" <<EOC
WG_IF=wg0
BASE=$BASE
NETWORK_CIDR=10.66.66.0/24
SERVER_IP=10.66.66.1
LISTEN_PORT=51820
ENDPOINT=203.0.113.10:51820
CLIENT_DNS=1.1.1.1
IP_FORWARDING=yes
GUI_ENABLED=yes
AGENT_BIND=127.0.0.1
AGENT_PORT=51899
GUI_BIND=127.0.0.1
GUI_PORT=51898
EOC
chmod 600 "$BASE/installer.conf"
server_private="$(wg genkey)"
printf '[Interface]\nPrivateKey = %s\nAddress = 10.66.66.1/32\nListenPort = 51820\n' "$server_private" > "$BASE/wg0.conf"
chmod 600 "$BASE/wg0.conf"
mkdir -p "$BASE/clients" "$BASE/exports" "$BASE/backups"
"$ROOT/bin/wireguard" agent token-create >/dev/null 2>&1
node "$ROOT/agent/user-cli.js" ensure-superadmin >/dev/null 2>&1
"$ROOT/bin/wireguard" user create dev --role developer --password 'DevPass123' --email dev@example.com >/dev/null 2>&1
# A second superadmin for the browser login: /users is
# superadmin-only, and the initial superadmin still has
# must_change_password=1 (it cannot open any page yet).
"$ROOT/bin/wireguard" user create boss --role superadmin --password 'BossPass123' --email boss@example.com >/dev/null 2>&1
"$ROOT/bin/wireguard" add laptop >/dev/null 2>&1
"$ROOT/bin/wireguard" add phone-with-a-long-name >/dev/null 2>&1
WG_AGENT_CLI="$ROOT/bin/wireguard" node "$ROOT/agent/server.js" >>"$TMP/agent.log" 2>&1 &
AGENT_PID=$!
node "$ROOT/web/server/server.js" >>"$TMP/gui.log" 2>&1 &
GUI_PID=$!
sleep 1
curl -s http://127.0.0.1:51898/api/health; echo
# The browser script lives in the repo; /tmp/pwtest only holds the
# Playwright install + screenshots, so copy the current version
# over the Phase 3 copy before running it.
cp "$ROOT/tests/phone-check/shot.js" /tmp/pwtest/shot.js
node /tmp/pwtest/shot.js http://127.0.0.1:51898 boss BossPass123
RC=$?
kill $GUI_PID $AGENT_PID 2>/dev/null
echo "logs: $TMP/agent.log $TMP/gui.log"
echo "screenshots: /tmp/pwtest/dashboard-390.png /tmp/pwtest/clients-390.png /tmp/pwtest/server-390.png /tmp/pwtest/users-390.png /tmp/pwtest/settings-390.png /tmp/pwtest/account-390.png /tmp/pwtest/forgot-password-390.png /tmp/pwtest/forgot-password-prefill-390.png"
exit $RC
