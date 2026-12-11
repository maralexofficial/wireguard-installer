# Security

## Model

- The CLI runs as root and only as root. `umask 077` is set in every
  entry point.
- Keys and server configuration are mode 600; client, export and
  backup directories are mode 700.
- Configuration is data (`key=value`), parsed and never sourced or
  executed. Only known keys are accepted.
- No host, IP, endpoint, password or key is hardcoded in the code.
  Documentation and tests use example values only.

## Input validation

- Client names: 1–32 characters, letters, digits, hyphen, underscore.
- IPs, CIDR, ports and endpoints are validated before use.
- Public keys are validated with a regex (44 base64 characters) before
  being passed to `wg set`.
- Private keys are generated with `wg genkey`, never printed, never
  logged, and never passed on a command line in a way that shows up
  in process listings beyond the generating process itself.

## Change safety

- A lock file (`/run/lock/wg-client-manager.lock`) serialises all CLI
  invocations, so two concurrent runs cannot corrupt the config.
- `wg0.conf` is backed up with a timestamp before every change.
- A regenerated config is validated with `wg-quick strip` in a temp
  directory before it is installed or applied. A failed validation
  leaves the old config untouched and rolls the storage change back.
- Revoking a client and deleting the base directory on uninstall both
  require typing `YES` explicitly.

## SQLite (users.db and audit.db only)

SQLite is used only where the GUI needs it — never for WireGuard
clients. File storage (`wg0.conf` + `<base>/clients/`) is the
only client storage.

- `users.db` holds GUI users, roles and permissions; `audit.db`
  holds the audit log (`audit_log` table). The two databases stay
  separate; the audit log is NOT a plain file log.
- **Audit-log viewer (0.2.16):** `GET /api/v1/audit` reads
  `audit.db` read-only (`audit:read`, superadmin only) and the
  `/audit` page shows the stored `client` column as-is. The
  `client` column never contains token material — the token
  fingerprint (5th argument of `audit()`) only ever goes to the
  agent's stderr line, never into the database.
- **Live console streaming (0.2.16):** `GET /api/v1/logs/stream`
  (`server:logs`, same permission as the Server Logs tab) pipes
  `journalctl -f` output as SSE. Every streamed line is
  sanitised by the agent before it leaves the process: lines
  containing `PrivateKey` are dropped, and
  `password|passwd|secret|token|privatekey` key=value pairs are
  redacted to `key=***`. The `actor=` fingerprint is a hash
  prefix, not a secret, and is kept. The journalctl child is
  killed on client disconnect, so a stream never outlives its
  viewer; a reverse proxy must not buffer the endpoint
  (`proxy_buffering off`).
- Both files are mode 600. `users.db` holds scrypt password
  hashes (never plaintext) — treat it like a credential store.
  Back up both only to trusted storage.
- Both are accessed only via the `sqlite3` CLI (the agent and
  the CLI never link a SQLite library). The `sqlite3` binary is
  required when the GUI is used; the installer installs it
  together with the GUI.
- SQLite input is escaped (`sql_escape`) and built from validated
  values only; user names cannot break out of a query.
- **Schema migration (0.2.5, fixed 0.2.14):** `ensureUsersDb` runs
  `migrateUsersSchema`: missing columns are added
  with `ALTER TABLE ... ADD COLUMN` (idempotent, safe on fresh
  and old databases) and backfilled. The first column managed
  this way is `is_master` — see "Master user" below. Before
  0.2.5 there was no migration at all (`CREATE TABLE IF NOT
  EXISTS` only), so a database created by 0.1.0 would silently
  keep the old schema. Future columns go in the same place —
  never drop or rewrite data. The per-user `language` / `theme`
  columns (0.2.16) were added this way: display preferences
  only, no secrets, validated against allowlists (`''`/de/en/ru
  and `''`/light/dark/auto) before they are stored. **The migration runs at agent
  startup and on every user read** (0.2.14): before 0.2.14 it
  ran only on write paths, so after the 0.2.13 upgrade every
  login failed with `no such column: totp_secret` and nothing
  ever healed it (live lockout on node1, 2026-12-10). The agent
  now migrates before serving logins; a failed startup
  migration is logged loudly while user reads retry it.

## The privileged agent (Phase 2)

