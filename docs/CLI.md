# CLI reference

All commands run as root: `sudo wg <command>`.

## `wg clients`

Interactive menu: list, create, export, revoke, status, server
details, restart, stop. Exit with `0`.

## `wg list`

List managed clients as a table (`CLIENT`, `TUNNEL IP`, `TYPE`).
In file mode, peers in `wg0.conf` without a `# Client:` marker are
shown as `Manual` / `Unmanaged peer`.

## `wg add [name]`

Create a client. Without a name, the first free automatic name is
used (`client001`, `client002`, …). The next free tunnel IP in the
private network is assigned (starting at `.2`). Prints the name,
tunnel IP and export profile path.

```bash
sudo wg add alice
sudo wg add            # automatic name
```

## `wg revoke <name> [--yes]`

Revoke a client. Without a name, an interactive selection list is
shown. Always asks for a `YES` confirmation; anything else cancels.
`--yes` skips the prompt (non-interactive callers only, e.g. the
privileged agent, which already confirmed via the API).

```bash
sudo wg revoke alice
sudo wg revoke alice --yes   # non-interactive, e.g. from the agent
```

## `wg export <name>`

Show the export profile path and its permissions. If the profile is
missing, it is regenerated from storage first.

```bash
sudo wg export alice
# Profile: /etc/wireguard/exports/alice.conf
```

## `wg status`

Show the WireGuard interface status (`wg show <interface>`).

## `wg server start|stop|restart|status|show`

- `start` / `stop` / `restart`: via `systemctl` (`wg-quick@<if>`) when
  systemd is running, otherwise `wg-quick up/down`.
- `status`: `wg show <interface>`.
- `show`: configuration overview (interface, server IP, network,
  listen port, endpoint, DNS, forwarding, base path,
  client count, state). Private keys are never printed.

```bash
sudo wg server restart
sudo wg server show
```

## `wg doctor`

Read-only check: storage, config validation, every managed
client present in `wg0.conf` and with an export profile. Reports
issues; fixes nothing. Use `wg sync` to fix drift.

## `wg sync`

Regenerate `wg0.conf` (and export profiles) from the current storage,
validate it, install it and apply it live with `wg syncconf`
(fallback: `wg set` per peer).

## Migrating a v1 installation / peer adoption (`scripts/migrate.sh`)

A v1 installation (the original monolithic script: `wg0.conf` with
hand-made peers, client directories under `<base>/clients/`, no
`installer.conf`) is migrated with its own one-liner — never by
re-running `install.sh`, which refuses a config with peers:

```bash
curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/scripts/migrate.sh | sudo bash
# or from a local clone:
sudo ./scripts/migrate.sh --dry-run   # print what would change, write nothing
sudo ./scripts/migrate.sh --yes       # migrate for real, without asking
```

When run interactively with no `--dry-run`/`--yes` flags, the
dry-run preview runs first (prints only, changes nothing), then ONE
question asks whether to migrate for real (default NO). Without a
terminal and without `--yes` it aborts safely. Flags: `--force`
(migrate again on an already-migrated install — re-adopts peers
that are still unmanaged), `--adopt <ip>=<name>` (adopt an
unmanaged peer as a managed client; repeatable), `--check`
(same as `--dry-run`), `--restart` (restart WireGuard after
validation; off by default, tunnels stay up otherwise).

**Automatic peer adoption.** A peer whose public key matches an
existing client directory is adopted automatically as a managed
client named after the client directory (e.g. `android-s22`,
`laptop`), in interactive AND non-interactive runs. Adoption
rewrites ONLY the comment line above the peer block in `wg0.conf`
from `# <whatever>` to `# Client: <name>` — the original comment
is preserved as an extra line directly below the marker (a later
`wg sync` rebuilds peer blocks and drops that preserved line).
WireGuard ignores comments, so tunnels are unaffected, and a full
backup exists before any write. The client directory is kept
as-is (keys, `.conf`, extra `AllowedIPs` preserved); an export
profile is generated only if missing. Peers WITHOUT a matching
client directory stay unmanaged and verbatim unless adopted via
`--adopt` or interactively. After adoption `wg list` shows them
as managed clients.

