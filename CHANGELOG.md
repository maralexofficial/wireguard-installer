# Changelog

All notable changes to this project will be documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added — CI manual trigger

- `.github/workflows/ci.yml` now also runs on `workflow_dispatch`, so
  the test suite can be started manually from the Actions tab.
  (Not yet on GitHub: the file must be uploaded by the maintainer,
  the Muse GitHub App cannot write workflow files.)

### Fixed — CI permission denied (executable bits lost in snapshot push)

- `tests/run.sh` restores the executable bit on the entry points
  (`install.sh`, `uninstall.sh`, `bin/wg`, `scripts/migrate.sh`,
  itself, `tests/mocks/*`) at startup, so the suite also runs from
  a plain 0644 checkout as delivered by the GitHub snapshot push.
  The workflow now runs `bash tests/run.sh` instead of
  `tests/run.sh`, so it no longer depends on the bit at all.

### Fixed — install.sh root check ignored WG_SKIP_ROOT_CHECK

- The inline root check in `install.sh` exited 1 for any non-root
  user, even with `WG_SKIP_ROOT_CHECK=1` set — the escape hatch
  `lib/common.sh` already honours. GitHub Actions runs as a
  non-root user, so every installer test died at the first line
  (58 failures, all installer tests) while the same suite was
  green locally as root. The check now honours the variable, and
  the suite has a regression test that runs the dry-run install
  as UID 1000 with and without the variable.
- Follow-up: honouring the variable alone was not enough — the
  installer tests run with `WG_INSTALL_DRY_RUN=1` but never set
  `WG_SKIP_ROOT_CHECK`, so CI still failed with the same 58
  errors. A dry run changes nothing on the system (no apt, no
  sysctl, no systemd), so the root check now also skips in dry-run
  mode; a real install still requires root. The regression test
  covers the dry-run-without-skip case as well.
- Follow-up 2: the non-root simulation still showed 16 remote
  A/B failures — `migrate.sh` calls `require_root`, which only
  honours `WG_SKIP_ROOT_CHECK`, and the remote tests never set
  it. Those tests now export the variable (the same mocked-run
  declaration `setup_env` already makes for every other test).

### Fixed — install.sh existing-config guard + Address prefix

- `install.sh` no longer overwrites a WireGuard config that
  already has peers: if `<base>/wg0.conf` is non-empty and
  contains a `[Peer]` section, it stops before any prompt,
  package install or write. With a terminal it asks how to
  proceed: **A)** dry run first (recommended) — on success the
  migration runs for real and the installation (agent + GUI)
  continues automatically, no second question; **B)** migrate
  directly, after a warning and one literal `YES` confirmation,
  then continue automatically; **N)** abort (default). If the
  dry run fails, everything stops and nothing is changed.
  Without a terminal it aborts with exit 1 and prints the path
  of the downloaded repo (remote one-liner), so `migrate.sh`
  can be run from there by hand; the downloaded tree is kept on
  abort and cleaned up only after a complete run. In a local
  clone the abort just points at `scripts/migrate.sh`. The
  guard runs twice (before the prompts, from the env/default
  base, and after the base path was entered). A missing, empty
  or interface-only config still proceeds; an interface-only
  config keeps its `PrivateKey`. Live-test procedure in
  `docs/LIVE-TEST.md`.
- Fresh installs now write the server address with the CIDR
  prefix (`Address = 10.66.66.1/24`) instead of the wrong `/32`.

### Added — remote one-liner bootstrap for install.sh

- `install.sh` is its own bootstrap (same pattern as
  docker-watchdog): `curl -fsSL
  https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/install.sh
  | sudo bash` downloads the repo tarball
  (`WG_INSTALL_REF`, default `main`), extracts it to a temp
  directory and runs the installer from there. One tarball = one
  consistent snapshot; nothing is fetched per-file afterwards.
  Order: download → existing-config guard → prompts/apt/writes.
  `WG_INSTALL_ARCHIVE_URL` overrides the tarball URL (used by
  the tests with a local `file://` tarball). The one-liner only
  works once the repo is pushed to GitHub — the repo is still
  empty there.