The agent (`agent/`, Node.js stdlib only) is the ONLY component
that performs privileged WireGuard operations, and it does so only
through the existing `wg` CLI — it never re-implements client
add/revoke/config generation, and never touches `wg0.conf`
directly. It is the broker of this project, same model as
docker-watchdog: a tiny privileged component with a narrow
allowlist, while the GUI backend (Express, Phase 3) runs
unprivileged. See `docs/AGENT.md` for the full reference.

- **Always installed, runs only with the GUI.** `install.sh`
  always installs the agent files and the systemd unit. With the
  GUI off the service is disabled and stopped; with the GUI on it
  is enabled and started. `wireguard gui on|off` toggles it afterwards.
- **Local only.** Binds to `127.0.0.1:51822` by default (never
  `51820`, the WireGuard UDP port, and never `51821`). No public
  exposure.
- **Runs as root only because it must.** It calls `wg`,
  `wg-quick` and `systemctl`. The unit hardens what it can
  (`NoNewPrivileges`, `PrivateTmp`, `ProtectHome`). The CLI works
  without the agent; the agent is only the bridge for the GUI.
- **Agent token.** Every `/api/v1/*` route needs
  `Authorization: Bearer <token>`. The token is stored ONLY as a
  SHA-256 hash in `<base>/agent-token.hash` (mode 600) and shown in
  full only once at creation/rotation (`wireguard agent token-create` /
  `token-rotate`). Missing/wrong token → 401, no action taken.
  Token creation/rotation is a local root CLI command, never an
  API call.
- **Allowlist only.** The agent accepts only the routes in
  `docs/AGENT.md`. No arbitrary shell, no arbitrary file
  read/write, no arbitrary `wg`/`systemctl` arguments. All
  processes are spawned with `execFile` and an explicit argv
  array — never a shell. All inputs are validated at the boundary
  (name `^[a-zA-Z0-9_-]{1,32}$`, public key
  `^[A-Za-z0-9+/]{43}=$`, confirm `YES` for revoke/restart/export).
- **Fail-closed.** Missing token file, missing identity secret,
  missing config, or a failed CLI/sync call → the agent refuses
  and leaves WireGuard untouched. Never a fallback around the
  agent.
- **Private keys are never logged** and never returned in JSON
  except in the one-time export download (valid token + identity +
  `?confirm=YES`).

## Dual-Check (permission enforcement)

Decided by Alex (2026-12-09), same principle as docker-watchdog:
Express checks first (login/session, role, permission — for UX and
an early 403), and **the agent checks authoritatively**.

The agent gets **no boolean** from Express. It gets a signed user
identity — a short-lived token (15 min) that Express signs with a
shared secret (HMAC-SHA256, `<base>/agent-identity-secret`, mode
600). The agent verifies the signature itself, then loads the user
and their permissions from `users.db` and checks the permission
for exactly this action. A forged `allowed: true` flag or a
`role: "superadmin"` claim in the token changes nothing: the
database decides, a uid that does not exist is rejected, and a
role mismatch is audit-logged. Tokens expire after 15 minutes, and
a password change invalidates every token issued before it. No
direct agent call without a signed identity is accepted, except
`/health` and the login/reset entry points; internal CLI admin
commands as root are separate and never go through HTTP.

Known limitation, documented not hidden: whoever holds the
signing secret can impersonate any *existing* user (the HMAC only
proves the token came from a secret holder). They cannot invent
permissions — the agent re-loads role and permissions from its own
database on every request — and the audit log records the uid for
every action. Keep the secret with Express only, mode 600, and
rotate it (`wireguard agent identity-secret-rotate`) if Express is ever
compromised.

## Users and permissions

- Peers and users are strictly separate: peers live in the client
  registry, users in the separate `<base>/users.db` (mode 600).
  Creating a peer never creates a login.
- **The agent checks PERMISSIONS, never roles.** Roles are only
  bundles of permissions: a role is a name in the `roles` table
  plus rows in `role_permissions` (both in `users.db`). The agent
  resolves user → role → permissions fresh from the database on
  every request; a role change — or a brand-new role added as
  data (`wireguard user create-role`) — never needs an agent code
  change. The single check is `hasPermission()` in
  `agent/lib/permissions.js`.
