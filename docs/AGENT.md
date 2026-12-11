# The privileged agent

The agent is a small Node.js service (standard library only, zero
dependencies) and the **only** component that performs privileged
WireGuard operations. It is the broker of this project, in the same
spirit as the docker-watchdog broker: a tiny privileged component
with a narrow allowlist, while everything else runs unprivileged.

## Always installed, runs only with the GUI

`install.sh` **always** installs the agent files (code, systemd unit,
token tooling), even when the web GUI is off. This is deliberate and
not hidden: the agent is part of the installation, not an optional
extra.

- **GUI off** (`GUI_ENABLED=no`): the agent service is installed but
  **disabled and stopped** — it does not run and listens on no port.
- **GUI on** (`GUI_ENABLED=yes`): the agent service is **enabled and
  started**.
- Changeable afterwards: `wireguard gui on` / `wireguard gui off` (see
  `docs/CLI.md`). The CLI itself (`wireguard list/add/revoke/...`) works
  **without** the agent running and without a GUI — it talks directly
  to the files. The agent is only the bridge for the
  GUI backend (Express, Phase 3).

## Binding and port

The agent binds to `127.0.0.1:51822` by default (`AGENT_BIND`,
`AGENT_PORT` in `installer.conf`). The port is chosen deliberately:

- `51820` is the WireGuard UDP port — never used for HTTP.
- `51821` is the port the TailAdmin demo / wg-easy examples use —
  avoided to prevent confusion.
- `51822` is free, localhost-only, and has no other meaning here.

The agent never listens on a public interface. Optionally
`AGENT_BIND` can be set to the WireGuard interface IP so the GUI
backend can run on another host inside the tunnel; the default is
localhost only. There is no TLS on the agent socket: it is a
localhost service behind the agent token, and Express (Phase 3)
talks to it only over localhost.

## Dual-Check: how a request is authorised

Alex's decision (2026-12-09), same principle as docker-watchdog:
**Express checks first, the agent checks authoritatively.** The
agent never trusts a boolean from Express.

A request to any `/api/v1/*` route carries **two** credentials for
**two** different principals:

1. **Agent token** — `Authorization: Bearer <TOKEN>`. Authenticates
   the *caller* (Express / the operator's tooling) to the agent.
   Stored only as a SHA-256 hash in `<base>/agent-token.hash`
   (mode 600), shown in full only once at creation/rotation
   (`wireguard agent token-create` / `wireguard agent token-rotate`). Missing or
   wrong token → **401**, no action taken.
2. **Signed user identity** — `X-Agent-Identity: <TOKEN>`.
   Authenticates the *human*. Express signs a short-lived token
   with a shared secret (HMAC-SHA256); the agent verifies the
   signature itself, then re-loads the user and their permissions
   from `users.db` and checks the permission for exactly this
   action. Missing, forged, expired or revoked identity → **403**
   + an audit-log entry.

```
Human --login--> Express --(agent token)--> Agent: POST /auth/login
                Agent verifies the password against users.db and
                returns { user_id, username, role,
                         must_change_password } — NO token.
Human --action-> Express: checks login/session, role, permission
                (UX, early 403) and signs an identity token:
                { uid, username, role, iat, exp } (15 min TTL)
                Express --(agent token + identity)--> Agent
                Agent: 1. verifies the agent token (401 if bad)
                       2. verifies the HMAC signature + expiry
                       3. loads the user BY uid from users.db
                       4. checks the permission from the
                          role_permissions table (403 if missing)
                       5. executes via the `wg` CLI, audits the action
```

### What the agent never trusts

- **No boolean flag.** A request that claims `allowed: true`
  (header, JSON field, query parameter) is rejected — a boolean
  proves no identity and is trivially forgeable.
- **No role claim in the token.** The `role` inside the identity
  payload is informational only. The agent loads the role from
  `users.db` on every request, so a token that claims
  `role: "superadmin"` for a `user` uid is still a plain user, and a
  uid that does not exist is rejected. A role mismatch is written
  to the audit log.
- **No stale identity.** Tokens expire after 15 minutes, and a
  password change sets `password_changed_at`, which invalidates
  every token issued before it — even if it has not expired yet.
  There is no server-side session store and no logout endpoint:
  Express simply discards the token client-side; the 15-minute TTL
  and the password-change revocation are the revocation mechanism.

### Identity token format

`<base64url(payload JSON)>.<hex HMAC-SHA256(secret, payloadB64)>`

Payload: `{ "uid": 3, "username": "usr", "role": "user",
"iat": 1765280000, "exp": 1765280900 }` — `iat`/`exp` are Unix
seconds. The signing secret lives in
`<base>/agent-identity-secret` (mode 600), created together with
the agent token by `wireguard agent token-create` / `wireguard gui on`, rotated
with `wireguard agent identity-secret-rotate` (all outstanding identity
tokens die immediately). The secret is never printed, never logged,
and never sent over the API.

> **Security note, documented not hidden:** whoever holds the
> signing secret can impersonate **any existing user** — the HMAC
> only proves the token came from a secret holder (Express). What
> they **cannot** do is invent permissions: the agent loads the
> role and permissions for the uid from its own `users.db` on
> every request. The audit log records the uid for every action,
> so impersonation leaves a trace. Keep the secret with Express
> only, mode 600, and rotate it if Express is ever compromised.

> **Phase 3 install note (implemented):** Express reads
> `<base>/agent-identity-secret` to sign tokens and
> `<base>/agent-token` (plain token, mode 600, written by `wg
> agent token-create` / `token-rotate`) to authenticate to the
> agent. The installer / `wireguard gui on` grants the `wireguard-gui`
> group read access (`chgrp wireguard-gui` + `chmod 640`) via
> `lib/web.sh`. The agent itself only ever reads the secret
> file; it never writes it.

## Permissions

Every agent action needs a permission — not just the agent token.
Roles and the matrix live in `users.db` (`role_permissions` table,
seeded from `agent/lib/permissions.js`, the single place where a
permission decision is made: `hasPermission()`).

The agent checks PERMISSIONS, never roles (see
`agent/lib/permissions.js`). Roles are only bundles: a role is a
name in the `roles` table plus rows in `role_permissions`, both
in `users.db`, resolved fresh on every request. A new role is
data (`wireguard user create-role`), never a code change.

| Role | Permissions |
|---|---|
| `user` | `auth:login`, `dashboard:read`, `account:read`, `profile:update`, `email:update`, `password:update`, `two-factor:update` — own account only |
| `manager` | everything `user` has, plus `users:read/create/update/delete/reset-password` and `clients:read/create/delete/export` |
| `developer` | everything `user` has, plus `server:read/start/stop/restart/logs/sync/doctor` — server only |
| `superadmin` | `*` (wildcard: everything, including permissions invented later) |

Canonical permissions (28): `auth:login`, `dashboard:read`,
`account:read`, `profile:update`, `email:update`,
`password:update`, `two-factor:update`, `users:read`, `users:create`, `users:update`,
`users:delete`, `users:reset-password`, `clients:read`,
`clients:create`, `clients:delete`, `clients:export`,
`server:read`, `server:start`, `server:stop`, `server:restart`,
`server:logs`, `server:sync`, `server:doctor`, `settings:read`,
`settings:write`, `sessions:read`, `sessions:revoke`,
`audit:read` (0.2.16 — the list actually had 27 before it; the
docs said 28 since 0.2.13, which was wrong: `two-factor:update`
was the 27th, not the 28th).
Consequence, by design: `clients:*` is held
by manager and superadmin only; `settings:*` by superadmin
only. `sessions:*` is held by every role, but the scope is
structural — a `user` sees and revokes only their own
sessions; anyone else's needs `users:read` on top (see
`docs/GUI.md`, "GUI sessions"). `two-factor:update` is held by
every role too, with the same structural own-account scope —
it lets a user set up, disable or regenerate backup codes for
their OWN account only; the agent resolves the identity user
from the signed identity and ignores any other username in the
request.

