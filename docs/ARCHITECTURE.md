# wireguard-installer — Architecture

## 1. Project overview

- **Project name:** wireguard-installer
- **Purpose:** Interactive WireGuard installer and client manager for a
  Linux server. Installs WireGuard, generates the server config, and
  manages clients from a Bash CLI, with file storage. The web GUI docks on the privileged
  agent and works with file storage.
- **Current version:** 0.2.5
- **Status:** Phase 3 — web GUI (Express + React), verified locally
  with mocked WireGuard tools and a real browser at phone width.
  No deployment to a production server yet.
- **Primary users / use cases:** A server operator who wants to add,
  list, revoke and export WireGuard clients, and start/stop/restart
  the WireGuard server, without hand-editing `wg0.conf`; and (from
  Phase 3) a web GUI that does the same through the agent, from a
  phone or a desktop browser.

## 2. Technology stack

| Area | Technology | Version / notes |
|---|---|---|
| Language(s) | Bash + Node.js (agent, GUI backend) + TypeScript (GUI frontend) | Bash 4+, `set -Eeuo pipefail`, `umask 077`; agent: Node stdlib only, zero dependencies; backend: Express; frontend: React 19 |
| Framework(s) | Express 4 (backend), React 19 + React Router 8 + Vite + Tailwind v4 (frontend) | Frontend built on a trimmed TailAdmin React template (see docs/GUI.md) |
| Runtime | Linux, root | `wg`, `wg-quick`, `systemctl`; agent needs `node`; GUI backend runs unprivileged as `wireguard-gui` |
| Database / storage | Files (only) for WireGuard clients; SQLite only for GUI users + audit log | `sqlite3` CLI for `users.db` and `audit.db` (`agent/lib/users.js`, `agent/lib/audit.js`) |
| Frontend / UI | React app served by the Express backend | Mobile-first; tables stay tables on phones (scrollable container) |
| Build tooling | Vite + TypeScript for the frontend | `npm run build` in `web/frontend`; backend has no build step |
| Testing | `tests/run.sh` | `bash -n`, shellcheck when installed, `node --check`, mocked `wg`/`wg-quick`/`systemctl`/`journalctl`, live agent + GUI API tests, frontend build check, phone-width browser check |
| Deployment / hosting | Host-native via `install.sh` | No container, no Docker |

## 3. Repository structure

| Path | Responsibility |
|---|---|
| `install.sh` | Interactive first-time installer |
| `update.sh` | Update an installed host to a new version (the only supported update path) |
| `uninstall.sh` | Stops the service, removes the CLI, optionally deletes the base dir |
| `bin/wireguard` | CLI entry point: dispatch and menu only |
| `lib/common.sh` | Logging, root/lock, validation, backup, config validation |
| `lib/config.sh` | Config parsing (data, never sourced) and derived paths |
| `lib/network.sh` | Next free client name and tunnel IP |
| `lib/storage_file.sh` | File storage backend (the only client storage) |
| `lib/storage.sh` | Storage layer: `storage_client_*` functions over the client directories |
| `lib/clients.sh` | add / list / revoke / export |
| `lib/server.sh` | Server start/stop/restart/status/show |
| `lib/sync.sh` | Regenerate `wg0.conf` from storage, validate, apply live |
| `lib/agent.sh` | Agent token/identity secret, systemd service, GUI toggle (`wireguard gui`, `wireguard agent`) |
| `lib/web.sh` | Web GUI install/manage (`wireguard web`, GUI service, secret access for the backend user) |
| `lib/user.sh` | GUI user management (`wireguard user ...`, root CLI only) |
| `web/server/` | Express backend (unprivileged): `server.js` entry, `app.js` factory, `lib/` (config, session, revocations, agentClient, auth, validate), `routes/` (auth, clients, server, users, settings) |
| `web/frontend/` | React 19 + TypeScript + Vite app: `src/pages/` (one per route), `src/components/` (Layout, DataTable, ConfirmDialog, Toast, StatCard, QrCode), `src/components/ui/` (vendored TailAdmin components), `src/lib/` (api, permissions, auth) |
| `web/wireguard-gui.service` | systemd unit template for the Express backend |
| `agent/` | Privileged agent (Node.js stdlib only): `server.js` entry, `lib/router.js` (route table + auth), `lib/auth.js` (agent token), `lib/identity.js` (HMAC identity), `lib/permissions.js` (role matrix), `lib/users.js` (`users.db`), `lib/handlers.js` (one function per route), `lib/exec.js` (`execFile` only), `lib/audit.js`, `lib/validate.js`, `lib/config.js`; `user-cli.js` (root helper); `wireguard-agent.service` (systemd unit) |
| `docs/` | Authoritative documentation |
| `tests/` | Test suite and mocks for `wg`, `wg-quick`, `systemctl`, `ip`, `curl`, `journalctl`; `agent_http.js` / `agent_identity.js` helpers for the agent API tests |
| `VERSION`, `CHANGELOG.md` | Version and release notes (must match) |

## 4. Architecture and components

### Component map

- **Installer (`install.sh`):**
  - Responsibility: first-time install only — ask for all settings,
    generate server keys, write `installer.conf` and `wg0.conf`,
    enable IP forwarding and the service, install the CLI. It never
    overwrites a `wg0.conf` with peers: on a host that already runs
    WireGuard it adopts the existing config instead (creates
    `installer.conf` from the detected values, never touches
    `wg0.conf`, never restarts WireGuard) and prints
    `wireguard migrate` as the next step. When `installer.conf`
    already exists it detects the adopted install (no installed
    CLI yet) and installs CLI/agent/GUI on top of it. An
    installation that already has the CLI installed is refused —
    updates go through `update.sh`.
  - Inputs / outputs: answers on stdin (or `WG_INSTALL_*` env vars in
    tests); writes `<base>/installer.conf`, `<base>/wg0.conf`.
  - Dependencies: `wg`, `apt-get` (optional), `sqlite3` (only when
    the GUI is on: `users.db` + `audit.db`).
- **CLI (`bin/wireguard`):**
  - Responsibility: parse the command, load config, take the lock,
    dispatch to a lib function.
  - Inputs / outputs: argv; stdout/stderr.
  - Dependencies: all `lib/` modules.
- **Storage (`lib/storage_file.sh`, interface in `lib/storage.sh`):**
  - Responsibility: one interface (`storage_client_*`) over the file
    backend. `wg0.conf` + per-client directories are the truth.
  - Dependencies: none beyond the filesystem.
- **Migration (`wireguard migrate`, `lib/migrate.sh`):**
  - Responsibility: `wireguard migrate` subcommand migrating a v1
    installation (original monolithic script) to the Phase 1
    layout. Full backup first, server key preserved, `installer.conf`
    + `tunnel-ip` files written, missing export profiles generated.
    Peers whose public key matches a client directory are adopted
    automatically under the directory name (comment-only rewrite of
    the `# Client:` marker in `wg0.conf`); peers without a matching
    directory stay unmanaged unless adopted via `--adopt` or
    interactively. `--force` re-adopts still-unmanaged peers on an
    already-migrated install. WireGuard is not restarted by default.
    Runs without `installer.conf` existing yet (migration creates
    it); "already migrated" only means every peer already carries
    a marker.
  - Dependencies: `wg0.conf`, the client directories.
- **Updater (`update.sh`):**
  - Responsibility: the only way to move an installed host to a new
    version. Refuses when no installation exists, compares installed
    vs new `VERSION` (`sort -V`), refuses downgrades unless
    `--allow-downgrade`, shows the plan and asks once, backs up
    first (`<base>/backups/update-<timestamp>/`), replaces only
    code, restarts agent/GUI only when enabled/running, never
    touches `wg-quick` or `wg0.conf`, verifies with `wireguard status`
    (+ agent health when the GUI is on). No automatic rollback.
  - Dependencies: `curl`/`tar` for the remote tarball, `systemctl`,
    `wg`, the agent health endpoint.