- Canonical permissions (28, same list in `docs/AGENT.md` and
  `agent/lib/permissions.js` — no synonyms):
  `auth:login`, `dashboard:read`, `account:read`, `profile:update`,
  `email:update`, `password:update`, `two-factor:update`,
  `users:read`, `users:create`,
  `users:update`, `users:delete`, `users:reset-password`,
  `clients:read`, `clients:create`, `clients:delete`,
  `clients:export`, `server:read`, `server:start`, `server:stop`,
  `server:restart`, `server:logs`, `server:sync`, `server:doctor`,
  `settings:read`, `settings:write`, `sessions:read`,
  `sessions:revoke`, `audit:read` (0.2.16 — the list actually
  had 27 before it; the docs said 28 since 0.2.13, which was
  wrong: `two-factor:update` was the 27th, not the 28th).
  `audit:read` guards the audit-log viewer (`GET /api/v1/audit`,
  superadmin only) and is listed explicitly in the superadmin
  role map, even though superadmin has `*` anyway.
- Standard roles (the only four seeded by default):
  `user` (log in, see the dashboard, manage only their own
  account), `manager` (everything `user` has, plus `users:*` and
  `clients:*` — no server, no settings), `developer` (everything
  `user` has, plus `server:*` — ONLY the server, no clients, no
  users, no settings), `superadmin` (wildcard permission `*`:
  everything, including permissions invented later — it is a
  permission, not a code special-case).
- Ownership: a `user` may read and change ONLY their own account
  (profile, e-mail, password). The account routes act on the
  signed identity user only — there is no way to address
  another user's account through them. Changing someone else's
  account needs `users:update` (manager/superadmin). The same
  structural scope applies to GUI sessions (`sessions:read` /
  `sessions:revoke`, 0.2.10): a user lists and revokes only
  their own sessions; anyone else's needs `users:read` on top
  (manager, superadmin). See `docs/GUI.md`, "GUI sessions". And
  to two-factor authentication (`two-factor:update`, 0.2.13):
  every role holds it, but a user sets up, disables or
  regenerates backup codes only for their OWN account — the
  agent resolves the identity user from the signed identity and
  ignores any other username in the request.
- **E-mail is required for every user.** `users.email` is NOT
  NULL + unique, case-insensitive (stored lower-cased). Every
  creation path — `wireguard user create` and `/users` — requires a
  valid e-mail; an empty e-mail is rejected and an existing
  address can never be cleared. The e-mail is contact data AND
  the destination for password-reset mails (see below).
- No self-registration in the GUI. New users only via the CLI
  (`wireguard user create <username> --role <role> --email <mail>`,
  root only, only when `GUI_ENABLED=yes`) or via the GUI
  (`/users`, manager/superadmin) — both write the same
  `users.db` with the same guards. New roles are data too:
  `wireguard user create-role <role> --permissions <p1,p2,...>`
  registers a role; the agent enforces its permissions from the
  database immediately.
- **Initial superadmin (random password, shown once):**
  username `superadmin`, e-mail `superadmin@local`, and a
  RANDOM initial password. The password is generated with the
  CSPRNG (`crypto.randomBytes(12).toString('base64url')` —
  16 characters from a safe alphabet: letters, digits, `-`,
  `_`) in `ensureSuperadmin` (`agent/lib/users.js`), hashed
  with scrypt into `users.db`, and returned to the caller —
  the CLI prints it once, and the installer shows it once in
  its final summary. It is never written to a log, the
  journal, the audit log or any file. Only when NO users exist
  yet — an existing superadmin is never regenerated, never
  overwritten, never touched (existing installs and
  `update.sh` are unaffected). The account is created on
  first GUI activation with `must_change_password=1`. There is
  no forced change anymore (0.2.11): the user logs in normally
  and the dashboard warns until the password and the e-mail
  are changed. The agent logs a reminder once at the first GUI
  start (no password in the log) and never again.