On success `migrate.sh` prints the next step: install the CLI,
agent and GUI with the install one-liner — `install.sh` detects
the adopted install (`installer.conf` present, no installed CLI
yet) and installs on top of it. See the
[Migration section](../README.md#migration-from-a-v1-installation)
in the README and [docs/LIVE-TEST.md](LIVE-TEST.md).

## `wg gui on|off|status` (Phase 2, web backend in Phase 3)

Enable or disable the web GUI. The agent files and the web GUI
files are always installed; this only toggles whether the
services run.

- `wg gui on` — sets `GUI_ENABLED=yes`, enables and starts the
  agent service, creates an agent token if none exists (printed
  once), creates the identity secret, and creates the initial
  superadmin account (`superadmin` / `superadmin`, must be changed
  on first login) if no users exist yet. Also enables and starts
  the web GUI backend (`wireguard-gui` service) when it is
  installed, and grants its user read access to the agent token
  and the identity secret.
- `wg gui off` — sets `GUI_ENABLED=no`, stops and disables the
  agent service and the web GUI backend. The token is kept, so re-enabling needs no new
  token.
- `wg gui status` — GUI flag, agent service state, token and
  identity-secret presence. Never prints a token.

The CLI itself (`wg list/add/revoke/...`) works without the agent
running and without a GUI.

## `wg web status|start|stop|restart` (Phase 3)

Manage the web GUI backend (Express) directly, without touching
the agent:

- `wg web status` — installed / service state and listen address.
- `wg web start|stop|restart` — the `wireguard-gui` systemd service.

The backend only runs when the GUI is enabled; `wg gui on/off`
starts/stops it together with the agent.

## `wg agent status|start|stop|restart|token-create|token-rotate|identity-secret-rotate` (Phase 2)

Manage the privileged agent directly:

- `wg agent status` — installed / GUI / service / token /
  identity-secret state, and the listen address. Never prints a
  token.
- `wg agent start|stop|restart` — the systemd service.
- `wg agent token-create` — create the agent token, printed ONCE.
  Refuses when a token already exists (use `token-rotate`).
  Also creates the identity secret if missing. The plain token is
  also written to `<base>/agent-token` (mode 600) so the Express
  backend can authenticate to the agent.
- `wg agent token-rotate` — replace the token, printed ONCE. The
  old token stops working immediately. The plain token file is
  updated too, so Express keeps working.
- `wg agent identity-secret-rotate` — replace the shared HMAC
  secret used to sign user identity tokens. All outstanding
  identity tokens die immediately; Express must re-read the
  secret.

## `wg user` — GUI users and roles

Manage GUI users. Only as root, and only when the GUI is enabled
(`GUI_ENABLED=yes`). There is no self-registration in the GUI, and
a WireGuard peer is NOT a user: peers live in the client registry,
users in the separate `users.db` — creating a peer never creates
a login. The CLI and the GUI (`/users`, manager/superadmin) manage
the same `users.db` — create a user in either place, it shows up
in the other. The CLI runs as root and bypasses GUI permissions
by design.

Standard roles (the only four seeded by default): `user` (log in,
see the dashboard, own account only), `manager` (users + clients),
`developer` (server only), `superadmin` (wildcard `*`,
everything). See `docs/SECURITY.md` for the full permission list
and role table. The retired role names `admin` and `viewer` no
longer exist and cannot be created.

- `wg user create <username> --role <role> --email <mail> [--password <pw>] [--display-name <name>]` —
  create a user. **The e-mail is required** (valid format,
  unique across users, case-insensitive — stored lower-cased);
  without `--email` the command prints usage and fails. The
  password is generated and printed once when `--password` is
  omitted.
- `wg user list` — username, role, must-change-password flag,
  created date, last login, e-mail.
- `wg user set-role <username> --role <role>` — change a user's
  role. Refuses to demote the last superadmin. (The GUI self-change
  guard does not apply here: the CLI runs as root, there is no
  actor.)
- `wg user set-email <username> <email>` — set a user's e-mail
  address. The new address must be valid and unique; an empty
  string is rejected — an e-mail can never be cleared, every
  user must have one.
- `wg user create-role <role> --permissions <p1,p2,...> [--description <text>]` —
  register a NEW role as data (no code change). Permissions must
  come from the canonical list in `docs/SECURITY.md` (`*` is
  allowed for an explicit wildcard role). The agent enforces the
  role's permissions from the database immediately.
- `wg user list-roles` — registered roles with descriptions.
- `wg user reset-password <username>` — prints a one-time reset
  token (valid 1 hour, single use) for the forgot-password flow.
  Hand the token to the user out of band, or configure SMTP in
  the GUI (`/settings` → SMTP) and let the GUI e-mail the same
  token instead — same token mechanism, no second one. A
  manager/superadmin can issue the same token from the GUI
  (`/users` → "Reset password").
- `wg user delete <username>` — refuses to delete the last
  superadmin and (via the GUI) your own account.

## `wg --help` / `wg --version`

Print the command list / the version from `VERSION`.
These two work without root and without a config.