- **Sync (`lib/sync.sh`):**
  - Responsibility: the only path from storage to WireGuard. Rebuilds
    `wg0.conf` from storage, validates it with `wg-quick strip`,
    installs it atomically, applies it with `wg syncconf` (fallback
    `wg set` per peer).
  - Dependencies: `wg`, `wg-quick`.
- **Server control (`lib/server.sh`):**
  - Responsibility: start/stop/restart via `systemctl wg-quick@<if>`
    (fallback `wg-quick up/down`), status via `wg show`, overview via
    `server_show` (never prints private keys).
- **Privileged agent (`agent/`):**
  - Responsibility: the ONLY component that performs privileged
    WireGuard operations for the GUI backend. It exposes a JSON API
    on `127.0.0.1:51822` and calls the existing `wg` CLI for every
    mutation — it never re-implements storage, config generation or
    WireGuard control. Installed ALWAYS by `install.sh`; the service
    runs only when the GUI is enabled (`GUI_ENABLED=yes`).
  - Inputs / outputs: HTTP JSON (see `docs/AGENT.md`); stdout/stderr
    for the audit log.
  - Dependencies: `node`, the `wg` CLI, `wg show dump`, `journalctl`,
    `sqlite3` (users/audit DBs).
- **User management (`agent/lib/users.js`, `agent/user-cli.js`):**
  - Responsibility: GUI users in the separate `<base>/users.db`
    (roles, scrypt password hashes, reset tokens, last login).
    Peers and users are strictly separate. Users are created only
    via the root CLI or the API with `users:create` — no
    self-registration. The GUI (`/users`, superadmin) and the CLI
    (`wireguard user ...`, incl. `set-role`) manage the same database;
    role changes share the `updateUserRole` guard (no self-change
    via the GUI, never demote the last superadmin).
  - Dependencies: `sqlite3`, Node `crypto` (scrypt, HMAC).
- **GUI settings (`agent/lib/settings.js`):**
  - Responsibility: the editable subset of `installer.conf`
    (`APP_TITLE`, `APP_URL`, `TRUST_PROXY`, `IP_FORWARDING`,
    `ENDPOINT`, `CLIENT_DNS`, `GUI_BIND`, `GUI_PORT`,
    `AGENT_PORT`). Validates every value, writes the file
    atomically (backup in `<base>/backups/` first, untouched
    lines preserved), applies IP forwarding live (`sysctl` +
    `sysctl.d` file + NAT rules in `wg0.conf`, the install.sh
    path), and reports `restart_required` (`gui`/`agent`/
    `interface`) plus `applied`/`apply_failed`. Express never
    writes the file. `AGENT_BIND`, `BASE`,
    `WG_IF`, `NETWORK_CIDR`, `SERVER_IP`, `LISTEN_PORT` and
    `GUI_ENABLED` are not editable here (400 `not_editable`).
    `STORAGE_MODE` is no longer a setting at all (ignored unknown key).
  - Dependencies: `sysctl`, `ip route` (for the NAT outbound
    interface), the config file itself.
- **Express backend (`web/server/`):**
  - Responsibility: the ONLY caller of the agent. Serves the
    React build, owns the login session (HMAC cookie, 8 h, with a
    revocation list), checks login + permission first (Dual-Check,
    part 1), signs a fresh identity token per agent call, and
    proxies the agent API as `/api/*`. Never touches WireGuard.
    `GET /api/settings` re-reads `installer.conf` on every call
    so GUI-saved values show without a restart; `trust proxy`
    follows `TRUST_PROXY` at startup.
  - Inputs / outputs: HTTP JSON + the React app; agent JSON in,
    JSON out.
  - Dependencies: `express`, the agent (localhost), the three
    secret files under `<base>`.
- **React frontend (`web/frontend/`):**
  - Responsibility: login / dashboard / clients / server /
    settings / users pages; permission-aware UI (hides what the
    role may not do — UX only, never enforcement); mobile-first
    tables; i18n (react-i18next, `src/locales/<lang>/
    <namespace>.json`, English default, German available, English fallback,
    Russian, language switcher in the header, persisted in
    `localStorage`).
  - Inputs / outputs: the Express `/api` only; never the agent.
  - Dependencies: React 19, React Router, Tailwind v4, trimmed
    TailAdmin UI components, `qrcode` for profile QR codes,
    `i18next` + `react-i18next`.

## 5. Data flow

Add a client (file storage — the only storage):

```text
wireguard add alice -> lock -> next free IP -> wg genkey/pubkey
  -> storage_client_add (client dir + keys)
  -> sync_config: rebuild wg0.conf from client dirs
    -> validate with wg-quick strip -> backup -> install (600)
    -> wg syncconf wg0 wg0.conf
  -> print name, IP, export profile path
```

WireGuard never reads anything but files: `wg0.conf` and the kernel
state.

Revoke: `YES` confirmation -> remove from storage -> `sync_config`
-> remove the export profile.

Server restart: `wireguard server restart` -> `systemctl restart wg-quick@wg0`
(or `wg-quick down/up` without systemd).

GUI request through the agent (Dual-Check, see `docs/AGENT.md`):

```text
Express: login/session + role/permission pre-check (UX, early 403)
  -> signs identity {uid, username, role, iat, exp} (HMAC, 15 min)
  -> POST /api/v1/clients + Bearer agent token + X-Agent-Identity
Agent: verify agent token (401) -> verify HMAC + expiry (403)
  -> load user by uid from users.db -> check permission (403)
  -> run `wireguard add` via the CLI -> audit -> JSON response
```

Browser request through Express (see `docs/GUI.md`):

```text
Browser --session cookie--> Express: verify session (+ revocation
  list) -> check permission (early 403) -> sign fresh identity
  -> agent (see above) -> JSON back to the browser
```

## 6. Interfaces and integrations

| Interface / integration | Purpose | Authentication / security notes |
|---|---|---|
| `wg` CLI | Operator interface | Root only; lock file prevents races |
| `wg-quick strip` | Config validation before apply | Runs on a temp copy, never on the live file |
| `wg syncconf` / `wg set` | Apply config live | Called only by `lib/sync.sh` |
| `systemctl wg-quick@<if>` | Server lifecycle | systemd unit, no direct socket access |
| `journalctl -u wg-quick@<if>` | Logs for the web UI | Read-only, via the privileged agent |
| SQLite DB `<base>/audit.db` | Audit log (`audit_log` table, via the `sqlite3` CLI) | File mode 600, root + agent only |
| SQLite DB `<base>/users.db` | GUI users, roles, permissions | File mode 600, root + agent only |
| Agent API `127.0.0.1:51822` | GUI backend interface | Agent token + signed identity, Dual-Check; JSON only |
| GUI backend `127.0.0.1:51823` | Browser interface | Session cookie (HMAC, 8 h, revocation list); JSON only for `/api` |
| `<base>/agent-token.hash` | Agent token (hash only) | Mode 600, shown in full only once |
| `<base>/agent-token` | Plain agent token for Express | Mode 600, group `wireguard-gui` 640 after install |
| `<base>/express-session-secret` | Login session HMAC secret | Mode 600, group `wireguard-gui` 640 after install |
| `<base>/express-session-revocations.json` | Revoked sessions | Mode 600; logout + password change write here |
| `<base>/express-sessions.json` | GUI session registry (0.2.10) | Mode 600; every login records user, device/browser/OS, IP, since, last seen; stores only the sha256 of the token signature, never the token |
| `<base>/agent-identity-secret` | HMAC secret for identity tokens | Mode 600, never printed or logged |

## 7. Data model and persistence

- **Database / storage:** Files for WireGuard clients. SQLite only
  where the GUI needs it: `users.db` (GUI users) and `audit.db`
  (audit log), both via the `sqlite3` CLI, both mode 600.
