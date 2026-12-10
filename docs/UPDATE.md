# Updating an installed host

`update.sh` is the only way to move an installed host to a new
version. Re-running `install.sh` on an existing installation is
refused — an installer cannot tell a fresh install from an update:
it would re-ask every question and leave the running agent/GUI on
the old code (`systemctl enable --now` does not restart a service
that is already active).

## One-liner

```bash
curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/update.sh | sudo bash
```

Or from a local clone: `sudo ./update.sh`. The script needs root
(`WG_SKIP_ROOT_CHECK=1` skips the check, tests only). Like
`install.sh`, the one-liner downloads the repo tarball and runs
from the extracted tree; the ref defaults to `main` and can be
overridden with `WG_UPDATE_REF` (or `--ref`, see below).

## What happens, in order

1. **Refusal when there is nothing to update.** The update needs
   `<base>/installer.conf` AND `/usr/local/bin/wireguard`. A
   legacy 0.2.0 install with the CLI at `/usr/local/bin/wg`
   counts as installed and is migrated (the new binary is
   installed and the legacy one deleted, no shim). When either is
   missing it refuses and points at the `install.sh` one-liner
   instead — that is a first install, not an update.
2. **Version check.** The installed version
   (`/usr/local/lib/wireguard-installer/VERSION`) is compared with
   the new version from the update source (`sort -V`). Equal means
   "already up to date": exit 0, nothing changed, no backup is
   created. Newer than installed is a downgrade and is refused
   unless `--allow-downgrade` is given.
3. **Plan + one confirmation.** The plan is shown first: old →
   new version, what is replaced, what is preserved, which
   services restart. Then ONE question asks whether to proceed
   (Enter = proceed). `--yes` skips the question. Without a
   terminal and without `--yes` the update aborts.
4. **Backup first.** A timestamped backup is created under
   `<base>/backups/update-<timestamp>/` before anything is
   replaced. It contains `installer.conf`, `wg0.conf`,
   `clients/` and the previous installed tree (`previous-tree/`).
   A backup failure aborts before any replacement.
5. **Only code is replaced:** `/usr/local/bin/wireguard`, `lib/`,
   `agent/`, `web/` (backend + frontend dist), `VERSION`,
   `update.sh` itself, and the systemd units when they changed.
   Executable bits are re-applied (a snapshot push writes every
   file as 0644). The frontend dist is rebuilt from the new
   sources when the source ships none and `npm` is available;
   otherwise the installed dist is kept, with a warning. The
   backend dependencies are re-installed with
   `npm ci --omit=dev` in the installed web server directory
   right after the code is replaced (a failure only warns; the
   kept `node_modules` may still work). The installed web and
   agent trees are set to deterministic modes afterwards
   (`chmod -R a+rX`: dirs 755, files 644) because the backend
   runs as the unprivileged `wireguard-gui` user and must read
   its own code and `agent/lib/*`. The session-revocations file
   `<base>/express-session-revocations.json` is created when
   missing (owned by the backend user, mode 600) — without it,
   password change and logout answer 500 on a 710 BASE (live
   0.2.4 bug, fixed by the 0.2.5 update itself).
6. **Services restart only when they run.** `wireguard-agent` and
   `wireguard-gui` restart ONLY if they are enabled/running (GUI
   on). With the GUI off they stay stopped/disabled.
   `wg-quick@<interface>` and the WireGuard interface are NEVER
   restarted or touched — tunnels stay up through an update.
7. **Verification with a real check — with retries.** `wireguard status`
   must succeed; when the GUI is on, the agent health endpoint
   (`localhost:51822/health`, port from `AGENT_PORT`) must answer
   ok. Both checks retry once per second for up to 30 seconds
   (override with `WG_UPDATE_VERIFY_RETRIES`): a service that was
   just restarted is not ready instantly, and a single check right
   after the restart would report a good update as failed (live
   0.2.2 race, 2026-12-10). If verification still fails after the
   retries, the failure and the backup path are reported clearly.

## Flags

| Flag / variable | Meaning |
|---|---|
| `--ref <ref>` | Git ref to update from (default `main`, or `WG_UPDATE_REF`) |
| `--allow-downgrade` | Allow updating to an older version than the installed one |
| `--yes` | Skip the one confirmation prompt |
| `--help` | Show usage |
| `WG_UPDATE_REF` | Ref override (default `main`) |
| `WG_UPDATE_BASE` / `WG_UPDATE_PREFIX` | Base path / install prefix (defaults `/etc/wireguard` / `/usr/local`) |

## What is preserved

Never overwritten or deleted by an update:

- `installer.conf`
- `users.db` (GUI users, roles, permissions)
- `agent-token` + `agent-token.hash`
- `agent-identity-secret`
- `express-session-secret`
- `smtp-password`
- All client data: `clients/`, `exports/`, `wg0.conf`

## Rollback (manual — no automatic rollback)

If verification fails, the update is NOT rolled back
automatically — the user decides. The failure message prints the
backup path (`<base>/backups/update-<timestamp>/`). To roll back
by hand:

```bash
BACKUP=/etc/wireguard/backups/update-<timestamp>   # the path from the failure message
sudo cp -a "$BACKUP/installer.conf" /etc/wireguard/installer.conf
sudo cp -a "$BACKUP/wg0.conf" /etc/wireguard/wg0.conf
sudo rm -rf /etc/wireguard/clients
sudo cp -a "$BACKUP/clients" /etc/wireguard/clients
sudo cp -a "$BACKUP/previous-tree/." /usr/local/lib/wireguard-installer/
sudo systemctl restart wireguard-agent wireguard-gui   # only if the GUI is on
sudo wireguard status                                          # verify
```

Restoring `wg0.conf` from the backup does not touch the running
interface by itself — run `wireguard sync` if the live config must be
re-applied from the restored files. The backup's
`previous-tree/` is the complete installed tree as it was before
the update (CLI, `lib/`, `agent/`, `web/`, `VERSION`,
`update.sh`).

## When not to use update.sh

- **No installation yet:** use the `install.sh` one-liner (first
  install). `update.sh` refuses and tells you so.
- **Host already runs WireGuard with peers but was never
  installed with this project:** install first — `install.sh`
  adopts the existing config instead of overwriting it — then
  adopt the peers with `wireguard migrate`. See the
  [Migration section](../README.md#migration-from-a-v1-installation)
  in the README and [docs/LIVE-TEST.md](LIVE-TEST.md).
