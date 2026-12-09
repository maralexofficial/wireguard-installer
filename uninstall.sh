#!/usr/bin/env bash
# uninstall.sh - remove wireguard-installer.
# Stops the interface, removes the CLI, and - only with explicit
# confirmation - deletes the base directory with all keys and clients.
# Without confirmation, keys and configuration are left untouched.
set -Eeuo pipefail

[[ $EUID -eq 0 ]] || { echo "ERROR: Run as root."; exit 1; }

BASE="${1:-/etc/wireguard}"
WG_IF="${2:-wg0}"

echo "This stops wg-quick@$WG_IF and removes /usr/local/bin/wireguard (and the legacy /usr/local/bin/wg if present)."
if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
    systemctl disable --now "wg-quick@$WG_IF" 2>/dev/null || true
    systemctl disable --now wireguard-agent 2>/dev/null || true
    systemctl disable --now wireguard-gui 2>/dev/null || true
else
    wg-quick down "$WG_IF" 2>/dev/null || true
fi
rm -rf /usr/local/lib/wireguard-installer
rm -f /usr/local/bin/wireguard /usr/local/bin/wg
rm -f /etc/systemd/system/wireguard-agent.service
rm -f /etc/systemd/system/wireguard-gui.service
if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
    systemctl daemon-reload 2>/dev/null || true
fi

read -r -p "Type YES to also delete $BASE (all keys, clients and backups): " confirm
if [[ "$confirm" == "YES" ]]; then
    rm -rf "$BASE"
    echo "Deleted $BASE."
else
    echo "Kept $BASE. Uninstallation complete (CLI removed)."
fi