A **WireGuard peer is NOT a user.** Peers live in the client
registry (files), users live in the separate
`<base>/users.db`. Creating a peer never creates a login, and
deleting a user never touches a peer. New users are created **only**
via the CLI (`wireguard user create <username> --role <role>`, root only,
only when `GUI_ENABLED=yes`) or via the API with `users:create`.
There is **no self-registration** in the GUI.

Passwords are hashed with scrypt (Node stdlib, no extra
dependency); never stored or logged in plaintext. Minimum length
is 8 characters. Login is rate-limited: 5 failed attempts per
username within 10 minutes → 429. Failed TOTP codes share the
same limit (5 per username per 10 minutes → 429) — see
\"Two-factor authentication\" below.

### Initial superadmin

Username `superadmin`, e-mail `superadmin@local`, and a RANDOM
initial password, created on first GUI activation (`wireguard gui on`
/ install with GUI on) when no users exist yet. The password is
generated in the agent (`generatePassword()` in `agent/lib/users.js`:
12 CSPRNG bytes, base64url = 16 chars), hashed (scrypt, never stored
or logged in plaintext), and shown ONCE — by the CLI at creation
time and by the installer in its final summary. There is no
documented default password. `superadmin@local` is a placeholder,
not a real address. Both should be changed promptly.

> **WARNING: change the initial password and e-mail
> promptly.** The account has `must_change_password=1` and
> the placeholder e-mail — there is no forced change anymore
> (0.2.11, Alex 2026-12-10): the user logs in normally and
> reaches every page, and the dashboard shows a dismissible
> warning alert until the password and the e-mail are fixed.
> The agent logs a reminder once at the first GUI start
> (no password in the log; marker file
> `<base>/.initial-superadmin-notice`).

### Forgot password

One token mechanism, two paths. The CLI path: the operator
creates a one-time reset token with
`wireguard user reset-password <username>` (printed once, valid 1 hour,
single use) and hands it to the user out of band. The e-mail
path: when SMTP is configured, the user enters their e-mail
(`POST /api/v1/auth/forgot-password-request`) and the backend
sends the same one-time token by e-mail (reset link when
`APP_URL` is set, otherwise the token with instructions). The
response is always the same generic `{ request_received: true,
smtp_configured }` — whether the address belongs to a user or
not — so the flow reveals nothing about existing users (no user
enumeration). The request is rate-limited (5 per address per 10
minutes). The GUI (Phase 3) offers both paths on
`/forgot-password`: e-mail when SMTP is configured, CLI token
otherwise. The token is consumed by
`POST /api/v1/auth/reset-password` with
`{ username, reset_token, new_password }`. An expired, wrong or
already-used token is rejected. `wireguard user list` lists all users.

## API reference

Base URL: `http://127.0.0.1:51822`. Every response is JSON — never
HTML, even for errors (`{ "error": "<code>", "message": "..." }`).
`/health` needs no token. `POST /api/v1/auth/login` and
`POST /api/v1/auth/reset-password` need the agent token only (they
are the entry points). Every other `/api/v1/*` route needs the
agent token **and** a signed identity with the listed permission.