- **Master user (0.2.5, "quasi masteruser", Alex 2026-12-10):**
  there is exactly ONE superadmin — the initial superadmin,
  marked by `is_master INTEGER NOT NULL DEFAULT 0` on `users`,
  NOT by id (the id is 1, AUTOINCREMENT, never 0) and NOT by
  username (the username is renamable). The master cannot be
  deleted by anyone — not by another superadmin, not by a
  manager, not by himself (self-delete is refused separately
  too). His role cannot be changed by anyone. No second
  superadmin can be created — neither by `wireguard user
  create --role superadmin` nor by `wireguard user set-role
  ... --role superadmin` nor through the GUI. Other admins
  cannot change the master's profile (username, e-mail,
  display name) through `/users`; the master himself can
  still change his own password, username and e-mail through
  his own account routes. These are DATA rules in
  `agent/lib/users.js` — not GUI permissions — so the CLI
  enforces them exactly like the agent API (the CLI runs as
  root and bypasses GUI permissions by design, but it cannot
  bypass a data rule). Existing databases get the column and
  the backfill from `migrateUsersSchema` (see "SQLite" above):
  if several superadmin rows somehow exist, the oldest (lowest
  id) becomes the master; the others stay superadmin but are
  not master. The `/users` page shows a "Master" badge and
  disables edit/delete for the master row.
- Passwords are hashed with scrypt (Node stdlib); never stored or
  logged in plaintext. Minimum length 8. Login is rate-limited
  (5 failures / 10 min / username → 429).
- User management actions are audit-logged by the agent
  (`user-create`, `user-role-change`, `user-delete`,
  `user-reset-token`) with the acting user — never with a
  password or token. The user list API never returns password
  hashes or reset-token hashes.
- The agent stamps `last_login_at` on every successful login.
  It is display data only, never used for authorisation.
- Forgot password, two paths, one token mechanism. The CLI path:
  `wireguard user reset-password <username>` prints a one-time token
  (valid 1 hour, single use); the token is handed out of band.
  A superadmin can issue the same token from the GUI (`/users` →
  "Reset password"); it is the same `createResetToken` flow and
  the same consuming endpoint — no second reset mechanism
  exists. The token is returned once and never logged (the audit
  entry records only who issued it, for whom). The e-mail path:
  when SMTP is configured, the user enters their e-mail on
  `/forgot-password` and the backend sends the same one-time
  token by e-mail. **No user enumeration:** the response is the
  same generic message whether the address belongs to a user or
  not, and no token is created and no mail is sent for an unknown
  address. The forgot-password request is rate-limited (5 per
  address per 10 minutes → 429).
- **SMTP secret handling.** The SMTP password is a secret and is
  treated like the agent token: it lives in its own file
  `<base>/smtp-password` (mode 600), never in `installer.conf`,
  never in a settings API response (the API returns only
  `password_set`), never in any log, and never in a backup of
  `installer.conf`. The SMTP host/port/user/from/TLS mode are
  ordinary settings (validated: host format, port 1–65535,
  from-address format, TLS mode `none`/`STARTTLS`/`TLS`) and
  are saved atomically with a backup like all other settings.
  The "Send test e-mail" action is superadmin-only
  (`settings:write`), needs a confirm, is rate-limited (5 per
  10 minutes per user → 429) and audit-logged; it reports the
  real SMTP error on failure, without leaking credentials.

## Two-factor authentication (0.2.13)

- **TOTP (RFC 6238).** SHA1, 30-second step, 6 digits, ±1 step
  window for clock skew. Dependency-free in `agent/lib/totp.js`
  (Node `crypto` HMAC, timing-safe compare). The QR code is
  rendered by the frontend with the existing `qrcode` dependency
  (already used for client profiles) — no new dependency.
- **Secret storage — encrypted, not plaintext.** The TOTP secret
  is stored AES-256-GCM-encrypted in `users.db`
  (`users.totp_secret`, format
  `totp-v1$<iv hex>$<ciphertext hex>$<tag hex>`), beside
  `totp_enabled` and `totp_enabled_at`. The key is a 32-byte
  random file `<base>/totp-key` (mode 600), created on first
  use and never overwritten — a wrong-length key file fails
  closed (decryption returns null, verification fails) instead
  of orphaning the secrets. The same AES-256-GCM pattern as the
  other secrets in this project (the agent token and the SMTP
  password live in their own mode-600 files, never in
  `installer.conf`). Backup codes are 10 per user, 8 digits,
  displayed `XXXX-XXXX`, stored only as SHA-256 hashes in
  `users.db` (`totp_backup_codes`), one-time use — consumed
  (deleted) on use; regenerating replaces all of them.