- **Important entities / tables:**
  - Clients (files): `<base>/clients/<name>/{private.key, public.key, tunnel-ip}`,
    `<base>/exports/<name>.conf`, peers in `wg0.conf` marked `# Client: <name>`.
  - Audit log (separate DB `<base>/audit.db`):
    `audit_log(id, action, client, detail, created_at)`. It is NOT
    a plain file log and it is NOT `users.db`.
  - Users (separate DB `<base>/users.db`): `users(id, username UNIQUE,
    password_hash, role, must_change_password, password_changed_at,
    reset_token_hash, reset_expires_at, created_at, updated_at,
    last_login_at, email UNIQUE, display_name)`,
    `roles(name PRIMARY KEY, description)`,
    `role_permissions(role, permission)` (seeded from
    `agent/lib/permissions.js`; the agent resolves user → role →
    permissions fresh from the database on every request).
    `last_login_at` is stamped by the agent on every successful
    login; `email` is optional, validated and unique when set.
    Roles are data, not code: new roles are added with
    `wireguard user create-role` and take effect immediately.
- **Relationships:** One client has one tunnel IP, one key pair, one
  export profile. One user has one role; a role has many permissions.
  A peer is never a user: clients live in files, users in `users.db`,
  the audit log in `audit.db` — three separate stores, never joined.
  Unmanaged peers (peers in `wg0.conf` without a `# Client:` marker)
  are preserved verbatim on regeneration. Peers adopted by
  `wireguard migrate` get the `# Client: <name>` marker (comment-only
  rewrite); the original comment is preserved as an extra line below
  the marker until a later `wireguard sync` rebuilds the peer blocks.
- **Migrations / schema management:** `CREATE TABLE IF NOT EXISTS`
  for `users.db` (`agent/lib/users.js`) and for the `audit_log` table
  in `audit.db` (`agent/lib/audit.js`, `lib/agent.sh`), both via the
  `sqlite3` CLI. There is no client database and no storage
  migration command anymore — clients live in files only.
- **Backup and retention considerations:** Timestamped `wg0.conf`
  backups in `<base>/backups/` before every change. `users.db` and
  `audit.db` should be backed up together with `wg0.conf`;
  `users.db` holds password hashes (scrypt), never plaintext.

## 8. Configuration and environment

See `docs/CONFIGURATION.md`. Summary:

| Variable / setting | Required? | Purpose | Example / default |
|---|---|---|---|
| `WG_IF` | No | Interface name | `wg0` |
| `BASE` | No | Base install path (only path asked) | `/etc/wireguard` |
| `NETWORK_CIDR` | No | Private network | `10.66.66.0/24` |
| `SERVER_IP` | No | Server address in that network | `10.66.66.1` |
| `LISTEN_PORT` | No | UDP listen port | `51820` |
| `ENDPOINT` | No | Public endpoint for clients | `203.0.113.10:51820` |
| `CLIENT_DNS` | No | DNS handed to clients | `1.1.1.1` |
| `IP_FORWARDING` | No | Enable IP forwarding (`yes`/`no`) | `yes` |
| `GUI_ENABLED` | No | Run the agent / web GUI (`yes`/`no`) | `no` |
| `AGENT_BIND` | No | Agent listen address | `127.0.0.1` |
| `AGENT_PORT` | No | Agent listen port | `51822` |
| `GUI_BIND` | No | Express backend listen address | `127.0.0.1` |
| `GUI_PORT` | No | Express backend listen port | `51823` |
| `APP_TITLE` | No | Display name in the GUI header | `WireGuard Installer` |
| `APP_URL` | No | Public URL the GUI is reachable at | _(empty)_ |
| `TRUST_PROXY` | No | Trust `X-Forwarded-*` from a reverse proxy (`yes`/`no`) | `no` |

Derived from `BASE`: `<base>/<if>.conf`, `<base>/clients`,
`<base>/exports`, `<base>/backups`, `<base>/audit.db`,
`<base>/installer.conf`, `<base>/users.db`,
`<base>/agent-token.hash`, `<base>/agent-token`,
`<base>/agent-identity-secret`, `<base>/express-session-secret`,
`<base>/express-session-revocations.json`. No real secrets are in this document.
`STORAGE_MODE` is no longer a setting: file storage is the only
client storage, and an old `STORAGE_MODE=file` line in
`installer.conf` is ignored (unknown key).

## 9. Security model

- Root-only CLI; `umask 077`; keys and configs are mode 600,
  directories mode 700.
- Config is parsed as data, never sourced or executed.
- No hardcoded host, IP, endpoint or secret in the code. Example
  values in docs/tests only (TEST-NET addresses such as `203.0.113.10`).
- Client names, IPs, ports and endpoints are validated before use.
  Public keys are validated with a regex before being passed to
  `wg set`. Private keys are never printed or logged.
- `wg0.conf` is backed up before every change and validated with
  `wg-quick strip` before it is installed or applied.
- Revoke and uninstall-delete require an explicit `YES` typed in.
- A single lock file (`/run/lock/wg-client-manager.lock`) serialises
  all CLI invocations.
- The privileged agent is the only component that performs privileged
  operations for the GUI: it binds to localhost only, needs an agent
  token (hash only, mode 600) plus a signed user identity, and
  re-checks every permission against `users.db` (Dual-Check, same
  principle as the docker-watchdog broker). It never trusts a boolean
  from the caller, accepts only its allowlisted routes, validates all
  input at the boundary, fails closed, and audits every mutation and
  every rejected identity. Private keys are never logged and never
  returned except in the one-time export. See `docs/AGENT.md` and
  `docs/SECURITY.md`.
- The Express backend runs unprivileged as `wireguard-gui`, binds to
  localhost by default, and is the only caller of the agent. It
  enforces login + permission server-side on every route, signs a
  fresh identity per agent call, and revokes sessions on logout
  and password change (see `docs/GUI.md`). The browser never sees
  the agent token and never talks to the agent.
- SQLite is used only where the GUI needs it: `users.db` (GUI users,
  roles, permissions) and `audit.db` (audit log, `audit_log` table),
  both mode 600, both via the `sqlite3` CLI, always separate. WireGuard
  clients live in files only — no client database exists.
  `users.db` holds password hashes (scrypt) —
  never plaintext.

## 10. Development workflow

- **Install dependencies:** none beyond Bash and the test mocks
  for the CLI/agent. The GUI backend needs `npm install` in
  `web/server/`; the frontend needs `npm install` + `npm run
  build` in `web/frontend/`.
- **Run locally:** `sudo ./install.sh` on a test machine, or the CLI
  against a temp base with `WG_BASE` / `WG_SKIP_ROOT_CHECK=1` (tests only).
  GUI dev: backend `npm start` in `web/server/`, frontend
  `npm run dev` in `web/frontend/` (Vite proxies `/api`).
- **Run tests:** `tests/run.sh`
- **Lint / static analysis:** `shellcheck` when installed; `bash -n`
  always runs in the test suite; `node --check` on agent + GUI
  server JS; `tsc -b` on the frontend as part of its build.
- **Build:** frontend only — `npm run build` in `web/frontend/`
  (output `web/frontend/dist/`, served by the backend). The
  backend and the agent have no build step; files are copied by
  `install.sh`.
- **Database setup / migrations:** `users.db` and `audit.db` schemas
  are created with `CREATE TABLE IF NOT EXISTS` by the agent
  (`agent/lib/users.js`, `agent/lib/audit.js`) via the `sqlite3`
  CLI. Client data needs no migration — it lives in files.

## 11. Deployment and operations

- **Deployment method:** host-native `install.sh`, no container.
- **Runtime services:** `wg-quick@<interface>` (systemd);
  `wireguard-agent` (systemd, only when the GUI is enabled);
  `wireguard-gui` (Express backend, systemd, only when the GUI
  is enabled, user `wireguard-gui`).
- **Required ports / network access:** UDP `LISTEN_PORT` (default 51820)
  inbound; the private network from `NETWORK_CIDR`. The agent listens
  on `127.0.0.1:51822` only, the GUI backend on `127.0.0.1:51823`
  only — no public port.
- **Health checks:** `wireguard status`, `wireguard server show`, `wireguard doctor`,
  `wireguard agent status`, agent `GET /health`, GUI backend
  `GET /api/health`.