| Method & path | Permission | Notes |
|---|---|---|
| `GET /health` | — | `{ status: "ok", version }`. No auth. |
| `POST /api/v1/auth/login` | — | `{ username, password }` → full user record (`{ user_id, username, role, must_change_password, twofa_enabled, twofa_required }`). No token is returned; Express signs the identity token. Wrong credentials → 401. **2FA (0.2.13):** when the user has 2FA enabled the login is NOT complete — the answer is `{ twofa_required: true, pending_token, username }` (200, no session); when the policy requires 2FA and the user has none, the answer is `{ twofa_setup_required: true, pending_token, username }` (200, no session). See "Two-factor authentication" below for the state machine. |
| `POST /api/v1/auth/login/2fa` | — | Second login step (0.2.13): `{ pending_token, code }` → full user record (the login completes). The code is the 6-digit TOTP code, or an 8-digit backup code (consumed on use). Wrong code → 401; 5 failed codes per username per 10 minutes → 429. A pending login that already completed or expired → 401; if 2FA was disabled between the steps the answer is 403 (fail closed). |
| `POST /api/v1/auth/2fa/setup/start` | `two-factor:update` | Start the 2FA setup for the identity user (0.2.13): generates a fresh TOTP secret, stores it as a pending setup (10 min TTL, never persisted) → `{ otpauth_url, secret }`. The `otpauth_url` is the `otpauth://totp/<issuer>:<username>?secret=…&issuer=…&algorithm=SHA1&digits=6&period=30` URL for the QR code; `secret` is the base32 key for manual entry. The secret is NOT stored in `users.db` until the setup is confirmed. |
| `POST /api/v1/auth/2fa/setup/confirm` | `two-factor:update` | Confirm the setup (0.2.13): `{ code }` → `{ enabled: true, backup_codes: [...] }` (10 fresh backup codes, shown once). The secret is encrypted and stored, `totp_enabled` is set, the old backup codes (if any) are replaced. Wrong code → 401; no setup in progress → 400. After a successful confirm Express revokes the user's other sessions (the current one stays). |
| `POST /api/v1/auth/2fa/setup/start-pending` | — | Start the FORCED setup at login (0.2.13): `{ pending_token }` → `{ otpauth_url, secret }`. No session needed — the pending token (issued by `/login` after the password was verified) is the credential. Same 10-minute pending setup as above. |
| `POST /api/v1/auth/2fa/setup/confirm-pending` | — | Confirm the forced setup AND complete the login (0.2.13): `{ pending_token, code }` → full user record + `{ backup_codes: [...] }`. Wrong code → 401; 5 failed codes per username per 10 minutes → 429. |
| `POST /api/v1/auth/2fa/disable` | `two-factor:update` | Disable 2FA (0.2.13): `{ password, code }` → `{ disabled: true }`. Needs BOTH factors — the current password AND a valid TOTP code (or a backup code, consumed on use) — because disabling removes a security control. Clears the secret, the flag and all backup codes. After a successful disable Express revokes the user's other sessions (the current one stays). |
| `POST /api/v1/auth/2fa/backup-codes` | `two-factor:update` | Regenerate backup codes (0.2.13): `{ code }` → `{ backup_codes: [...] }` (10 fresh codes, shown once; the old ones die). The code must be a TOTP code — a backup code cannot mint new backup codes (403). |
| `POST /api/v1/auth/change-password` | `password:update` | `{ current_password, new_password }` → `{ password_changed: true }`. Own account only. One of the two routes allowed while a first-login change is pending (the other is `PATCH /api/v1/account/email`). |
| `POST /api/v1/auth/forgot-password-request` | — | `{ email }` → `{ request_received: true, smtp_configured }`. Same response for known/unknown addresses (no enumeration). When SMTP is configured and the address belongs to a user, a one-time reset token is created and mailed. Rate-limited: 5 per address per 10 minutes. |
| `GET /api/v1/auth/smtp-status` | — | `{ configured, password_set, host, port, from, secure, user }` — never the password. Agent token only. |
| `GET /api/v1/auth/me` | — (identity only, no permission) | The caller's fresh user + fresh permissions from `users.db` → `{ user_id, username, role, email, must_change_password, permissions }`. The role inside the token is never trusted — the answer is the real role. Express calls it on every GUI sessions request (`GET /api/account/sessions`, `GET /api/users/:username/sessions`, `DELETE .../sessions/:id`) and enforces the scope on that answer (own sessions, or anyone's with `users:read`); it does not authorize by itself. 0.2.10. |
| `GET /api/v1/settings/smtp` | `settings:read` | Same as `/api/v1/auth/smtp-status`, with identity + Dual-Check. |
| `POST /api/v1/settings/smtp-password` | `settings:write` | `{ password }` → `{ password_set }`. Stores the password in `<base>/smtp-password` (mode 600); an empty password deletes the file. Never returns the value. |
| `POST /api/v1/settings/test-email` | `settings:write` | `{ to? }` → `{ sent: true, to }`. Sends a test mail to the superadmin's own e-mail (or `to`). Rate-limited: 5 per user per 10 minutes. |
| `GET /api/v1/dashboard` | `dashboard:read` | Read-only status summary (server state, client counts, recent clients, doctor issues). No private keys. |
| `GET /api/v1/account` | `account:read` | Own profile only (identity user). Includes `twofa_enabled`, `twofa_required` (whether the policy requires 2FA for this user), `twofa_backup_codes_left`, and the per-user preferences `language` / `theme` (0.2.16, `''` = app default). |
| `PATCH /api/v1/account/profile` | `profile:update` | `{ display_name?, language?, theme? }` — own account only. At least one field; a field that is not sent is left alone. `language` must be `''` (app default) or `de`/`en`/`ru`; `theme` must be `''` or `light`/`dark`/`auto`. |
| `PATCH /api/v1/account/username` | `profile:update` | `{ username }` — own account only. Same validation as on creation, unique across users. The `is_master` flag follows the row, never the name. The caller's identity token is bound to the old username — other sessions of the renamed user fail closed on their next agent call. |
| `PATCH /api/v1/account/email` | `email:update` | `{ email }` — own account only, validated, unique, never empty. Also allowed while a first-login change is pending. |
| `POST /api/v1/auth/reset-password` | — | `{ username, reset_token, new_password }` → `{ password_reset: true }`. Single use, 1 h expiry. |
| `GET /api/v1/clients` | `clients:read` | Registry merged with live `wg show dump` data (handshake, Rx/Tx, `connected`). |
| `POST /api/v1/clients` | `clients:create` | `{ name?, publicKey? }` → `{ name, tunnel_ip, device_held_key }`. Name is auto-generated when omitted; `publicKey` is a device-held key (44 base64 chars ending in `=`). |
| `DELETE /api/v1/clients/:name` | `clients:delete` | Body `{ "confirm": "YES" }` required → `{ revoked: name }`. |
| `GET /api/v1/clients/:name/export?confirm=YES` | `clients:export` | `{ name, profile }`. The **only** response that carries a private key. |
| `GET /api/v1/server/status` | `server:read` | `{ interface, status }` (CLI status text, key material stripped). |
| `GET /api/v1/server/show` | `server:read` | Server details as JSON (same as `wireguard server show --json`). |
| `POST /api/v1/server/start` | `server:start` | → `{ server: "start", ok: true }`. |
| `POST /api/v1/server/stop` | `server:stop` | → `{ server: "stop", ok: true }`. |
| `POST /api/v1/server/restart` | `server:restart` | Body `{ "confirm": "YES" }` required. |
| `GET /api/v1/logs?lines=N` | `server:logs` | Last N lines of `journalctl -u wg-quick@<if>` (N clamped 1–500, default 100). |
| `GET /api/v1/logs/stream?services=gui,agent&level=info&backlog=100` | `server:logs` | SSE live tail (0.2.16): spawns `journalctl -f` for the requested units (`gui` → `wireguard-gui`, `agent` → `wireguard-agent`, `wg-quick` → `wg-quick@<if>`), replays the last `backlog` lines (default 100, clamped 1–500), then streams new lines as SSE events with a 25 s heartbeat. `level` is a syslog level for `journalctl -p` (default `info`). The child is killed on client disconnect; every line is sanitised before streaming (lines with `PrivateKey` dropped, `password|passwd|secret|token|privatekey` key=value pairs redacted to `key=***`). |
| `GET /api/v1/audit?limit=50&offset=0&action=&search=&from=&to=` | `audit:read` | Audit-log reader (0.2.16): `{ entries: [{ id, action, client, detail, created_at }], total, actions }` from `audit.db`, newest first (by id). `limit` clamped 1–200 (default 50), `offset` ≥ 0; `action` must exactly match an action already in the table; `search` matches client/detail (LIKE wildcards escaped); `from`/`to` must parse as dates (from > to → 400). `created_at` is normalised to ISO. |
| `POST /api/v1/sync` | `server:sync` | Regenerates `wg0.conf` from storage → `{ synced: true }`. |
| `GET /api/v1/doctor` | `server:doctor` | `{ ok, issues }` (same as `wireguard doctor`). |
| `GET /api/v1/users` | `users:read` | `{ users: [{ username, role, must_change_password, created_at, last_login_at, email, display_name }] }`. |
| `POST /api/v1/users` | `users:create` | `{ username, role, password?, email, display_name? }` — e-mail is REQUIRED, validated, unique (case-insensitive) → created user (+ `generated_password` when no password was given, shown once). |
| `PATCH /api/v1/users/:username` | `users:update` | `{ role?, email?, display_name? }` → updated user. E-mail must stay valid, unique and non-empty. Not your own role, not the last superadmin. |
| `POST /api/v1/users/:username/reset-token` | `users:reset-password` | → `{ username, reset_token, expires_at }` (one-time, 1 h). |
| `DELETE /api/v1/users/:username` | `users:delete` | → `{ deleted: username }`. Cannot delete your own account, the last superadmin, or the master user (0.2.5). |