- **Setup is two-phase.** `setup/start` generates a fresh secret
  and keeps it as a pending setup in memory only (10-minute
  TTL, one per username, never persisted, never in the
  database); only `setup/confirm` with a valid code encrypts
  and stores it, sets `totp_enabled` and mints the backup
  codes. An unconfirmed secret simply expires. The `otpauth://`
  URL carries the app title (issuer) and the username. Since
  0.2.14 `setup/start` also requires the current password in
  the request body (verified server-side — missing → 400,
  wrong → 401); the stepped setup modal asks for it in step 1
  before any secret exists, so a stolen session alone cannot
  enrol a second factor.
- **Setup UI is a stepped modal (0.2.14).** The Security tab
  opens a 4-step modal (like the password-change modal):
  1. current password, 2. QR code + manual key (masked by
  default, reveal toggle + copy button), 3. 6-digit code,
  4. backup codes with copy-all + .txt download and a
  required "I saved the backup codes" checkbox gating
  Finish. 2FA is activated at step 3 (confirm) — step 4 is
  the mandatory backup-code confirmation; closing the modal
  after step 3 leaves 2FA active (the codes were shown and
  can be regenerated). The login forced setup keeps the
  inline wizard (no password step — the pending login token
  proves the password was just verified). The policy
  dropdown in Settings → Security shows readable labels
  ("Freiwillig (pro Benutzer)" / "Pflicht für alle Benutzer"
  / "Pflicht pro Rolle"), the stored values stay the raw
  `optional` / `required-all` / `required-roles`.
- **Never logged.** Secrets, TOTP codes and backup codes are
  never written to any log, the journal or the audit log —
  audit events are only `two-factor-enabled`,
  `two-factor-disabled` and `two-factor-backup-codes` (who and
  when, no values). The secret is never returned by any API
  after setup, and the backup codes only once, at mint time.
- **Login state machine.** Password OK + 2FA enabled → the
  login is NOT complete; the agent answers
  `{ twofa_required: true, pending_token }` (200, no session)
  and the second step (`POST /api/v1/auth/login/2fa`) verifies
  the TOTP code — or a backup code, consumed on use. Password
  OK + policy requires 2FA + none set up → the agent answers
  `{ twofa_setup_required: true, pending_token }` and the login
  forces the setup before entering the GUI (no skip). The
  pending token is a random 32-byte token, single use, 5-minute
  TTL, in memory only; a login only counts (`last_login_at`)
  once the second step or the forced setup succeeds. The full
  contract for clients (including the Android app) is in
  `docs/AGENT.md`, "Two-factor authentication". If 2FA was
  disabled between the two steps, the second step fails closed
  (403).
- **Policy.** `TWOFA_POLICY` / `TWOFA_REQUIRED_ROLES` in
  `installer.conf` (superadmin, Settings → Security, effective
  immediately, no restart): `optional` (default — per-user,
  existing behaviour unchanged), `required-all`, or
  `required-roles`. Enforcement is Dual-Check: Express checks
  first (UX/early response), the agent re-checks
  authoritatively on every login — Express alone never decides.
- **Rate limiting.** Failed TOTP codes share the failed-login
  limit: 5 per username per 10 minutes → 429. No unlimited
  guessing — 6 digits is 1,000,000 combinations, and 5 tries
  per 10 minutes makes brute force useless.
- **Sessions.** Enabling or disabling 2FA revokes the user's
  OTHER sessions — they must log in again (with the new second
  factor); the session that changed the setting keeps working.
  When the policy flips to required, existing sessions keep
  working until their next login — no forced re-auth (the user
  cannot be locked out of a running session; the requirement
  bites at login, where the forced setup has no skip).
- **Recovery (lost authenticator device).** A superadmin resets
  2FA from the CLI: `wireguard user 2fa reset <username>
  --yes` — explicit `--yes` required, because it removes a
  security control; without it the command refuses. `wireguard
  user 2fa status <username>` shows whether 2FA is enabled and
  whether the policy requires it. There is no GUI recovery —
  deliberately: a logged-in attacker who stole a session must
  not be able to disable 2FA without the password AND a code.
  Disabling from the GUI needs both factors for the same
  reason. Backup codes are the user's own emergency path.

## GUI settings (editable)

- Settings are written only by the privileged agent, never by
  Express (unprivileged) and never by the browser. Every write
  needs `settings:write` (superadmin only) on both sides of the
  Dual-Check and is audit-logged with old→new values — no
  secrets are among the editable settings, and none are logged.