- **Logs and locations:** `journalctl -u wg-quick@wg0`;
  `journalctl -u wireguard-agent`; backups in `<base>/backups/`.
- **Monitoring / alerting:** none in Phase 1.
- **Backup / restore:** copy `<base>/` (config, clients, exports,
  backups, `users.db`, `audit.db`). Restore by copying it back and running
  `wireguard sync`.
- **Upgrade / rollback procedure:** `update.sh` is the only supported
  way to move an installed host to a new version — see
  [docs/UPDATE.md](UPDATE.md). It backs up first to
  `<base>/backups/update-<timestamp>/`, replaces only code, never
  restarts `wg-quick` or touches `wg0.conf`, and verifies with a real
  check (`wireguard status`, plus the agent health endpoint when the GUI is
  on). There is no automatic rollback: on a failed verification the
  backup path is reported and the user restores it by hand (copy the
  backup's `installer.conf` / `wg0.conf` / `clients/` back and the
  `previous-tree/` over the installed tree, then restart the agent/GUI
  services). Re-running `install.sh` on an existing installation is
  refused. On a host that already runs WireGuard with peers,
  `install.sh` adopts it instead (see section 13); the peers are
  then adopted with `wireguard migrate`.
- **Remote install:** `install.sh` is its own bootstrap (like
  docker-watchdog): `curl -fsSL
  https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/install.sh
  | sudo bash` downloads the repo tarball (`WG_INSTALL_REF`,
  default `main`), extracts it to `./wireguard-installer` in the
  directory where the one-liner runs (never under `/tmp`) and runs
  the installer from there. The extracted tree is always kept —
  on success and on every abort path. One tarball = one consistent
  snapshot. Order: download → existing-config checks (adopt) →
  prompts/apt/writes.

## 12. Testing strategy

- `tests/run.sh`: `bash -n` on every script, shellcheck when
  installed (skipped, not faked, when missing), `node --check` on
  the agent, and behaviour tests with mocked `wg`, `wg-quick`,
  `systemctl`, `ip`, `curl` and `journalctl` in a temp PATH and temp
  base directory. The agent API tests start the real agent against
  the mocks. No real interface is created.
- Covered: add/list/revoke in file mode, auto name/IP allocation,
  duplicate and invalid name rejection, revoke confirmation,
  doctor/sync drift repair, backup creation, installer dry run,
  CLI surface (`--help`, `--version`,
  `server show` without leaking keys), installer dry run with GUI
  on/off (agent files always installed, service state recorded),
  `wireguard gui on/off` toggling the mocked service state, and the agent
  API end to end (401 without/wrong token, 403 without identity,
  forged booleans and signatures, expired identities, user
  read-only, claimed superadmin role ignored, must-change-password
  gate, password-change revocation, reset-token single use, token
  rotation, missing identity secret failing closed, private keys
  never in responses or logs). `sqlite3` is required by the
  agent/GUI tests because `users.db` and `audit.db` are SQLite
  databases accessed via the CLI.
- Covered in Phase 3: the Express backend end to end with the real
  agent (login wrong password 401, no session 401, must-change
  gate 403, session cleared after password change, logout clears
  the session, user write 403, permission matrix per route,
  shell injection rejected, export/revoke confirm rules,
  reset-token single use, agent unreachable → 502, no private key
  in list responses, settings + agent health, frontend served at
  `/`), the frontend build (`tsc -b && vite build`), installer
  dry-run for the web GUI files and service state, and a real
  browser login at 390px width (dashboard/clients/server,
  page scrollWidth ≤ 390, tables scroll inside their container).
- Covered: the existing-config guard (`install.sh` aborts on a
  `wg0.conf` with peers, `wg0.conf` byte-identical afterwards, no
  `installer.conf` written; empty and interface-only configs
  proceed, interface-only keeps its `PrivateKey`; fresh installs
  write the server address with the CIDR prefix, not `/32`), and
  the remote bootstrap (tarball download from a local `file://`
  tarball, guard still fires; local clones never attempt a
  download; the tree lands in `$CWD/wireguard-installer` and is
  always kept; a re-run replaces a previous download recognised
  by its marker, a foreign directory of that name aborts
  untouched; a non-writable working directory aborts before
  downloading).
- Not covered in Phase 3: a real WireGuard interface on a live host,
  systemd integration on a live host, the installer with real `apt`,
  the agent running as a real systemd service, the GUI backend as a
  real systemd service.

## 13. Architectural decisions