Unknown route → 404 `not_found`; wrong method on a known path →
405 `method_not_allowed`; bad input → 400 (`invalid_name`,
`invalid_public_key`, `confirm_required`, `invalid_request`, ...);
missing permission → 403 `forbidden`; identity problems → 403
(`invalid_identity`, `identity_expired`, `identity_revoked`) or
503 `identity_unavailable` when the signing secret cannot be read
(fail-closed).

### Two-factor authentication (0.2.13)

TOTP (RFC 6238: SHA1, 30-second step, 6 digits, ±1 step window
for clock skew), implemented dependency-free in
`agent/lib/totp.js` (Node `crypto` HMAC). Backup codes: 10 per
user, 8 digits, displayed `XXXX-XXXX`, stored as SHA-256 hashes
in `users.db` (`totp_backup_codes`), one-time use — consumed
(deleted) on use. The TOTP secret is stored **encrypted**
(AES-256-GCM, key file `<base>/totp-key`, 32 random bytes, mode
600, created on first use and never overwritten; a wrong-length
key file fails closed instead of orphaning the secrets) in
`users.db` (`users.totp_secret`, format
`totp-v1$<iv hex>$<ciphertext hex>$<tag hex>`), with
`totp_enabled` and `totp_enabled_at` beside it. Secrets, codes
and backup codes are never logged and never appear in audit log
details. See `docs/SECURITY.md` for the full storage and
recovery story.