- Every value is validated before it is written (URL format,
  port ranges, `yes`/`no`, bind address restricted to localhost
  or private IPs). Unknown or non-editable keys are rejected
  (400). The file is written atomically (temp file + rename,
  backup first) and parsed as data, never executed — a crafted
  value is stored verbatim and can never become code or a path
  (e.g. a title containing `../` is just a title). The rewrite
  preserves the file's mode and owner/group (0.2.15): the
  installer grants the `wireguard-gui` group read access
  (`root:wireguard-gui` 0640), and losing that grant left the
  backend unable to read the file after a save (live incident
  2026-12-11).
- `AGENT_BIND` cannot be changed in the GUI at all: the agent
  stays localhost, so no setting can make the privileged agent
  publicly reachable. `GUI_BIND` rejects `0.0.0.0` and public
  IPs for the same reason.
- `TRUST_PROXY=yes` makes Express trust `X-Forwarded-*`
  headers. Only enable it behind a real reverse proxy: without
  one, any client could spoof its IP in those headers. No proxy
  configuration is generated by this setting.
- IP forwarding is applied with `sysctl` exactly like
  `install.sh` does. If applying fails, the value is still saved
  (the file is the source of truth) but the response reports
  `apply_failed` — the GUI must show that, never a plain
  success.

## Future web interface

The web UI (Phase 3) runs unprivileged and never as root. It never
writes `wg0.conf` directly and never calls `wg`, `systemctl` or
`journalctl` directly — it talks to the agent over localhost with
the agent token, and signs a user identity token for every
request. Authentication and authorisation are enforced
server-side, not by hiding buttons in the UI. The UI is only
reachable on localhost or inside the WireGuard network, never on
a public port without authentication. Live status comes from
`wg show <if> dump`; logs come from
`journalctl -u wg-quick@<if>`. Neither is stored in SQLite, except
the audit log, which lives in the separate `audit.db`
(`audit_log` table).

## Web GUI (Phase 3)

See `docs/GUI.md` for the full reference. In short:

- **Express backend, unprivileged.** Runs as the `wireguard-gui`
  system user (`web/wireguard-gui.service`), binds to
  `127.0.0.1:51823` by default. No TLS on the socket — reach it
  via localhost, the WireGuard tunnel, or a reverse proxy with
  TLS. Never expose `51823` publicly without authentication in
  front of it.
- **The browser never talks to the agent** and never sees the
  agent token. The plain token lives in `<base>/agent-token`
  (mode 600, group `wireguard-gui` 640 after install) so the
  backend can authenticate to the agent — same trust level as
  the identity secret. The hash file is unchanged.
- **Permission model (files the backend reads).** The backend
  runs as `wireguard-gui` and must read its own code, the
  config, and the secrets — while private keys stay root-only:
  - `<base>` itself: mode **710**, group `wireguard-gui` —
    traverse-only for the group (group `x`, no directory
    listing). Without it every grant below is a no-op: a fresh
    install creates BASE mode 700, and the backend could not
    even reach `installer.conf` (live bug 2026-12-09).
  - `<base>/installer.conf`: mode **640**, group
    `wireguard-gui` (read by the backend at startup).
  - Secrets (`agent-token`, `agent-identity-secret`,
    `express-session-secret`): mode **640**, group
    `wireguard-gui`. Granted by `_web_grant_secret_access`
    (installer + every `wireguard gui on`) AND at creation time by the
    agent itself, so a token created after the install-time
    grant (install order, manual `token-create`/`token-rotate`)
    never leaves the backend locked out.
  - Code trees (`/usr/local/lib/wireguard-installer/web`,
    `.../agent`): directories **755**, files **644** — the
    backend requires `agent/lib/*` from `web/server/*` and must
    read `web/server/package.json` just to start (Node 24 reads
    it before loading anything). Repo files are 660 and the
    installer runs under umask 077, so a plain `cp -r` would
    install them as 600 and the service would die with
    `ERR_INVALID_PACKAGE_CONFIG` (live bug 2026-12-09). The
    installer and `update.sh` therefore set deterministic modes
    (`chmod -R a+rX`) after every copy and after `npm ci`.
  - Private keys (`wg0.conf`, client keys): mode **600**,
    root-only — never granted to the GUI user, by design. The
    backend never reads them directly; exports go through the
    privileged agent.
