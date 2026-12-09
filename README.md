# wireguard-installer

Interactive WireGuard installer and client manager for Linux servers.
Installs WireGuard, generates the server configuration, and manages
clients from a small Bash CLI — with file storage by default and
optional SQLite storage as the basis for a future web interface.

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Installation](#installation)
- [The privileged agent and the web GUI](#the-privileged-agent-and-the-web-gui)
- [Migration from a v1 installation](#migration-from-a-v1-installation)
- [Canonical paths](#canonical-paths)
- [Configuration](#configuration)
- [Integrations](#integrations)
- [CLI reference](#cli-reference)
- [Uninstallation](#uninstallation)
- [Development and releases](#development-and-releases)
- [Documentation](#documentation)
- [License](#license)

## Features

- Interactive `install.sh`: interface name, private network CIDR, server
  IP, listen port, public endpoint, client DNS, IP forwarding, base
  install path and storage mode — Enter accepts the default.
- Client management: add (automatic name and free IP), list, revoke
  (with `YES` confirmation), export profiles.
- Server management: start, stop, restart, status and details.
- Backup of `wg0.conf` before every change, file locking, and config
  validation with `wg-quick strip` before anything is applied.
- Two storage backends: files (default) and SQLite (opt-in). In SQLite
  mode the database is the source of truth and `wg0.conf` is generated
  from it; `wg doctor` / `wg sync` regenerate it. Migration helpers
  move clients between backends with a backup taken first.
- Privileged agent (Phase 2): a small Node.js service (stdlib only)
  that is the only component performing privileged WireGuard
  operations for the web GUI. Token + signed-identity
  authentication, role/permission checks (Dual-Check), audit log.
  See [The privileged agent](#the-privileged-agent) below.
- Web GUI (Phase 3): Express backend (unprivileged, talks to the
  agent only) + React 19 app on a trimmed TailAdmin React
  template. Login, dashboard, clients (add/revoke/export, QR
  code), server control, logs, settings and user management.
  Mobile-first: tables stay tables on phones. See
  [docs/GUI.md](docs/GUI.md).
- GUI user management (`/users`, superadmin): list, create,
  change role, delete and reset-password tokens — the GUI
  alternative to `wg user ...`, same `users.db`. Last login is
  shown per user.
- GUI settings (`/settings`, superadmin): App title/URL, reverse
  proxy (trust proxy), IP forwarding, endpoint, client DNS,
  GUI/agent bind and ports — validated and saved by the agent
  (atomic write, backup, audit log), with a restart report and a
  confirmed "Apply restart" action. Plus SMTP settings for
  password-reset e-mails (host, port, user, from, TLS mode;
  the password lives in a separate mode-600 file, never in
  `installer.conf`) and a "Send test e-mail" action.
  See [docs/GUI.md](docs/GUI.md).
- GUI languages: German (default), English (fallback) and
  Russian, switchable in the header, persisted in the browser.
  See [docs/GUI.md](docs/GUI.md).
- Generic and reusable: no hardcoded host, IP or endpoint. All settings
  live as data in `installer.conf`.

## Requirements

- Linux with Bash 4+, `wireguard` and `wireguard-tools`
  (installed by `install.sh` when `apt-get` is available).
- Root access.
- `sqlite3` only when SQLite storage is chosen; the installer checks
  it first and falls back to file storage with a clear message if the
  check fails.
- `node` (Node.js) is required for the privileged agent and for GUI
  user management. The agent runs only when the GUI is enabled, but
  its files are always installed. Without Node.js the installer
  forces the GUI off with a warning — the CLI still works.
- Optional for development: `shellcheck`.

## The privileged agent and the web GUI

**The agent is ALWAYS installed** — even when the web GUI is off.
`install.sh` installs the agent files (Node.js code, systemd unit,
token tooling) in every case, and asks interactively:

```text
Use the web GUI (the privileged agent will run)? [y/N]
```

- **GUI on:** the agent service is enabled and started
  (`127.0.0.1:51822`), and the web GUI backend is enabled and
  started too (`127.0.0.1:51823` by default — open it in a
  browser and log in with the initial superadmin account below).
  The installer creates the agent token (shown once) and the
  initial superadmin account.
- **GUI off (default):** the agent service is installed but
  **disabled and stopped** — it does not run and listens on no
  port. The GUI backend is installed too, but also disabled and
  stopped. Enable both later with `sudo wg gui on`; disable them
  with `sudo wg gui off`.

The agent is a small Node.js service (stdlib only, zero
dependencies) and the **only** component that performs privileged
WireGuard operations for the GUI backend. It calls the existing
`wg` CLI — it does not re-implement client management. The CLI
itself works without the agent and without a GUI.

Security, in short (full reference: [docs/AGENT.md](docs/AGENT.md)):

- Every API call needs an agent token (Bearer, stored only as a
  SHA-256 hash) **and** a signed user identity (HMAC, 15 min).
- **Dual-Check:** Express checks permissions first (UX, early
  403); the agent re-checks authoritatively against `users.db`.
  The agent never trusts a boolean flag from Express.
- The agent checks **permissions, never roles**: roles are only
  bundles of permissions stored in `users.db` (`roles` +
  `role_permissions`), resolved fresh on every request. Standard
  roles: `user` (dashboard + own account), `manager` (users +
  clients), `developer` (server only), `superadmin` (`*`,
  everything). A WireGuard peer is NOT a user; new users only
  via `wg user create` (root, GUI on) — no self-registration.
  Full model: [docs/SECURITY.md](docs/SECURITY.md).
- Initial superadmin: username `superadmin`, password `superadmin`,
  e-mail `superadmin@local`. These are **example data, not real
  credentials** — they MUST be changed on first login: after
  the first login the GUI shows a change page (new password +
  a real e-mail, since `superadmin@local` is only a placeholder)
  and blocks everything else until the change is done. The
  page can be skipped, but only with an explicit confirmation
  (the skip is audit-logged); after a confirmed skip the page
  never comes back. The credentials are also printed once in
  the agent/GUI log at the first GUI start ("Initial superadmin
  login: superadmin / superadmin — change on first login"), and
  never again. Every other user needs a real, valid, unique e-mail
  (`wg user create` and `/users` both require one).

## Installation

Quick install (remote one-liner — downloads the repo tarball from
GitHub and runs the installer from it):

```bash
curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/install.sh | sudo bash
```

> The one-liner only works once this repo has been pushed to GitHub
> (`main` branch). Until then, use the clone below — the repository
> is still empty on GitHub.
>
> Already running WireGuard? `install.sh` never overwrites a config
> with peers: with a terminal it asks how to proceed — **A)** dry
> run first (recommended), then automatic migrate + continue the
> installation; **B)** migrate directly after a warning and a
> literal `YES`, then continue automatically; **N)** abort. Without
> a terminal it aborts and prints the path of the downloaded repo,
> so `migrate.sh` can be run from there by hand. See
> [Migration](#migration-from-a-v1-installation) and
> [docs/LIVE-TEST.md](docs/LIVE-TEST.md).

Or clone and install locally:

```bash
git clone https://github.com/maralexofficial/wireguard-installer.git
cd wireguard-installer
sudo ./install.sh
```

`install.sh` asks for every setting. Example values:

| Setting | Default |
|---|---|
| Interface name | `wg0` |
| Private network (CIDR) | `10.66.66.0/24` |
| Server IP | `10.66.66.1` |
| Listen port | `51820` |
| Endpoint | auto-detected public IP, e.g. `203.0.113.10:51820` |
| DNS for clients | `1.1.1.1` |
| IP forwarding | `yes` |
| Base install path | `/etc/wireguard` |
| Storage mode | `file` |

Then manage clients with:

```bash
sudo wg clients   # interactive menu
sudo wg add alice
sudo wg list
sudo wg export alice
sudo wg revoke alice
```

## Canonical paths

Only the base path is configurable; everything else is derived from it.
Default base: `/etc/wireguard`.

| Path | Purpose |
|---|---|
| `<base>/installer.conf` | Settings as `key=value` data (600) |
| `<base>/wg0.conf` | Server configuration (600) |
| `<base>/clients/<name>/` | Per-client keys and profile |
| `<base>/exports/<name>.conf` | Client profiles to hand out |
| `<base>/backups/` | Timestamped `wg0.conf` backups |
| `<base>/clients.db` | SQLite database, only in SQLite mode (600) |
| `<base>/users.db` | GUI users, roles and permissions (600) |
| `<base>/agent-token.hash` | SHA-256 hash of the agent token (600) |
| `<base>/agent-token` | Plain agent token for the Express backend (600) |
| `<base>/agent-identity-secret` | Shared HMAC secret for user identity tokens (600) |
| `<base>/express-session-secret` | HMAC secret for GUI login sessions (600) |
| `<base>/express-session-revocations.json` | Revoked GUI sessions (600) |
| `/usr/local/bin/wg` | The CLI |
| `/usr/local/lib/wireguard-installer/lib/` | CLI library modules |
| `/usr/local/lib/wireguard-installer/agent/` | Privileged agent (Node.js, always installed) |
| `/usr/local/lib/wireguard-installer/web/` | Web GUI: Express backend + React build (always installed) |
| `/etc/systemd/system/wireguard-agent.service` | Agent systemd unit (runs only when the GUI is on) |
| `/etc/systemd/system/wireguard-gui.service` | GUI backend systemd unit (runs only when the GUI is on) |

## Configuration

Settings live in `<base>/installer.conf` as plain `key=value` data.
The file is parsed, never sourced or executed. See
[docs/CONFIGURATION.md](docs/CONFIGURATION.md) for every key.

## Integrations

- `wg-quick@<interface>` via systemd for start/stop/restart.
- `wg syncconf` applies generated configuration without tearing the
  tunnel down; `wg set` is the fallback.
- The privileged agent (Phase 2, `127.0.0.1:51822`) is the bridge
  for the web GUI (Phase 3): Express.js backend + React app.
  It exposes the API in [docs/AGENT.md](docs/AGENT.md) and calls
  the `wg` CLI; the GUI backend runs unprivileged and talks to the
  agent only over localhost with the agent token. The GUI itself
  is documented in [docs/GUI.md](docs/GUI.md).

## CLI reference

See [docs/CLI.md](docs/CLI.md). The short version:

```text
wg clients | list | add [name] | revoke <name> | export <name> | status
wg server start|stop|restart|status|show
wg doctor | wg sync
wg migrate-to-sqlite | wg migrate-to-file
wg gui on|off|status
wg agent status|start|stop|restart|token-create|token-rotate|identity-secret-rotate
wg web status|start|stop|restart
wg user create <name> --role <role> | list | reset-password <name> | delete <name>
wg --help | wg --version
```

## Migration from a v1 installation

**`install.sh` never overwrites a WireGuard config that already has
peers.** If `<base>/wg0.conf` exists and contains a `[Peer]` section,
the installer stops before any prompt, package install or write.
With a terminal it asks how to proceed: **A)** dry run first
(recommended) — if it succeeds, migration runs for real and the
installation (agent + GUI) continues automatically, no second
question; **B)** migrate directly, after a warning and one literal
`YES` confirmation, then continue automatically; **N)** abort
(default). Without a terminal it aborts with exit 1 and prints the
path of the downloaded repo (remote one-liner), so `migrate.sh`
can be run from there by hand. If the dry run in path A fails,
everything stops and nothing is changed. See
[docs/LIVE-TEST.md](docs/LIVE-TEST.md) for the live-test procedure
on a running host. A missing, empty or interface-only `wg0.conf`
is fine — an interface-only config keeps its `PrivateKey`.

If WireGuard is already running with the original monolithic script
(a `wg0.conf` with hand-made peers, client directories under
`<base>/clients/`, no `installer.conf`), migrate it instead of
reinstalling:

```bash
sudo ./scripts/migrate.sh --dry-run   # print what would change, write nothing
sudo ./scripts/migrate.sh --yes       # migrate (file storage, the default)
sudo ./scripts/migrate.sh --yes --storage sqlite
```

`migrate.sh` runs as root, takes a full backup of the base directory
first (`<base>/backups/migration-<timestamp>/`), preserves the server
private key, detects server IP / network / port from the existing
`wg0.conf`, creates `installer.conf` and per-client `tunnel-ip`
files, and generates missing export profiles. It does not rewrite
`wg0.conf` and does not restart WireGuard by default. Hand-made
peers (plain `# Name` comments, no `# Client:` marker) are migrated
under their client-directory name when the directory's `public.key`
matches; a peer with no matching directory stays unmanaged unless
adopted with `--adopt <ip>=<name>`. Migration preserves
everything verbatim — including the extra `10.255.250.1/32` in the
Samsung S22 client profile; nothing is ever removed or dropped.
Alex deletes that dead entry (no route on node1) himself as a
separate manual step, on the server-side copy and by re-importing
the profile on the S22. See
[docs/STORAGE.md](docs/STORAGE.md) for the full migration flow,
including what is preserved and how to roll back from the backup.

## Uninstallation

```bash
sudo ./uninstall.sh [/etc/wireguard] [wg0]
```

This stops the service and removes the CLI. The base directory with
keys and clients is only deleted after typing `YES`.

## Development and releases

```bash
tests/run.sh   # syntax, shellcheck (when installed), mocked behaviour tests
```

Releases are tag-driven: the version in `VERSION` and `CHANGELOG.md`
must match. Never publish from a workstation with a long-lived token,
never move a tag. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — architecture, decisions, roadmap
- [docs/AGENT.md](docs/AGENT.md) — privileged agent: Dual-Check auth, API reference, curl examples
- [docs/GUI.md](docs/GUI.md) — web GUI: Express backend, React app, auth flow, routes, mobile rule
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) — all settings
- [docs/SECURITY.md](docs/SECURITY.md) — security model
- [docs/CLI.md](docs/CLI.md) — CLI reference
- [docs/STORAGE.md](docs/STORAGE.md) — file vs SQLite, sync flow, web UI docking
- [docs/LIVE-TEST.md](docs/LIVE-TEST.md) — live-test procedure on a running host (install.sh guard, migration)

## License

MIT — see [LICENSE](LICENSE).