**Login state machine — the contract for clients (including the
Android app):** `POST /api/v1/auth/login` returns one of three
shapes, all HTTP 200:

1. Full login: `{ user_id, username, role, must_change_password,
   twofa_enabled, twofa_required }` — the login is complete,
   Express signs the session.
2. Second factor required: `{ twofa_required: true,
   pending_token, username }` — the password was correct, but
   the user has 2FA enabled. No session exists yet. Complete
   with `POST /api/v1/auth/login/2fa { pending_token, code }`
   (TOTP code, or a backup code — consumed on use) → full user
   record.
3. Setup required: `{ twofa_setup_required: true, pending_token,
   username }` — the password was correct, the policy requires
   2FA for this user, and none is set up. No session exists
   yet, and there is **no skip**. Complete with
   `POST /api/v1/auth/2fa/setup/start-pending { pending_token }`
   → `{ otpauth_url, secret }` (show the QR code / manual key),
   then `POST /api/v1/auth/2fa/setup/confirm-pending
   { pending_token, code }` → full user record + backup codes
   (show them once).

The `pending_token` is a random 32-byte token, single use, 5
minutes TTL, held in memory only (never persisted) — it is
useless without the second factor, and a login only counts
(`last_login_at`) once the second step or the forced setup
succeeds. Wrong credentials → 401 (from the password step);
wrong code → 401; 5 failed TOTP codes per username per 10
minutes → 429 (same limit as failed logins).