- **Login session:** HMAC-signed httpOnly cookie, 8 h TTL, no
  server-side session store — but a revocation list
  (`<base>/express-session-revocations.json`, mode 600): logout
  revokes that token, password change/reset revokes every
  session of the user. A stolen cookie stays usable until its
  expiry unless the user logs out or changes their password.
- **Dual-Check, part 1:** Express checks login + permission on
  every route (early 403); the agent re-checks authoritatively.
  The UI hiding actions is UX only.
- **Private keys:** only the export response carries one, only
  with an explicit confirm, only to the requesting user. The QR
  code is generated locally in the browser.
- **DELETE confirm:** `?confirm=YES` (query), because chunked
  DELETE bodies without `Content-Length` are dropped by
  Express's JSON parser — a body confirm is unreliable. The
  agent still gets `{"confirm":"YES"}` in the body from
  Express (Node fetch sets `Content-Length`).

## Audit / security gate (Phase 2)

Verified locally on 2026-12-09 with mocked tools (see `tests/run.sh`):
syntax checks, `node --check` on the agent, shellcheck skipped (not
installed in this VM — reported, not faked), mocked behaviour tests
including the agent API end to end (401/403/404/405, forged
booleans and signatures, expired identities, wrong-role and
claimed-role rejection, must-change-password gate, password-change
revocation, reset-token single use, token rotation, missing
identity secret failing closed, private keys never in responses or
logs), GUI on/off service-state tests, and installer dry-run tests
for both GUI choices.

## Audit / security gate (Phase 3)

Verified locally on 2026-12-09 with mocked tools (see `tests/run.sh`,
295 passed, 0 failed): everything from the Phase 2 gate, plus
shellcheck clean (`-S warning`), the Express backend end to end
with the real agent (login 401, no session 401, must-change
gate 403, session cleared after password change, logout clears
the session, user write 403, permission matrix per route,
shell injection rejected, export/revoke confirm rules,
reset-token single use, agent unreachable → 502, no private
key in list responses), the frontend build (`tsc -b && vite
build`), installer dry-run for the web GUI files and service
state, and a real browser login at 390px width (dashboard,
clients, server pages; page scrollWidth ≤ 390; tables scroll
inside their container).

Two real bugs were found and fixed during Phase 3 testing (see
`docs/GUI.md` and `docs/ARCHITECTURE.md` §13):

- A self-contained session cookie survived password change and
  logout — fixed with a server-side revocation list.
- A DELETE body confirm was silently dropped (chunked body
  without `Content-Length`) — fixed by moving the confirm to a
  query parameter.

NOT verified in Phase 3 and still open:

- A real install on a live host (real `apt`, real systemd, real
  WireGuard interface, real agent process and real GUI backend
  as services).
- The installer on a host without a default route (NAT rules are skipped
  there, with a warning).
- `wg syncconf` fallback behaviour on old `wireguard-tools` versions.

## Audit / security gate (Phase 3 extension: GUI users, i18n, editable settings)

Verified locally on 2026-12-09 with mocked tools (see `tests/run.sh`,
381 passed, 0 failed — up from 295): everything from the Phase 3
gate, plus the GUI user API end to end (role change 200/403/400,
GUI-issued reset token single use, `last_login_at` stamped on
login, no password/reset-token hashes in any user response),
the settings API end to end (superadmin-only writes, invalid
values / `AGENT_BIND` / `BASE` / unknown key →
400, path-looking values stored as data, atomic save + backup,
fresh re-read, IP forwarding applied via a mocked `sysctl` +
NAT rules in `wg0.conf`, the failure path reported as
`apply_failed`, restart scheduled via a mocked `systemctl`,
audit entries for user and settings actions, no reset token in
the audit log), the CLI `wireguard user set-role` (incl. the
last-superadmin guard), the i18n parity check (de/en identical
per namespace, ru complete, no empty values), and a real browser
login at 390px width (dashboard, clients, server, users,
settings; page scrollWidth = 390 everywhere; the users table
scrolls inside its container).

Two test bugs (not product bugs) were found and fixed during
this run: the IP-forwarding test posted `yes` when the fixture
already contained `yes` (a no-op — the test now flips to `no`
first), and the restart test grepped the wrong mock log filename.

NOT verified here and still open (same as Phase 3): no live-host
verification, and the Russian translations were written by the
agent, not a native speaker.