### Changed — roles/permissions model rewritten (no migration)

- The agent now checks **permissions, never roles**: roles are
  only bundles of permissions. `users.db` has new `roles` and
  `role_permissions` tables, resolved fresh on every request;
  the identity token carries only the user id. `superadmin` is
  not a code special-case: it is the role holding the wildcard
  permission `*`. Roles are data — `wg user create-role <role>
  --permissions <p1,p2,...>` registers a new role and
  `wg user list-roles` lists them; no agent code change is
  needed for a new role. No migration: there is no productive
  installation yet, so the schema was rewritten directly (old
  roles `admin`/`viewer` are gone, the users table has `email`
  and `display_name` from the start).
- New standard roles (only four by default): `user` (`auth:login`,
  `dashboard:read`, `account:read`, `profile:update`, `email:update`,
  `password:update` — own account only), `manager` (everything
  `user` has, plus `users:read/create/update/delete/reset-password`
  and `clients:read/create/delete/export`), `developer` (everything
  `user` has, plus `server:read/start/stop/restart/logs/sync/doctor`
  — server only), `superadmin` (`*`).
- Granular permissions (25, canonical list in `docs/SECURITY.md`):
  `auth:login`, `dashboard:read`, `account:read`, `profile:update`,
  `email:update`, `password:update`, `users:read`, `users:create`,
  `users:update`, `users:delete`, `users:reset-password`,
  `clients:read`, `clients:create`, `clients:delete`, `clients:export`,
  `server:read`, `server:start`, `server:stop`, `server:restart`,
  `server:logs`, `server:sync`, `server:doctor`, `settings:read`,
  `settings:write`. Every agent route declares the one permission
  it needs (map in `agent/lib/router.js`); every Express route
  checks the same permission before calling the agent (UX only —
  the agent decides). `clients:export` is now its own permission
  (was `clients:read`); server start/stop/restart are split
  (`server:start`/`server:stop`/`server:restart`); `server:sync`
  moved from `settings:write` to `server:sync`; the settings page
  stays superadmin-only via `settings:read`/`settings:write`.