**Policy (superadmin, Settings → Security, stored as
`TWOFA_POLICY` / `TWOFA_REQUIRED_ROLES` in `installer.conf`,
agent-owned, effective immediately, no restart):** `optional`
(default — 2FA is per-user, existing behaviour unchanged),
`required-all` (every user must set up 2FA at their next
login), `required-roles` (only the listed roles must — the GUI
offers the four standard roles as checkboxes, unknown role
tokens are preserved on round-trip). Enforcement is Dual-Check:
Express checks first (UX/early response), the agent re-checks
authoritatively on every login — Express alone never decides.
`GET /api/v1/account` reports `twofa_required` for the
identity user so the GUI can show the requirement.

**Sessions:** enabling or disabling 2FA revokes the user's
OTHER sessions — they must log in again (with the new second
factor); the session that changed the setting keeps working.
When the policy flips to required, existing sessions keep
working until their next login — no forced re-auth (the user
cannot be locked out of a running session; the requirement
bites at login, where the forced setup has no skip). A
`wireguard user 2fa reset <username> --yes` CLI recovery
exists for a lost authenticator device (see `docs/CLI.md`);
the CLI refuses without `--yes`.

### Input validation

- Client name: `^[a-zA-Z0-9_-]{1,32}$`. Anything else — including
  shell metacharacters (`;`, `|`, `$()`, backticks) — is rejected
  at the boundary, before any process is spawned.
- Public key: `^[A-Za-z0-9+/]{43}=$`.
- Destructive actions (revoke, server restart) require
  `{ "confirm": "YES" }` in the body; export requires
  `?confirm=YES`. Without it the action is refused.
- The agent accepts **only** the routes above. No arbitrary shell,
  no arbitrary file read/write, no arbitrary `wg`/`systemctl`
  arguments. All processes are spawned with `execFile` and an
  explicit argv array — never a shell.

## curl examples

`<TOKEN>` is the agent token (shown once by
`wireguard agent token-create`), `<IDENTITY>` is the signed identity
token. In Phase 3 Express builds `<IDENTITY>` itself; for testing,
sign one with the agent's own module (this is what the test suite
does in `tests/agent_identity.js`):

```sh
# Sign an identity token for user id 2 (developer), 15 min TTL:
node tests/agent_identity.js /etc/wireguard/agent-identity-secret 2 dev developer
# <IDENTITY>=<the printed token>
```

```sh
TOKEN='<TOKEN>'
IDENTITY='<IDENTITY>'

# Health (no auth):
curl http://127.0.0.1:51822/health

# Login (agent token only; returns user info, no session token):
curl -X POST http://127.0.0.1:51822/api/v1/auth/login \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"username":"dev","password":"DevPass123"}'

# List clients (token + identity):
curl http://127.0.0.1:51822/api/v1/clients \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Agent-Identity: $IDENTITY"

# Create a client:
curl -X POST http://127.0.0.1:51822/api/v1/clients \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Agent-Identity: $IDENTITY" \
  -H 'Content-Type: application/json' \
  -d '{"name":"laptop"}'

# Revoke (confirm required):
curl -X DELETE http://127.0.0.1:51822/api/v1/clients/laptop \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Agent-Identity: $IDENTITY" \
  -H 'Content-Type: application/json' \
  -d '{"confirm":"YES"}'

# Restart the server (confirm required):
curl -X POST http://127.0.0.1:51822/api/v1/server/restart \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Agent-Identity: $IDENTITY" \
  -H 'Content-Type: application/json' \
  -d '{"confirm":"YES"}'
```