| Date | Decision | Rationale | Consequences |
|---|---|---|---|
| 2026-12-09 | Files are the only storage for WireGuard clients | Simplest, debuggable with `cat`, matches the original script; SQLite client storage was removed entirely | SQLite survives only where the GUI needs it: `users.db` (GUI users) and `audit.db` (audit log), both via the `sqlite3` CLI |
| 2026-12-09 | Only the base path is asked in the installer | Fewer questions, no inconsistent paths | All sub-paths are derived from `BASE` |
| 2026-12-09 | `wg syncconf` first, `wg set` as fallback | `syncconf` replaces the peer set without tearing the tunnel down | On old `wg` versions the fallback sets peers one by one |
| 2026-12-09 | Config parsed as data, never sourced | A crafted config cannot execute code | Only known keys are accepted |
| 2026-12-09 | Small Bash modules, one responsibility each | Follows the maralex development standard | More files, but each is independently testable |
| 2026-12-09 | No web UI in Phase 1 | CLI + storage first; the UI (Phase 3) docks on the privileged agent and works with file storage | UI work is a separate phase |
| 2026-12-09 | Agent is a Node.js stdlib-only service on 127.0.0.1:51822 | No dependencies to audit; 51820 is WG UDP, 51821 is the TailAdmin demo port | Express (Phase 3) talks to it over localhost with a token |
| 2026-12-09 | Dual-Check: Express pre-checks, agent re-checks authoritatively with a signed identity (HMAC) | A boolean from the caller is forgeable; the broker must re-check live state, same principle as docker-watchdog | The agent loads user + permissions from users.db on every request; the role in the token is never trusted |
| 2026-12-09 | install.sh ALWAYS installs the agent, service runs only with GUI on | The agent is part of the installation; the GUI choice is only about running it | GUI off leaves the service installed but disabled/stopped |
| 2026-12-09 | Session revocation list for the GUI login session | A self-contained HMAC cookie cannot be invalidated by clearing it client-side | Logout revokes the token hash; password change/reset revokes all of the user's sessions (file `<base>/express-session-revocations.json`) |
| 2026-12-09 | DELETE confirm as a query parameter (`?confirm=YES`) | Express's JSON parser drops chunked DELETE bodies without Content-Length, so a body confirm is unreliable | Express forwards `{confirm:"YES"}` to the agent in the body (fetch sets Content-Length); the agent still enforces it |
| 2026-12-09 | TailAdmin React template, trimmed | The full template is 21 MB with ~40 dependencies (charts, maps, calendar) this GUI never uses | Only the 11 UI components actually used were vendored; demo pages/charts/maps/i18n were left out |
| 2026-12-09 | Stateless identity tokens (15 min) + password-change revocation, no server-side sessions | No session store to maintain or leak; revocation via expiry and `password_changed_at` | No logout endpoint — Express discards the token client-side |
| 2026-12-09 | install.sh aborts on an existing wg0.conf with peers, never overwrites it | A fresh install rewrites wg0.conf ([Interface] only); on a running host that would delete every peer and kill all tunnels | Existing installs are adopted with scripts/migrate.sh; the guard runs twice (before prompts, and after the base path was entered) |
| 2026-12-09 | Peers are adopted automatically by scripts/migrate.sh | Hand-made peers on a v1 host already have a client directory with their keys; matching by public key needs no question per peer | Adoption rewrites only the comment line above the peer block to `# Client: <name>` (original comment preserved below the marker); peers without a matching directory stay unmanaged unless adopted via `--adopt` or interactively; `--force` re-adopts still-unmanaged peers on an already-migrated install |
| 2026-12-09 | install.sh is first-time install only; migrate and install are separate one-liners, one job each | One script doing migrate + install hid what was happening (the old A/B flow) and asked the installer to decide about a live WireGuard config | `scripts/migrate.sh` (own one-liner) adopts the install; `install.sh` then detects the adopted install and installs CLI/agent/GUI on top; an install with the CLI already present is refused and points at `update.sh` |
| 2026-12-10 | install.sh adopts an existing wg0.conf with peers instead of aborting; migration is the `wireguard migrate` subcommand, no standalone script | The abort forced a separate migrate step before any install could happen, and the standalone migrate one-liner failed on node1 with "command not found" (snapshot pushes strip +x, and sudo reports a non-executable file that way) | `install.sh` creates `installer.conf` from the detected values, never touches `wg0.conf`, never restarts `wg-quick`, and prints `wireguard migrate` as the next step; the migration logic moved from `scripts/migrate.sh` into the CLI (`lib/migrate.sh`) and the script is deleted; "already migrated" only means every peer already carries a marker |
| 2026-12-10 | GUI shell follows the TailAdmin template: light sidebar, themed Select, header user menu; update verification retries | The GUI had drifted from the template (permanently dark sidebar, native `<select>`s whose popup the OS renders in the device theme, text-glyph theme toggle, plain logout button); the 0.2.2 update reported failure because the agent health check ran once right after the restart | `select.tsx`/`dropdown.tsx` vendored from the template; all five selects are the Base UI Select; sidebar is light with icons, groups and the `menu-item` utilities; theme cycles light/dark/auto; generated passwords get an explicit checkbox plus a dedicated one-time dialog with copy button; update.sh retries both verification checks once per second for up to 30s (`WG_UPDATE_VERIFY_RETRIES`) |
| 2026-12-10 | Select triggers resolve their label with a render function; header avatar comes from Gravatar | A bare Base UI `<SelectValue />` falls back to the raw value when the popup is closed (items only register while mounted), so the language switcher showed "de" and the role selects "user"; the header showed an initials circle instead of the user's avatar | `languageLabel()` in the new pure `src/lib/languages.ts` (SUPPORTED_LANGUAGES moved there from `i18n.ts`); role/SMTP triggers use the same render-function pattern; `UserAvatar` loads `https://www.gravatar.com/avatar/<md5>?d=404&s=72` (MD5 in the new pure `src/lib/gravatar.ts`, no new dependency) with the initials circle as the onError fallback, so addresses without a Gravatar (e.g. superadmin@local) never show Gravatar's default silhouette |
| 2026-12-10 | Master user: exactly one superadmin, protected by an `is_master` flag; usernames are changeable; `users.db` gets a real schema migration | Alex (2026-12-10) ordered a "masteruser" immunity after the superadmin could not change his username and a second superadmin could have been created; the live change-password 500 (0.2.4) turned out to be a missing revocations file, not a schema problem — but it proved `ensureUsersDb` had no migration path for existing databases at all | `is_master INTEGER NOT NULL DEFAULT 0` on `users`; `ensureSuperadmin` sets it, `migrateUsersSchema` adds the column to old databases (ALTER TABLE when missing) and marks the oldest superadmin as master; `createUser`/`updateUserRole` refuse a second superadmin, `deleteUser`/`updateUserRole` refuse any change to the master, `updateUserProfile` refuses other admins editing the master — all DATA rules in `users.js`, so the CLI enforces them exactly like the agent API; `renameUser` + agent `PATCH /api/v1/account/username` (`profile:update`) + Express `PATCH /api/account/username` (re-issues the session cookie) + editable username on `/account`; the revocations file `<base>/express-session-revocations.json` is pre-created owned by the backend user, mode 600, by `_web_ensure_revocations_file` (install/GUI-on) and mirrored in `update.sh` (repairs existing installs) |
| 2026-12-10 | Frontend polish 0.2.6: Settings/Server tabs, split login, logs as a table, TailAdmin modals; APP_LOGO_URL setting | Alex's frontend feedback (2026-12-10): the Settings page felt overloaded, the login did not match the TailAdmin demo, the export modal read as a black wall | Tabs are presentation only (shared `Tabs` component); the Status card is removed from the frontend only (the server-show API endpoint still returns the data — the CLI uses it); `APP_LOGO_URL` validated like `APP_URL`, public `GET /api/branding` for the login page; dialog overlay deviates from upstream (`bg-black/30` + `backdrop-blur-md`) and is documented in `ui/README.md`; deliberately no social buttons, no sign-up, no remember-me checkbox (that would need a real longer session lifetime — a security decision that has not been approved) |
| 2026-12-10 | Client connection history 0.2.7: agent samples `wg show dump` every 5 min into `<base>/history.db` (90-day retention), sessions + traffic graph on the Client Detail page; GUI shows no placeholder texts | Alex (2026-12-10) wanted more info on the client page (how often connected, a graph) and ordered the placeholder texts removed ("Suchen und entfernen!") | The GUI only knew live values, so the data had to be built first: sampler lives in the agent (the privileged component that can run `wg`), runs on its own unref'd timer, fails soft (a failed sample is skipped, never crashes the agent, never logs keys); interval (5 min) and retention (90 days) are code constants, not settings — the sampler is an internal agent detail, not something an operator tunes; a session is a maximal run of samples with a handshake at most 3 min old (WireGuard rekeys while connected, so handshake advances would count rekeys, not sessions), length estimated as (last − first) + one interval; traffic deltas treat a counter decrease as a reset, never negative; the graph is dependency-free SVG (`TrafficChart.tsx`) instead of vendoring ApexCharts (the TailAdmin demo's chart library) for one small chart in an offline GUI; history endpoint `GET /api/v1/clients/:name/history` is `clients:read` under the same Dual-Check model; placeholder removal covers every user-visible locale string (de/en/ru) — no CLI syntax, no internal file names, no server paths — while code comments and `docs/` may still mention them; the first-login security warnings were kept then and removed with the force in 0.2.11 (the dashboard alert warns instead) |
| 2026-12-10 | Settings Overview tab removed; its unique rows move to the Server page Details card, the rest is not repeated | Alex (2026-12-10) ordered the read-only config out of Settings and onto Startseite → Server, "nicht blind einfügen sondern prüfen was doppelt wäre" | The Overview card duplicated the Details card on six rows (interface, server IP, network, listen port, endpoint, base path) — only agent bind address, GUI enabled and agent version were unique, and only those three moved, appended after the base path; the agent adds its bind address and version to the server-show response itself (the CLI does not emit them, the agent is authoritative for both), no CLI change; the agent badge needs no unreachable branch because the Details card only renders when server-show answered; the restart note applies to all settings, so it became a footnote below the tabs instead of living in the removed tab; the save button renders once, under the editable tabs only |
| 2026-12-10 | Server + Client details are real tables (DataTable), no definition lists | Alex (2026-12-10, phone screenshot): "Muss eine echte Tabelle sein!" — the definition-list card rendered the Agent bind address row awkwardly on a phone; then "Ja, Client-Detail auch" | Same `DataTable` wrapper as the Logs tab (horizontally scrollable container, the table stays a table on mobile); Eigenschaft \| Wert header with new `detailProperty`/`detailValue` i18n keys (server) and `detail.tableProperty`/`detail.tableValue` (clients); all 13 server rows + all 7 client rows kept in the same order with the same values; value cells are `whitespace-nowrap` so the endpoint never wraps letter by letter; the agent-bind note wraps normally as a second line in the value cell (capped at `max-w-72`); the public key is the one exception — one long token, so its cell keeps `break-all` wrapping instead of nowrap; the history card (stats, traffic graph, last connections) is untouched and still uses DetailRow; the Client Detail table keeps its "Details" heading via the new optional DataTable `title` prop |
| 2026-12-10 | GUI sessions 0.2.10: the registry lives Express-side (`<base>/express-sessions.json`), the agent owns no session data; a new agent endpoint `GET /api/v1/auth/me` carries the fresh-permission check | Alex (2026-12-10): per-user sessions with device info + per-session logout; "pro User Sessions zu sehen die er aktuell eingeloggt ist im gui .. mit Geräten wenn verfügbar", "Ja, mit Abmelden pro Session" | Only Express holds the session HMAC secret and can map a token to a session (via the sha256 of its signature part); the agent must never get the secret, so the registry cannot live agent-side. Dual-Check is preserved: Express checks first, the agent re-checks the caller's fresh user + permissions from `users.db` via `GET /api/v1/auth/me` (identity: true, permission: null — it returns the caller, it does not authorize), Express enforces the scope on that answer. New canonical permissions `sessions:read` / `sessions:revoke` (27 total); every role holds both, but the scope is structural like `profile:update` — a `user` sees/revokes only their own sessions, anyone else's needs `users:read` on top. The registry stores only the signature hash, never the token or the raw User-Agent (parsed device/browser/OS only); a re-issue (e-mail/username change) keeps the same session id and revokes the superseded cookie, so a later revoke really kills the session. Pre-0.2.10 cookies carry no session id and are not listed (expire within 8 h). Revoking someone else's session is journal-logged (the agent audit log cannot see the Express-side registry); `last_seen_at` is advisory, updated on `/api/auth/me` and on the list fetch, not on every API call |
| 2026-12-10 | Responsive action buttons 0.2.10: one shared `ActionButton`, icon-only below `sm`, icon + text above | Alex (2026-12-10): "Mobile fände ich Icons auf den action Buttons besser! Am Computer bzw mit mehr Platz gerne Text!" | One component (`components/ActionButton.tsx`), not per-page copy-paste: the icon is always visible, the label is `hidden sm:inline`, `aria-label` + `title` are always set so the icon-only state stays accessible. Used by the Users table, the Clients table and the session lists |
| 2026-12-10 | Theme toggle + language switcher move from the topbar to `/account` (0.2.10) | Alex (2026-12-10): "Die DARK light toggle und sprach toggle bzw select sollen auch in Account übergehen. Topbar ist mir zu voll" | The topbar keeps only hamburger, title/logo and the avatar user menu. `/account` gains an Appearance section (theme as a TailAdmin Select via `useTheme().setMode`, language reuses `LanguageSwitcher`); both apply immediately and persist exactly as before (`localStorage` `wg-theme` / `wg-lang`). The login page keeps its own toggles — it sits outside `Layout` and has no topbar |
| 2026-12-10 | `/account` gets tabs; sessions + password change move to a dedicated `/security` page, also with tabs | Alex (2026-12-10, screenshots of `/account`): "Das gehört noch alles zu account aber mit tabs! .. Sitzungen ist Sicherheit für den User .. eine eigene seite .. auch mit tabs .. dort wird es auch noch 2 Faktor Authentifizierung geben!", "also der password ändern button der das modal öffnet kann in Sicherheit mit rein meine ich" | `/account` tabs are Profil \| E-Mail \| Darstellung (shared `Tabs` bar, same content, only reorganised). `/security` is an own route + sidebar entry (vendored Lucide shield icon) under "Konto", guard `account:read`, tabs Sitzungen \| Passwort \| Zwei-Faktor-Authentifizierung. Sessions move with the same `SessionList` + per-session logout; the `/users` expandable rows stay (admin side). The password trigger opens a stepped modal (amendment, see the 0.2.11 amendments row below) instead of navigating; the `/change-password` page stays as the voluntary change route. The 2FA tab holds only a clearly-marked "in Vorbereitung" note, no fake controls; the real 2FA tab was built in 0.2.13. New i18n namespace `security.json` (de/en/ru) + `tabs.*` keys in `account.json`; `sessions.*` + `password.*` keys moved out of `account.json` |
| 2026-12-10 | 0.2.11 amendments: stepped password modal; first-login force removed (dashboard alert instead); random initial superadmin password; shield as default logo + favicon | Alex (2026-12-10): "das passwort ändern soll nicht so krass extra sein .. eigene seite ja .. aber im layout .. ;) in sicherheit einen button .. der ein modal mit steps öffnet"; "den firstlogin zwang entfernen wir und blenden nach dem login nur einen alert ein der anzeigt das es besser wäre das passwort umgehend zu andern"; "Das hier muss das standart logo sein! .. bis man es ändert .. auch für favicon etc..!"; and, quoting the honest note that the documented default password stayed active, the installer must generate a random password | Stepped modal (`ChangePasswordModal.tsx`): 3 steps (current / new / repeat), validated per step with the same rules as the page, back/next navigation; success matches the page flow exactly (change API, logout, toast on the login page, redirect to `/login`). First-login force: the agent gate, the Express `requirePasswordChanged` middleware and the frontend redirect are all gone; a user with `must_change_password=1` and/or the placeholder e-mail logs in normally and lands on the dashboard, where a dismissible warning alert (`securityAlert.*` in `dashboard.json`, `securityReminder()` in `lib/auth.tsx`) links to the password change (`/security?tab=password`) and the e-mail tab (`/account?tab=email`); dismiss hides it for the session only (sessionStorage, cleared on logout). WHY the force was removed: Alex ordered it — the forced page was too heavy-handed; a visible warning after login is enough. Random initial password: WHY — with the force gone, a documented default password would stay active forever, so the installer generates one (CSPRNG, `crypto.randomBytes(12).toString('base64url')` = 16 chars) in `ensureSuperadmin`, only when NO users exist; the CLI prints it once and the installer shows it once in its final summary (the exit handler prints it on abort, so a failed install never strands the account); the plaintext never lands in a log, the journal, the audit log or any file; `update.sh` never touches it; existing installs are unaffected. Default logo: the shield Alex sent (`web/frontend/public/logo.png`, 512x512 PNG) is the default (`DEFAULT_LOGO` in `AppLogo.tsx`); a custom `APP_LOGO_URL` still wins, a failing custom image falls back to the shield (the "W" lettermark is retired); the same file is the favicon (`<link rel="icon">` in `index.html`); no hardcoded host/URL anywhere. |
| 2026-12-09 | update.sh is the only way to move an installed host to a new version | Re-running install.sh cannot tell a fresh install from an update: it would re-ask every question and leave the running agent/GUI on the old code (`systemctl enable --now` does not restart an already-active service) | Version check (`sort -V`), downgrade refusal unless `--allow-downgrade`, plan + one confirmation, backup first, only code replaced, agent/GUI restart only when enabled/running, `wg-quick` never restarted, verification with `wireguard status` + agent health, no automatic rollback |
| 2026-12-09 | install.sh is its own remote bootstrap (tarball download, like docker-watchdog) | One-liner installs must work without a clone; one tarball = one consistent snapshot, no per-file fetches | Remote mode needs curl + tar; order is download → guard → prompts/apt/writes; `WG_INSTALL_REF` selects the ref; the tree is extracted to `$PWD/wireguard-installer` and always kept (never under /tmp, never cleaned up) |
| 2026-12-09 | Fresh installs write the server address with the CIDR prefix (/24), not /32 | /32 on the server's own interface address was wrong | No effect on existing configs (the guard prevents rewrites) |

