# wireguard-installer

Interactive WireGuard installer and client manager for Linux servers.
Installs WireGuard, generates the server configuration, and manages
clients from a small Bash CLI — with file storage. The web GUI docks
on the privileged agent and works with file storage.

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Installation](#installation)
- [Updating](#updating)
- [Reverse proxy](#reverse-proxy)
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
  IP, listen port, public endpoint, client DNS, IP forwarding and base
  install path — Enter accepts the default.
- Client management: add (automatic name and free IP), list, revoke
  (with `YES` confirmation), export profiles.
- Server management: start, stop, restart, status and details.
- Backup of `wg0.conf` before every change, file locking, and config
  validation with `wg-quick strip` before anything is applied.
- File storage: `wg0.conf` plus one directory per client under
  `<base>/clients/` are the source of truth. `wireguard doctor` / `wireguard sync`
  regenerate `wg0.conf` from the client directories. SQLite is used
  only where the GUI needs it: GUI logins/roles/permissions in
  `users.db` and the audit log in `audit.db` (both mode 600, via the
  `sqlite3` CLI) — never for WireGuard clients.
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
  alternative to `wireguard user ...`, same `users.db`. Last login is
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
- GUI languages: English (default), German and
  Russian, switchable in the header, persisted in the browser.
  See [docs/GUI.md](docs/GUI.md).
- Generic and reusable: no hardcoded host, IP or endpoint. All settings
  live as data in `installer.conf`.

## Requirements

- Linux with Bash 4+, `wireguard` and `wireguard-tools`
  (installed by `install.sh` when `apt-get` is available).
- Root access.
- `sqlite3` only when the GUI is used: GUI logins/roles/permissions
  live in `users.db` and the audit log in `audit.db`, both via the
  `sqlite3` CLI. The installer installs `sqlite3` together with the
  GUI; WireGuard clients never need it.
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
  stopped. Enable both later with `sudo wireguard gui on`; disable them
  with `sudo wireguard gui off`.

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
  via `wireguard user create` (root, GUI on) — no self-registration.
  Full model: [docs/SECURITY.md](docs/SECURITY.md).
- Initial superadmin: username `superadmin`, e-mail
  `superadmin@local`, and a **random initial password** generated
  on first GUI activation (CSPRNG, 16 chars — see
  [docs/SECURITY.md](docs/SECURITY.md)). There is NO documented
  default password. The installer shows the credentials **once**,
  at the end of the install (final summary; if the install aborts
  after the account was created, the exit handler prints them
  instead) — save them then, they cannot be shown again. Only
  when NO users exist yet; an existing superadmin is never
  regenerated. After login the dashboard warns while the initial
  password and/or the placeholder e-mail are still active
  (`superadmin@local` is only a placeholder, not a real address)
  — change both promptly. The initial superadmin is also the **master user**:
  exactly one superadmin exists (marked by the `is_master` flag,
  not by id or username — see [docs/SECURITY.md](docs/SECURITY.md)),
  and the master cannot be deleted, cannot have his role changed,
  and cannot be edited by other admins; no second superadmin can
  be created. Every other user needs a real, valid, unique e-mail
  (`wireguard user create` and `/users` both require one).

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
> The one-liner downloads the repo tarball and extracts it to
> `./wireguard-installer` in the directory where you run it (never
> under `/tmp`), and the extracted tree stays there — on success
> and on abort — so you always have a copy of the repo. Re-running
> the one-liner replaces a previous download; a directory of that
> name that is not from a previous download is never touched.
>
> Already running WireGuard? `install.sh` is a first-time installer
> only: it never overwrites a config with peers. If
> `<base>/wg0.conf` already contains a `[Peer]` section, the
> installer ADOPTS the existing config instead of aborting — it
> installs the CLI/agent/GUI on top of it (never touches
> `wg0.conf`, never restarts WireGuard) and prints
> `wireguard migrate` as the next step. See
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

Then manage clients with:

```bash
sudo wireguard clients   # interactive menu
sudo wireguard add alice
sudo wireguard list
sudo wireguard export alice
sudo wireguard revoke alice
```

## Updating

`update.sh` is the only way to move an installed host to a new
version — re-running `install.sh` on an existing installation is
refused. One-liner:

```bash
curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/update.sh | sudo bash
```

It refuses when no installation exists (it needs
`<base>/installer.conf` and `/usr/local/bin/wireguard`) and points at
`install.sh` instead. It shows the installed version → the new
version first: already up to date exits 0 and changes nothing (no
backup); a downgrade is refused unless `--allow-downgrade` is
given. Then it shows the plan (old → new version, what is
replaced, what is preserved, which services restart) and asks
once — Enter proceeds, `--yes` skips the question.

What is replaced is only code: `/usr/local/bin/wireguard`, `lib/`,
`agent/`, `web/` (backend + frontend dist), `VERSION`,
`update.sh` itself and the systemd units when they changed.
The backend's npm dependencies (express) are installed by the
installer with `npm ci` — no manual step is needed — and an
update re-installs them, so the GUI can never be left without
its dependencies. The installed web and agent trees are set to
deterministic modes (dirs 755, files 644) because the backend
runs as the unprivileged `wireguard-gui` user and must read its
own code; `<base>` is 710 traverse-only for that group and
`installer.conf` + the secrets are 640 group (see
`docs/SECURITY.md`).
Preserved, never overwritten or deleted: `installer.conf`,
`users.db`, the agent token (+ hash), the agent identity secret,
the Express session secret, the SMTP password, and all client
data (`clients/`, `exports/`, `wg0.conf`). A backup is taken
first under `<base>/backups/update-<timestamp>/`. The
`wireguard-agent` and `wireguard-gui` services restart only if
they are enabled/running (GUI on); with the GUI off they stay
stopped/disabled. `wg-quick@<interface>` and the WireGuard
interface are never restarted or touched — tunnels stay up.
Afterwards `update.sh` verifies with a real check (`wireguard status`
must succeed; with the GUI on, the agent health endpoint
`localhost:51822/health` must answer ok). If verification fails,
the failure and the backup path are reported clearly — there is
no automatic rollback, the user decides. Full procedure, flags
(`--ref`, `--allow-downgrade`, `--yes`, `--help`, ref override via
`WG_UPDATE_REF`, default `main`) and manual rollback from the
backup: [docs/UPDATE.md](docs/UPDATE.md).

## Reverse proxy

The GUI backend binds `127.0.0.1:51823` with no TLS — reach it
on localhost, inside the WireGuard tunnel, or through a reverse
proxy that adds TLS (never expose port 51823 publicly). A
complete, copy-pasteable nginx example (generic domain
`wg.example.com`, certbot TLS, `TRUST_PROXY=yes` +
`APP_URL`): [docs/REVERSE-PROXY.md](docs/REVERSE-PROXY.md).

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
| `<base>/audit.db` | Audit log (`audit_log` table, via the `sqlite3` CLI, mode 600) — separate from `users.db` |
| `<base>/users.db` | GUI users, roles and permissions (600) |
| `<base>/agent-token.hash` | SHA-256 hash of the agent token (600) |
| `<base>/agent-token` | Plain agent token for the Express backend (600) |
| `<base>/agent-identity-secret` | Shared HMAC secret for user identity tokens (600) |
| `<base>/express-session-secret` | HMAC secret for GUI login sessions (600) |
| `<base>/express-session-revocations.json` | Revoked GUI sessions (600) |
| `<base>/express-sessions.json` | GUI session registry: every login (user, device/browser/OS, IP, since, last seen) — stores only the sha256 of the token signature, never the token (600) |
| `/usr/local/bin/wireguard` | The CLI |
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
wireguard clients | list | add [name] | revoke <name> | export <name> | status
wireguard server start|stop|restart|status|show
wireguard doctor | wireguard sync
wireguard gui on|off|status
wireguard agent status|start|stop|restart|token-create|token-rotate|identity-secret-rotate
wireguard web status|start|stop|restart
wireguard user create <name> --role <role> | list | reset-password <name> | delete <name>
wireguard --help | wireguard --version
```

## Migration from a v1 installation

**`install.sh` never overwrites a WireGuard config that already has
peers.** If `<base>/wg0.conf` exists and contains a `[Peer]`
section, the installer adopts the existing config instead of
aborting: it installs the CLI/agent/GUI on top of it (never touches
`wg0.conf`, never restarts WireGuard) and prints `wireguard
migrate` as the next step. Migration itself is a CLI subcommand —
there is no standalone migrate script anymore.

**Adopt the peers** (after install, or on an already-installed host):

```bash
wireguard migrate --dry-run   # print what would change, write nothing
wireguard migrate --force     # adopt for real, without asking
```

Or interactively: `sudo wireguard migrate`. The command needs
root. When run interactively with no `--dry-run`/`--yes` flags, the
dry-run preview runs first (prints only, changes nothing), then ONE
question asks whether to migrate for real (default NO).
`--dry-run` alone prints the preview and exits 0, changing nothing;
`--yes` migrates for real without asking. Without a terminal and
without `--yes` it aborts safely. Other flags: `--force`, `--adopt`,
`--check`, `--restart`. On success it prints the next step
(verify the adopted clients with `wireguard list`).

**Automatic peer adoption.** A peer whose public key matches an
existing client directory is adopted automatically as a managed
client named after the client directory (e.g. `android-s22`,
`laptop`) — in interactive AND non-interactive runs. Adoption
rewrites ONLY the comment line above the peer block in `wg0.conf`
from `# <whatever>` to `# Client: <name>`; the original comment is
preserved as an extra line directly below the marker (a later
`wireguard sync` rebuilds peer blocks and drops that preserved line).
That is a comment-only change — WireGuard ignores comments, so
tunnels are unaffected — and a full backup exists before any write.
The client directory is kept as-is (keys, `.conf`, extra
`AllowedIPs` like `10.255.250.1/32` preserved); an export profile
is generated only if missing. Peers WITHOUT a matching client
directory stay unmanaged and verbatim unless adopted via `--adopt
<ip>=<name>` or interactively. After adoption `wireguard list` shows them
as managed clients. `wireguard migrate --force` on an
already-migrated install re-adopts peers that are still unmanaged
— no re-install needed.

`wireguard migrate` runs as root, takes a full backup of the base
directory first (`<base>/backups/migration-<timestamp>/`),
preserves the server private key, detects server IP / network /
port from the existing `wg0.conf`, creates `installer.conf` and
per-client `tunnel-ip` files, and generates missing export
profiles. It does not restart WireGuard by default. Migration
preserves everything verbatim — including the extra
`10.255.250.1/32` in the Samsung S22 client profile; nothing is
ever removed or dropped. Alex deletes that dead entry (no route on
node1) himself as a separate manual step, on the server-side copy
and by re-importing the profile on the S22. A missing, empty or
interface-only `wg0.conf` is fine — an interface-only config keeps
its `PrivateKey`.

**Step 2 — install** (CLI, agent and GUI on top of the adopted
install):

```bash
curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/install.sh | sudo bash
```

After a standalone migrate, `installer.conf` exists, and
`install.sh` detects the adopted install (installer.conf present,
no installed CLI yet) and skips the peer guard and the fresh
`wg0.conf` rewrite, installing CLI/agent/GUI on top of it. An
installation that already has the CLI installed is refused —
updates go through `update.sh` (see [Updating](#updating)).
See [docs/LIVE-TEST.md](docs/LIVE-TEST.md) for the live-test
procedure on a running host.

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
- [docs/UPDATE.md](docs/UPDATE.md) — updating an installed host
- [docs/REVERSE-PROXY.md](docs/REVERSE-PROXY.md) — nginx reverse proxy with TLS (example config, `TRUST_PROXY`, `APP_URL`)
- [docs/LIVE-TEST.md](docs/LIVE-TEST.md) — live-test procedure on a running host (migrate, then install)

## License

MIT — see [LICENSE](LICENSE).