## Token rotation

- Agent token: `wireguard agent token-rotate` — prints the new token
  once; the old token stops working immediately (the agent reads
  the hash file on every request). Update Express with the new
  token right away.
- Identity secret: `wireguard agent identity-secret-rotate` — all
  outstanding identity tokens die immediately; Express must re-read
  the secret file before signing new ones.

## Audit log

Every mutating action (add, revoke, restart, start, stop, sync,
export, token rotation, user changes) and every rejected identity
or forbidden call is written to stderr (systemd journal when the
agent runs as a service) and to the `audit_log` table in the
separate `<base>/audit.db` (via the `sqlite3` CLI). Each entry has time, action, client, and the actor's token
fingerprint (first 8 chars of the token hash). The token itself
and any private key are **never** logged. Private keys are never
returned in JSON except in the one-time export download.

## Fail-closed

If the token file is missing, the identity secret is unreadable,
the installer config is missing, or the `wg` CLI / sync fails, the
agent refuses the action and leaves WireGuard untouched. It never
falls back to a direct or unprivileged path around itself. If the
agent cannot start (missing config), it exits with an error
instead of listening without authentication.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `401 unauthorized` | Missing or wrong agent token. Re-create/rotate with `wireguard agent token-rotate` and update Express. |
| `403 invalid_identity` | Missing, malformed or forged identity token, unknown uid, or username mismatch. Express must sign with the current shared secret. |
| `403 identity_expired` | Token older than 15 minutes. Sign a fresh one. |
| `403 identity_revoked` | Password changed after the token was issued. Sign a fresh one after login. |
| `403 forbidden` | The database role lacks the permission for this action (check `wireguard user list` and the role matrix above). |
| `503 identity_unavailable` | The identity secret file is missing/unreadable. Check `<base>/agent-identity-secret` (mode 600) or re-create it with `wireguard agent token-create --force` / `wireguard gui on`. |
| Connection refused | The agent is not running — expected when the GUI is off. `wireguard gui on` to start it; `wireguard agent status` shows the state. |
| `500 cli_failed` | The underlying `wg` CLI failed; the message (key material stripped) says why. Check `wireguard doctor` and the agent log (`journalctl -u wireguard-agent`). |

## Files

| Path | Purpose |
|---|---|
| `agent/server.js` | Entry point (Node http, localhost only). |
| `agent/lib/config.js` | Installer config as data + env overrides. |
| `agent/lib/auth.js` | Agent-token verification (SHA-256 hash, timing-safe). |
| `agent/lib/identity.js` | HMAC identity signing/verification, secret loading. |
| `agent/lib/permissions.js` | Role matrix + the single `hasPermission()` check. |
| `agent/lib/users.js` | `users.db`: accounts, scrypt passwords, resets. |
| `agent/lib/validate.js` | Boundary validation (names, keys, confirm). |
| `agent/lib/exec.js` | `execFile` only: `wg` CLI, `wg show dump`, `journalctl`. |
| `agent/lib/handlers.js` | One function per API route. |
| `agent/lib/router.js` | Route table + token/identity/permission enforcement. |
| `agent/lib/audit.js` | Audit to stderr + `audit_log` table in `audit.db`. |
| `agent/user-cli.js` | Root helper behind `wireguard user ...`. |
| `agent/wireguard-agent.service` | systemd unit template (installed by `install.sh`). |
| `agent/package.json` | No dependencies — Node stdlib only. |
| `agent/README.md` | Short pointer to this document. |