## 14. Known constraints and technical debt

- **Constraint:** `wg syncconf` needs a recent `wireguard-tools`; old
  versions fall back to per-peer `wg set`, which does not remove
  revoked peers live until a restart.
  **Impact:** Revoked peers may linger in the running config on old systems.
  **Possible future action:** On fallback, explicitly `wg set ... remove`
  revoked peers (public key validated by regex first).
- **Constraint:** In file mode the peer list for `wireguard list` is parsed
  from `wg0.conf` with awk.
  **Impact:** Fragile if the config is hand-edited in an unexpected shape.
  **Possible future action:** Derive the list from the client directories
  instead of parsing `wg0.conf`.
- **Constraint:** The installer writes NAT `PostUp`/`PostDown` rules
  only when a default route is found.
  **Impact:** On hosts without a default route, forwarding rules must
  be added by hand.
  **Possible future action:** Ask for the outbound interface in the installer.
- **Constraint:** No automated test on a live host yet.
  **Impact:** systemd and real `apt` paths are untested.
  **Possible future action:** A daylight test install on a spare host.
- **Constraint:** Express (Phase 3) must read
  `<base>/agent-identity-secret` (mode 600) to sign identity tokens
  and `<base>/agent-token` to authenticate to the agent.
  **Impact:** The installer grants the Express service user read
  access (`chgrp wireguard-gui` + `chmod 640`); until then the
  backend refuses to start (missing token) or the agent fails
  closed (503).
  **Possible future action:** None — implemented in Phase 3
  (`lib/web.sh`, `lib/agent.sh`).