- Users now have an optional `email` field (unique when set,
  validated format) and a `display_name`. New account endpoints
  `GET /api/v1/account`, `PATCH /api/v1/account/profile`,
  `PATCH /api/v1/account/email` — own account only, enforced by
  the agent (a user can never read/update another user's account).
  New `GET /api/v1/dashboard` (`dashboard:read`) summary so a
  plain `user` can see the dashboard without `clients:read` /
  `server:read`. New GUI page `/account` (profile, e-mail,
  password change); `/users` is now manager + superadmin and
  shows/changes e-mail. Peers and users stay strictly separate:
  creating a peer creates no login (tested).
- CLI: `wg user create --role` accepts only
  `superadmin`/`developer`/`manager`/`user`; new `wg user
  set-email <username> <email>` (empty string clears the e-mail),
  `wg user create-role <role> --permissions ...` and
  `wg user list-roles`; `wg user create` accepts `--email` /
  `--display-name`; `wg user list` shows an EMAIL column.

### Changed — e-mail is required for every user + SMTP via GUI (no migration)

- `users.email` is now NOT NULL + unique (case-insensitive,
  stored lower-cased). Every creation path requires a valid
  e-mail: `wg user create --email` (missing `--email` prints
  usage and fails), `POST /api/v1/users` and the GUI `/users`
  form. An empty e-mail is rejected everywhere — an address can
  never be cleared. Duplicates are rejected ignoring case.
  `wg user set-email` with an empty string now fails instead of
  clearing. No migration: there is no productive installation
  yet, so the schema was rewritten directly (same rule as the
  roles rewrite).
- Initial superadmin is the one documented exception: fixed
  example data username `superadmin`, password `superadmin`,
  e-mail `superadmin@local` (placeholder, not a real address),
  created by `ensure-superadmin` on first GUI activation. The
  credentials are documented in the README, `docs/GUI.md` and
  `docs/SECURITY.md`, and printed once in the agent/GUI log at
  the first GUI start (marker file
  `<base>/.initial-superadmin-notice`, never repeated).
- First-login change page (`/change-password`, no modal): shown
  once, after the first login with the example credentials,
  until BOTH the password and the e-mail (away from
  `superadmin@local`) are changed — the gate now blocks while
  `must_change_password=1` OR the e-mail is still
  `superadmin@local`. The page has a "Skip" button; skipping
  needs an explicit confirmation (warning dialog) and is
  audit-logged as `first-login-skipped` — after a confirmed skip
  the page never comes back and the initial password stays
  deliberately active. New agent endpoint
  `POST /api/v1/auth/skip-first-login` (`password:update`) and
  Express `POST /api/auth/skip-first-login` (re-issues the
  session with the cleared gate). Changing your e-mail
  (`PATCH /api/account/email` and `PATCH /api/users/:username`
  for your own account) now also re-issues the session cookie
  with the new address — the old cookie kept the previous
  e-mail and the gate kept blocking (found by the test suite).
- SMTP settings via the GUI (superadmin, `settings:write`,
  agent-side like all other settings): `SMTP_HOST`,
  `SMTP_PORT` (default 587), `SMTP_USER`, `SMTP_FROM`,
  `SMTP_SECURE` (`none`/`STARTTLS`/`TLS`). Validated (host
  format, port range, from-address format); invalid values are
  rejected and the running config is not broken (atomic save
  with backup). The SMTP password is a secret: it lives in the
  separate file `<base>/smtp-password` (mode 600, same pattern
  as the agent token / identity secret), never in
  `installer.conf`, never in any API response or log. New agent
  endpoints `GET /api/v1/settings/smtp`,
  `POST /api/v1/settings/smtp-password` and
  `POST /api/v1/settings/test-email` (superadmin, confirm,
  rate-limited 5/10 min, audit-logged; sends a test mail to the
  superadmin's own e-mail).
- Forgot password by e-mail: when SMTP is configured,
  `POST /api/v1/auth/forgot-password-request {email}` sends the
  same one-time, 1-hour, single-use reset token as the CLI flow
  (no second token type) and always answers the same generic
  response for known and unknown addresses — no user
  enumeration. When SMTP is not configured, the GUI says so and
  falls back to the CLI-token path (`wg user reset-password`).
  New Express endpoints `POST /api/auth/forgot-password-request`
  and `GET /api/auth/smtp-configured`; `/forgot-password` now
  offers both paths. New stdlib-only SMTP client
  (`agent/lib/mail.js`, `net` + `tls`: EHLO, STARTTLS, AUTH
  LOGIN, MAIL FROM/RCPT TO/DATA/QUIT).

### Added

- GUI user management page (`/users`, manager + superadmin): list
  users (username, role, e-mail, created, must-change-password
  flag, last login), create (generated password shown once),
  change role and e-mail, delete (confirm; never yourself, never
  the last superadmin) and reset password (one-time token via the
  same agent flow as `wg user reset-password`, shown once).
  Sidebar link visible only to roles with `users:read`; other
  roles get a 403 page. All actions go Express → agent with the
  Dual-Check and are audit-logged. `wg user set-role` added to
  the CLI as the fallback; `wg user list` now shows the last
  login and e-mail.
- GUI settings are editable (`/settings`, superadmin only):
  `APP_TITLE`, `APP_URL`, `TRUST_PROXY`, `IP_FORWARDING`,
  `ENDPOINT`, `CLIENT_DNS`, `GUI_BIND`, `GUI_PORT`, `AGENT_PORT`.
  The agent validates every value, writes `installer.conf`
  atomically (backup first), applies IP forwarding live
  (`sysctl` + `sysctl.d` file + NAT rules in `wg0.conf`, same
  path as `install.sh`), and reports what needs a restart
  (GUI backend / agent / WireGuard interface). A confirmed
  "Apply restart" button schedules `systemctl restart
  wireguard-gui wireguard-agent`. `AGENT_BIND` stays localhost
  (locked in the GUI), `BASE`/`STORAGE_MODE` stay server-side
  operations.
- GUI languages (i18n, react-i18next + i18next): German
  (default), English (fallback) and Russian, in
  `web/frontend/src/locales/<lang>/<namespace>.json`, lazy-loaded
  per language and namespace, switchable in the header and
  persisted in `localStorage`. All user-visible strings come
  from the locale files; `tests/i18n-check.js` fails the suite
  on a de/en key mismatch.

- `scripts/migrate.sh`: migrate a v1 installation (original
  monolithic script) to the Phase 1 layout. Detects server IP,
  network CIDR and listen port from the existing `wg0.conf`,
  preserves the server private key, creates `installer.conf`
  and per-client `tunnel-ip` files, generates missing export
  profiles, and optionally imports clients into SQLite (with
  the same activation check and file fallback as `install.sh`).
  Hand-made peers (plain `# Name` comments, no `# Client:`
  markers) are recognised via their client directory; peers
  without a directory stay unmanaged unless adopted with
  `--adopt <ip>=<name>`. Full backup before any write, no
  WireGuard restart by default (`--restart` only), `--dry-run` /
  `--check`, idempotent (second run reports "already migrated").
- SQLite `clients.private_key` is now nullable, for adopted
  device-held clients (no key pair is invented for them);
  `sqlite_init` migrates an existing Phase 1 database with a
  `NOT NULL` column. Export profiles for such clients are
  templates (`# PrivateKey = <device private key>`).
- Per-client `allowed-ips` files preserve extra `AllowedIPs`
  from a v1 client profile (e.g. `192.168.99.1/32`) through
  export generation.
- **Phase 2 — privileged agent** (`agent/`, Node.js stdlib only, zero
  dependencies): the only component that performs privileged
  WireGuard operations, calling the existing `wg` CLI — it never
  re-implements client add/revoke/config generation. API (local
  only, `127.0.0.1:51822`): `GET /health`, `GET/POST/DELETE
  /api/v1/clients`, `GET /api/v1/clients/:name/export`,
  `GET /api/v1/server/status|show`, `POST
  /api/v1/server/start|stop|restart`, `GET /api/v1/logs`,
  `POST /api/v1/sync`, `GET /api/v1/doctor`, `GET/POST/DELETE
  /api/v1/users`, `POST /api/v1/auth/login|change-password|
  reset-password`. Every response is JSON, never HTML.
- **Agent always installed, runs only with the GUI:** `install.sh`
  always installs the agent files and the systemd unit, and asks
  "Use the web GUI? [y/N]" (default no, stored as
  `GUI_ENABLED=yes/no`). GUI off → service installed but disabled
  and stopped; GUI on → enabled and started. `wg gui on|off|status`
  toggles afterwards; `wg agent
  status|start|stop|restart|token-create|token-rotate|
  identity-secret-rotate` manages the agent and its credentials.
- **Dual-Check authorisation** (Alex's decision, 2026-12-09, same
  principle as docker-watchdog): Express checks first (UX, early
  403); the agent checks authoritatively. The agent gets no
  boolean — it gets a signed user identity (short-lived HMAC
  token, shared secret in `<base>/agent-identity-secret`, mode
  600), verifies the signature itself, then loads the user and
  permissions from `users.db` and checks the permission for
  exactly that action. Forged flags, wrong roles and expired or
  revoked identities are rejected with 403 + audit log.
- **Permission system foundation:** roles `superadmin` / `admin` /
  `viewer` and permissions (`clients:read/create/delete`,
  `server:read/restart`, `logs:read`, `users:manage`,
  `settings:read/write`) in the separate `<base>/users.db`.
  Peers and users are strictly separate. No self-registration;
  users only via `wg user create|list|reset-password|delete`
  (root, GUI on) or the API with `users:manage`. Passwords hashed
  with scrypt; initial superadmin `superadmin` / `superadmin`
  with `must_change_password=1`; forgot-password via one-time
  CLI reset token (no e-mail).
- `wg list --json`, `wg add [name] [--public-key <key>]`,
  `wg server show --json` (JSON output for the agent).
- Agent tests in `tests/run.sh`: `node --check`, mocked
  `journalctl`, systemctl service-state tracking, installer
  dry-run for GUI on/off, `wg gui on/off` toggling, and the agent
  API end to end (401/403/404/405, forged booleans/signatures,
  expired identities, claimed-role rejection, must-change
  gate, password-change revocation, reset-token single use,
  token rotation, missing identity secret failing closed,
  private keys never in responses or logs).
- **Phase 3 — web GUI** (`web/server/` Express backend,
  `web/frontend/` React 19 + TypeScript + Vite + Tailwind v4
  app on a trimmed TailAdmin React template — only the UI
  components actually used were vendored, see
  `web/frontend/src/components/ui/README.md`). Pages: login,
  forgot-password, forced first-login password change,
  dashboard, clients (+ add/revoke/export, search, pagination),
  client detail (+ profile export, QR code, download), server
  (details, start/stop/restart, sync, logs, doctor), settings
  (read-only config, agent health, user management for
  superadmin). Mobile-first: tables stay tables on phones,
  horizontally scrollable, verified at 390px with a real
  browser login. The backend runs unprivileged as
  `wireguard-gui`, talks to the agent only, and serves the
  frontend build itself. `wg web status|start|stop|restart`
  manages the backend; `wg gui on/off` starts/stops agent and
  backend together.
- **Session revocation** (`<base>/express-session-revocations.json`):
  logout revokes that session, password change/reset revokes
  every session of the user — a self-contained session cookie
  alone can no longer outlive a password change.
- The agent token is now also stored in `<base>/agent-token`
  (mode 600) when created/rotated, so the Express backend can
  authenticate to the agent; the hash file is unchanged. Group
  `wireguard-gui` gets read access (640) to the token and the
  identity secret at install / `wg gui on` time.
- `GUI_BIND` / `GUI_PORT` settings (default `127.0.0.1:51823`)
  for the Express backend.

### Changed

- Migration preserves all `AllowedIPs` verbatim, including the
  extra `10.255.250.1/32` in the Samsung S22 client (stored
  profile, `allowed-ips` file and export profile). Migration
  migrates everything as-is and never removes anything; Alex
  deletes the dead `10.255.250.1/32` entry himself as a separate
  manual step.
- `file_client_add` no longer creates an empty `private.key`
  for a device-held client; `wg migrate-to-sqlite` no longer
  skips a client only because its private key is missing.

## [0.1.0] - 2026-12-09

### Added

- Interactive `install.sh`: interface, private network CIDR, server IP,
  listen port, endpoint, client DNS, IP forwarding, base install path
  (default `/etc/wireguard`) and storage mode (file or SQLite).
- Modular `wg` CLI: `clients`, `list`, `add`, `revoke`, `export`, `status`,
  `server start|stop|restart|status|show`, `doctor`, `sync`, `--help`,
  `--version`, interactive menu.
- File storage backend (default) and optional SQLite storage backend.
  In SQLite mode the database is the source of truth for the CLI and
  `wg0.conf` plus client profiles are generated from it.
- `wg doctor` and `wg sync` regenerate `wg0.conf` from the current storage.
- Storage migration helpers: file to SQLite import, SQLite to file export,
  both with a backup taken first.
- Backup of `wg0.conf` before every change, file locking, config
  validation with `wg-quick strip` before applying.
- Documentation: README, `docs/ARCHITECTURE.md`, `docs/CONFIGURATION.md`,
  `docs/SECURITY.md`, `docs/CLI.md`, `docs/STORAGE.md`.
- Test suite `tests/run.sh` with mocked `wg` / `wg-quick` / `systemctl`.

### Fixed

- Duplicate `rm -rf "$dir"` in the original `add_client` failure path
  (now a single rollback path).