- **Constraint:** A stolen GUI session cookie stays usable until
  its 8-hour expiry unless the user logs out or changes their
  password (the revocation list only covers those two events).
  **Impact:** Session theft window of up to 8 hours.
  **Possible future action:** Shorter session TTL, or an
  agent-side session check per request.
- **Constraint:** No automated test on a live host yet.
  **Impact:** systemd and real `apt` paths are untested.
  **Possible future action:** A daylight test install on a spare host.

## 15. Change history

| Date | Change | Notes |
|---|---|---|
| 2026-12-09 | Phase 1 created | Installer, modular CLI, file + SQLite storage (SQLite client storage was later removed — see §13; only `users.db` + `audit.db` remain), docs, mocked tests |
| 2026-12-09 | Phase 2 created | Privileged agent (Node stdlib), Dual-Check identity, permission system foundation, GUI toggle, agent API tests |
| 2026-12-09 | Phase 3 created | Web GUI: Express backend (unprivileged, session + revocation, Dual-Check part 1) + React 19 app on a trimmed TailAdmin React template, mobile-first tables, GUI API tests, frontend build test, phone-width browser check |
| 2026-12-09 | Phase 3 extension: GUI users, i18n, editable settings | `/users` page (superadmin, Dual-Check, audit-logged, last login), `wg user set-role`, editable `/settings` via the agent (atomic write, backup, IP-forwarding application, restart reporting, confirmed restart-services), i18n de/en/ru with react-i18next (German default, English fallback), 381 tests green, phone-width check incl. `/users` + `/settings` |
| 2026-12-10 | 0.2.6 frontend polish | Settings tabs (incl. Appearance tab + `APP_LOGO_URL`), Server tabs (Details \| Logs, Status card removed, logs as a table), TailAdmin-style split login, modals aligned to TailAdmin (dialog overlay deviation documented in `ui/README.md`); frontend-only, no behavior changes |
| 2026-12-10 | 0.2.7 client history + placeholder cleanup | Agent samples `wg show dump` every 5 min into `<base>/history.db` (90-day retention, pruned on every sample); Client Detail page shows sessions, total connected time, last connections and a dependency-free SVG traffic graph (7/30/90 days); new agent endpoint `GET /api/v1/clients/:name/history` (`clients:read`, Dual-Check) + Express route + frontend fetch; GUI locale strings carry no CLI commands, internal file names or server paths anymore (login note removed entirely, forgot-password/settings/users texts reworded; first-login security warnings kept then, removed with the force in 0.2.11) |

| 2026-12-10 | 0.2.8 settings overview removed, server details extended | Settings "Overview" tab removed (tabs are now General, Network, Server, E-Mail, Appearance); its read-only config card is gone — the restart note is a footnote below the tabs, the save button renders once under the editable tabs only; Server Details gains agent bind address (with the localhost-only note), GUI enabled and the agent reachable badge with version, appended after the base path; interface/server IP/network/listen port/endpoint/base path are NOT repeated; the agent enriches `GET /api/v1/server/show` with `agent_bind` + `agent_version` (no CLI change); the "Server" tab description no longer claims read-only values |

| 2026-12-10 | 0.2.9 server + client details as real tables | Server Details and Client Detail details cards are real HTML tables now (DataTable, Eigenschaft \| Wert header, horizontally scrollable on mobile, values whitespace-nowrap); agent-bind note kept as a second line in the value cell, public key keeps break-all wrapping; history card untouched; new i18n keys detailProperty/detailValue (server) + detail.tableProperty/tableValue (clients) in de/en/ru |

| 2026-12-10 | 0.2.10 responsive icon action buttons, per-user sessions with revoke, theme and language moved to account | Table row actions (Users, Clients, session lists) use one shared `ActionButton`: icon-only on mobile, icon + text from `sm` up, always `aria-label` + `title`. Every GUI login is recorded in `<base>/express-sessions.json` (mode 600, Express-side — only Express holds the session HMAC secret; the agent owns no session data): user, device/browser/OS parsed from the User-Agent (dependency-free), IP, since, last seen; only the sha256 of the token signature is stored, never the token or the raw User-Agent. New canonical permissions `sessions:read` / `sessions:revoke` (27 total); scope is structural — a user sees/revokes only their own sessions, anyone else's needs `users:read`. Revoking a session removes its record and revokes its token hash (cookie dead immediately); revoking your own current session logs you out. A re-issue (e-mail/username change) keeps the same session id and revokes the superseded cookie. New agent endpoint `GET /api/v1/auth/me` (identity: true, permission: null) returns the caller's fresh user + permissions for the Dual-Check. UI: own sessions on `/account`, per-user expandable rows on `/users` (lazily fetched). Theme toggle + language switcher moved from the topbar to `/account` (Appearance); the topbar keeps only hamburger, title and the avatar menu; the login page keeps its own toggles. New i18n keys `sessions.*` (common), `sessions.*` (users), `appearance.*` + `sessions.*` (account) in de/en/ru |

| 2026-12-10 | 0.2.11 account tabs and dedicated security page (sessions, password change) | `/account` split into tabs (Profil \| E-Mail \| Darstellung, shared `Tabs` bar); the sessions list and the password-change trigger moved to the new `/security` page (own route + shield-icon sidebar entry under "Konto", guard `account:read`), also with tabs — Sitzungen (same `SessionList`, per-session logout), Passwort (button navigates to `/change-password`, flow unchanged), Zwei-Faktor-Authentifizierung (coming-soon note only at the time — the real 2FA tab was built in 0.2.13). `/users` expandable session rows untouched. New i18n namespace `security.json` + `nav.security` in de/en/ru; `account.json` loses `sessions.*` + `password.*`, gains `tabs.*`. The cancelled 0.2.11 API-token code was reverted to the pushed 0.2.10 state first (tarball restore, verified: VERSION 0.2.10, zero token references, file list identical to the 0.2.10 manifest, `bash -n` + `node --check` clean, frontend build green); the 0.2.11 number is reused because it was never published. |
| 2026-12-10 | 0.2.13 two-factor authentication (TOTP): optional per user, mandatory by policy (all users or per role) | Alex (2026-12-10): "optional pro nutzer aber ich möchte das man im gui einstellen kann das es auch pflicht ist für alle nutzer... oder zb pro rolle aktivierbar.." — plus TOTP via authenticator app, QR setup on the Security page, backup codes, CLI reset if the device is lost | TOTP (RFC 6238, SHA1, 30s, 6 digits, ±1 step window), dependency-free in `agent/lib/totp.js` (Node crypto HMAC); QR code with the existing `qrcode` frontend dependency (already used for client profiles), no new dependency. Secret stored AES-256-GCM-encrypted in `users.db` (`users.totp_secret`, format `totp-v1$<iv>$<ciphertext>$<tag>`), key file `<base>/totp-key` (32 random bytes, mode 600, created on first use, never overwritten; wrong-length file fails closed). Backup codes: 10 per user, 8 digits, SHA-256 hashes only (`totp_backup_codes`), one-time use, regeneratable (TOTP code only — a backup code cannot mint new ones). Setup is two-phase (pending secret in memory only, 10 min TTL; confirm with a valid code stores it and mints the codes, shown once). Login state machine: password OK + 2FA → `{ twofa_required: true, pending_token }` (200, no session), second step `POST /api/v1/auth/login/2fa`; password OK + policy requires 2FA + none set up → `{ twofa_setup_required: true, pending_token }`, forced setup with no skip (contract in `docs/AGENT.md`, so the Android app can implement the second step later). Policy `TWOFA_POLICY` / `TWOFA_REQUIRED_ROLES` in `installer.conf` (Settings → Security, superadmin, effective immediately, no restart); enforcement is Dual-Check — Express checks first, the agent re-checks authoritatively on every login. New canonical permission `two-factor:update` (27 total — the docs said 28, corrected in 0.2.16), held by every role with structural own-account scope. Failed TOTP codes share the failed-login limit (5 per username / 10 min → 429). Enabling/disabling 2FA revokes the user's OTHER sessions (current stays); a policy flip to required leaves existing sessions working until their next login. CLI recovery `wireguard user 2fa status <username>` / `wireguard user 2fa reset <username> --yes` (refuses without `--yes`). The settings keys live in THREE places that must stay in sync — `agent/lib/config.js` (KNOWN_KEYS + DEFAULTS), `agent/lib/settings.js` (EDITABLE + validation) and the Express mirror `web/server/lib/config.js` (KNOWN_KEYS + DEFAULTS, which `parseConfigFile` uses to filter `installer.conf` on every GET) plus `web/server/routes/settings.js` (PUBLIC_KEYS). Missing the Express mirror meant the GUI settings read-back silently dropped the policy (caught by `test_twofa_gui`). WHY encrypted: a database read (backup, stolen file) must not hand out the secrets — the same AES-256-GCM pattern as the other secrets in this project; WHY the agent re-checks the policy on every login: a policy change must bite immediately without an agent restart; WHY no forced re-auth on a policy flip: a running session must not be killed mid-work, the requirement bites at login where the forced setup has no skip; WHY disable needs password + code: disabling removes a security control, one factor must not be enough. |
| 2026-12-10 | 0.2.14 fix the 0.2.13 upgrade lockout: migrate users.db at agent startup + on user reads | Live incident on node1 (2026-12-10 ~23:26 CET, Alex locked out of the GUI): after updating to 0.2.13, GUI login failed with "Invalid username or password" on the correct password, and `wireguard user reset-password superadmin` failed with `Error: in prepare, no such column: totp_secret` — the running agent was 0.2.13 but users.db had no `totp_*` columns. Root cause: `migrateUsersSchema` only ran inside `ensureUsersDb`, which only write paths call, so an existing pre-0.2.13 database was never migrated and nothing ever healed it (the failed login never reached `recordLoginAt`). | The agent now runs the migration at startup (`agent/server.js`, before listening) and the user read paths (`getUser`, `getUserById`, `getUserByEmail`, `listUsers`, `countUsers`) migrate first via `ensureUsersDbOnce` — at most once per process, shared promise, so the per-request `getUserById` does not pay for a full ensure on every call; a failure clears the cache so the next caller retries. A failed startup migration is logged loudly and the agent still starts (health and non-user endpoints stay available); logins fail closed until the migration succeeds. The read-path net is a safety net for a failed/skipped startup migration, NOT a per-read migration: a database replaced under a running agent is not re-migrated until restart. Regression test `test_users_schema_upgrade` builds a 0.2.12 database (no `totp_*`, no `is_master`) and proves all three triggers (startup login, CLI read path, plain `getUser`); it fails on the 0.2.13 tree and passes on 0.2.14. WHY start anyway on migration failure instead of refusing to start: refusing would take the whole agent down (including health) and put systemd into a restart loop, while the failure is logged loudly, never silent, and logins fail closed; WHY the once-per-process cache: a full ensure is dozens of sqlite3 spawns and `getUserById` runs on every authenticated agent request. Same version (amendment, Alex 2026-12-10, phone screenshots of the live 0.2.13 2FA UI): the 2FA setup moved from the inline wizard into a 4-step modal (password verified server-side by setup/start before any secret exists; QR + masked manual key with reveal/copy; code confirm activates 2FA; backup codes with copy-all + .txt download + a required saved-checkbox gating Finish) and the policy dropdown shows readable labels instead of raw values — the server pending-setup state machine is unchanged, activation stays at confirm, so step 4 is a mandatory confirmation, not a second activation. |
| 2026-12-11 | 0.2.16 audit-log viewer + live console + pill tabs + language/theme model | Alex (2026-12-11): audit log as a GUI page (the data existed, only the viewer was missing) and a live tail of the services in the GUI, so the next crash is visible without journalctl; pill tabs instead of underline tabs; Account vs Settings language must be two different controls, and theme stored with the user data too. | Audit page `/audit` (superadmin, new canonical permission `audit:read` — the 28th; the list actually had 27 before it, the docs said 28 since 0.2.13): agent `GET /api/v1/audit` reads `audit.db` read-only via the sqlite3 CLI with server-side validated pagination/filters (action allowlist = the actions in the table, dates must parse, no SQL from raw input); the stored `client` column is shown as-is — the token fingerprint never enters the database. Live console: agent `GET /api/v1/logs/stream` spawns `journalctl -f` for `wireguard-gui` / `wireguard-agent` / `wg-quick@<iface>` (unit from `config.WG_IF`), ~100-line backlog, 25 s heartbeat, child killed on disconnect, lines sanitised (PrivateKey lines dropped, secret key=value pairs redacted); Express SSE proxy with the existing `server:logs` permission (no new permission); `EventSource` reconnects, Pause closes the stream and Resume replays the backlog; a reverse proxy must not buffer the endpoint (`proxy_buffering off`). Pill tabs: the shared `Tabs` component renders rounded-full buttons (active filled brand-500/white, inactive muted + hover), responsive — row with wrap on wide screens, stacked full-width below `sm`; same API and aria roles. Language/theme model, symmetric: USER language/theme stored in `users.db` (`language`/`theme` columns via the 0.2.14 migration pattern, `''` = app default), edited on Account > Appearance with "App-Sprache"/"App-Theme" options and user-scope hints; APP defaults `APP_LANGUAGE` (Settings > General) / `APP_THEME` (Settings > Appearance) in `installer.conf` via the settings API, app-wide hints; resolution user → app default → en/light; login page renders the app default from public `GET /api/branding` (now also returns `app_language`/`app_theme`); one-time adoption of legacy `wg-lang`/`wg-theme` localStorage values into the user record on first login when no server value exists — never overwriting a server value, never mirroring resolved values back (that would freeze "follow the app default"). `LanguageSwitcher` survives only as a temporary pre-login choice (`persist={false}`). WHY the stream reuses `server:logs`: the console shows the same journals the Logs tab already shows, so no new permission is needed; WHY the fingerprint is kept in streamed lines: it is a hash prefix, not a secret; WHY adoption never mirrors: mirroring would re-adopt on the next login and silently convert the app-default choice into a personal value. Tests: `test_audit_log` + `test_logstream` (agent + Express, incl. permission denial), `test_user_preferences` (migration, own-prefs round-trip, bad values rejected, APP_LANGUAGE/APP_THEME settings round-trip), `test_tabs_pills` + `test_audit_gui`/`test_console_gui` source-level GUI assertions; SSE streaming itself was NOT tested live (no systemd journal in the sandbox) — unit-tested argument construction + sanitising only. |


### Roadmap (later phases, not built in Phase 3)

Inspired by a review of wg-easy (https://github.com/wg-easy/wg-easy)
on 2026-12-09. Deliberately NOT copied: its Docker-only deployment
with `NET_ADMIN`/`SYS_MODULE`, its Nuxt/Vue stack, its AGPL licence,
and its IPv6/Amnezia complexity. This project stays host-native via
`install.sh`, Bash CLI first, Express.js + React later, MIT, lean.

- Client enable/disable (instead of only delete).
- Client expiry date (`expires_at`).
- Key rotation.
- One-time links for client onboarding.
