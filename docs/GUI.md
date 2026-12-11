# Web GUI (Phase 3)

Express.js backend + React 19 app for wireguard-installer. The GUI
does the same things as the CLI (add/list/revoke/export clients,
server start/stop/restart, logs, sync, doctor, user management) —
through the privileged agent only.

## Architecture

```text
Browser --HTTPS/HTTP--> Express (127.0.0.1:51823, wireguard-gui user)
  Express --agent token + signed identity--> Agent (127.0.0.1:51822, root)
    Agent --execFile--> wg CLI --> WireGuard
```

- **The browser never talks to the agent.** It talks only to
  Express (`/api`). The agent token never leaves the server.
- **Express is unprivileged.** It runs as the `wireguard-gui`
  system user (systemd unit `web/wireguard-gui.service`), never
  as root. It never calls `wg`, `systemctl` or `journalctl` and
  never writes `wg0.conf`. Its code trees
  (`/usr/local/lib/wireguard-installer/web` and `.../agent`)
  are therefore world-readable (dirs 755, files 644 — set
  deterministically by the installer and `update.sh`, never
  left to source modes or umask), while `<base>` is 710
  traverse-only for the `wireguard-gui` group and
  `installer.conf` + the three secrets are 640 group — see
  `docs/SECURITY.md` (permission model).
- **The agent is the only privileged component** (see
  `docs/AGENT.md`). It calls the existing `wg` CLI.

## Files

| Path | Purpose |
|---|---|
| `web/server/server.js` | Entry point: load config/secrets, listen. |
| `web/server/app.js` | Express app factory (used by tests too). |
| `web/server/lib/config.js` | `installer.conf` as data + secret files. |
| `web/server/lib/session.js` | HMAC-signed login session cookie (8 h). |
| `web/server/lib/revocations.js` | Session revocation list (logout / password change). |
| `web/server/lib/agentClient.js` | The only agent caller (token + fresh signed identity). |
| `web/server/lib/auth.js` | Login + permission middleware (Dual-Check, part 1). |
| `web/server/lib/validate.js` | Boundary validation, mirrors the agent. |
| `web/server/routes/` | One file per area: `auth`, `clients`, `server`, `users`, `settings`. |
| `web/wireguard-gui.service` | systemd unit template for the backend. |
| `web/frontend/` | React 19 + TypeScript + Vite + Tailwind v4 app. |
| `web/frontend/src/locales/` | Translations: `<lang>/<namespace>.json` (`de`/`en`/`ru` × `common`/`auth`/`dashboard`/`clients`/`server`/`settings`/`users`). |
| `web/frontend/src/lib/i18n.ts` | i18next setup: lazy per-language/per-namespace loading, English default, German available, English fallback, `localStorage` persistence. |
| `web/frontend/src/components/ui/` | Vendored TailAdmin React components (see below). |
| `web/frontend/src/components/` | Our components: Layout, DataTable, ConfirmDialog, Toast, StatCard, QrCode, LanguageSwitcher. |
| `web/frontend/src/pages/` | One file per route (see below), including `Users` (superadmin user management). |
| `web/frontend/src/lib/` | `api.ts` (typed API client), `permissions.ts`, `auth.tsx`, `i18n.ts`. |
| `agent/lib/settings.js` | GUI-editable settings: validation, atomic `installer.conf` write, IP-forwarding application, restart reporting. |
| `agent/lib/users.js` | `users.db`: roles, scrypt hashes, reset tokens, last login. |
| `tests/i18n-check.js` | Translation key parity (de/en identical, ru subset). |
| `tests/mocks/sysctl` | Mock for IP-forwarding application (`WG_MOCK_SYSCTL_FAIL=1` makes it fail). |
| `lib/web.sh` | Installer/CLI helpers: install the GUI, grant secret access, `wireguard web ...`. |

## Setup / enabling

`install.sh` **always installs the GUI files** (backend +
frontend build + unit), like the agent files. The services only
run when the GUI is enabled:

```sh
sudo ./install.sh          # answer "Use the web GUI?" with yes/no
sudo wireguard gui on             # enable later (starts agent + GUI backend)
sudo wireguard gui off            # disable (stops both, files stay installed)
sudo wireguard web status         # backend state
```

The backend listens on `127.0.0.1:51823` by default
(`GUI_BIND`/`GUI_PORT` in `installer.conf`). It is reachable on
localhost, or inside the WireGuard network when `GUI_BIND` is
set to the tunnel IP. There is no TLS on the backend socket:
reach it over localhost or through the tunnel, never on a public
port without a reverse proxy that adds TLS — see
[docs/REVERSE-PROXY.md](docs/REVERSE-PROXY.md) for a complete
nginx example (`TRUST_PROXY=yes`, `APP_URL`,
`proxy_pass http://127.0.0.1:51823`).

### Secrets the backend needs

Three files under `<base>` (created by the installer / `wireguard gui
on`, mode 600, group `wireguard-gui` + 640 so the unprivileged
backend user can read them — granted at creation time by the
agent itself and re-granted on every `wireguard gui on`, so a token
created after the install-time grant never locks the backend
out):

| File | Purpose |
|---|---|
| `<base>/agent-token` | Plain agent token (Express authenticates to the agent). Written by `wireguard agent token-create` / `token-rotate` next to the hash; never printed except once at creation/rotation, never logged. Same trust level as the identity secret. |
| `<base>/agent-identity-secret` | Shared HMAC secret; Express signs a fresh identity token for every agent call. Rotated with `wireguard agent identity-secret-rotate` — Express re-reads the file on every call, no restart needed. |
| `<base>/express-session-secret` | HMAC secret for the login session cookie. Created by the installer, or by Express on first start when the directory is writable. |
| `<base>/express-session-revocations.json` | Session revocation list (see below). Created on first logout/password change. |

If the agent token file is missing, Express refuses to start
(fail-closed). If the identity secret is unreadable, agent calls
fail with 503 `identity_unavailable` (the agent fails closed).

## Authentication and permissions (Dual-Check)

Login (`POST /api/auth/login`) is verified by the agent against
`users.db` (scrypt hashes, 5 failed attempts / 10 min → 429).
On success Express issues an HMAC-signed session cookie
(`wg_session`, httpOnly, SameSite=Lax, 8 h, no server-side
session store). **Two-factor authentication (0.2.13):** when
the user has 2FA enabled, the password step answers
`{ twofa_required: true, pending_token }` (200, no cookie) and
the login page asks for the TOTP code (or a backup code) —
`POST /api/auth/login/2fa` completes the login and only then
is the cookie issued. When the policy requires 2FA and the
user has none, the answer is
`{ twofa_setup_required: true, pending_token }` and the login
page runs the forced setup (QR + manual key + code confirm,
backup codes shown once) — no skip. Failed TOTP codes share
the login rate limit (5 per username / 10 min → 429). The
full login state machine is documented in `docs/AGENT.md`. For
every agent call Express signs a **fresh**
short-lived identity token (15 min, HMAC with the shared
secret) and sends it as `X-Agent-Identity` together with the
agent token. The agent verifies the signature itself, re-loads
the user and permissions from `users.db`, and checks the
permission for exactly that action. Express never sends a
boolean flag — the agent never trusts one.

Permissions (same matrix as `agent/lib/permissions.js`, which
Express reuses — one source of truth):

The agent checks PERMISSIONS, never roles (see
`agent/lib/permissions.js` and `docs/SECURITY.md` for the
canonical list of 28 permissions). Roles are only bundles:

| Role | Permissions |
|---|---|
| `user` | `auth:login`, `dashboard:read`, `account:read`, `profile:update`, `email:update`, `password:update`, `sessions:read`, `sessions:revoke`, `two-factor:update` — own account only |
| `manager` | everything `user` has, plus `users:read/create/update/delete/reset-password` and `clients:read/create/delete/export` |
| `developer` | everything `user` has, plus `server:read/start/stop/restart/logs/sync/doctor` — server only |
| `superadmin` | `*` (wildcard: everything) |

The UI hides/disables actions the role may not do, but that is
only UX: Express checks login + permission server-side on every
route (early 403), and the agent re-checks authoritatively. A
hidden button that answers 403 is the worst case if the UI
mirror ever drifts. A plain `user` sees the dashboard and their
own account (`/account`: display name, e-mail, password) and
nothing else — every other page answers 403.

### Session revocation

A self-contained session token cannot be invalidated by
deleting a cookie — the client could keep sending it. So
Express keeps `<base>/express-session-revocations.json`:

- **Logout** revokes that one token (its signature hash).
- **Password change / reset** revokes every session of that
  user issued before the change (plus the current token by
  hash, so a session issued in the same second as the change
  dies too).

Entries expire with the tokens and are pruned on write. A
stolen cookie stays usable until its 8-hour expiry unless the
user logs out or changes their password — documented, not
hidden. The agent's own identity tokens (15 min) are revoked
separately via `password_changed_at` in `users.db`.

The backend (user `wireguard-gui`) must WRITE this file on
every logout, password change and password reset — but BASE is
mode 710 (group traverse-only), so the backend can never CREATE
the file itself. The installer and every GUI-on pre-create it
owned by the backend user, mode 600
(`_web_ensure_revocations_file` in `lib/web.sh`); `update.sh`
does the same, so the 0.2.5 update repairs existing installs.
Without the file, a password change answered 500 AFTER the
agent had already changed the password (live on node1, 0.2.4,
2026-12-10): the new password was active, the old session was
not revoked, and the GUI only showed "Request failed (500).".

After a password change the user must log in again — and the
GUI says so: the change page shows a toast ("Password changed.
Please log in again.") that stays visible on the login page
after the redirect. Toasts are rendered exactly once at the
app root (`<ToastViewport />` in `App.tsx`), so they show on
every page including `/login` and `/forgot-password`, which
sit outside `Layout`. Logout toasts "Logged out." the same
way. Login success deliberately gets no toast: landing on the
dashboard is the confirmation.

### GUI sessions (0.2.10)

Every login is recorded as a session, so the GUI can show who
is logged in from where — `<base>/express-sessions.json`
(mode 600), the Express-side companion to the revocation list
above (see `docs/ARCHITECTURE.md` for why the registry lives
in Express, not the agent):

- **What is stored:** user, session id, device / browser / OS
  parsed from the User-Agent at record time (dependency-free,
  `web/server/lib/userAgent.js`), IP, login time, last seen,
  expiry. The token itself is NEVER stored — only the sha256
  of its signature part, the same hash the revocation list
  uses as its key. The raw User-Agent string is not stored
  either, only the parsed fields. A missing or unparseable
  User-Agent renders as unknown and never blocks a login.
- **Lifetime:** a session expires with its cookie (8 hours);
  expired records are pruned on every write and never listed.
  Records survive backend restarts (it is a file, not
  memory). Sessions started before 0.2.10 carry no session id
  in their cookie, so they are not listed and expire within 8
  hours of the update.
- **Re-issue keeps one session:** an e-mail/username change
  re-issues the cookie with the same
  session id, so the record follows the browser instead of
  starting a second session — and the superseded cookie is
  revoked at re-issue time, so it cannot outlive the session
  it belonged to. (Without that, revoking the session later
  would only kill the new token.)
- **Revoke:** revoking a session removes its record AND adds
  its token hash to the revocation list, so the cookie stops
  working immediately; the session disappears from the list.
  Revoking your own current session logs you out (with the
  existing logout toast on the login page). A password
  change/reset purges all of the user's records (the tokens
  die with the password); logout removes the record.
- **Scope (Dual-Check):** the new permissions are
  `sessions:read` and `sessions:revoke` (every role holds
  both, but the scope is structural, like `profile:update`):
  a user sees and revokes only their OWN sessions; anyone
  else's needs `users:read` on top (manager, superadmin).
  The agent re-checks the fresh permissions on every
  sessions request (`GET /api/v1/auth/me`) — the role inside
  the token is never trusted. Revoking someone else's session
  is written to the journal (`web: session revoked: ...`),
  because the agent audit log cannot see the Express-side
  registry. `last_seen_at` is advisory (updated on
  `/api/auth/me` and on the list fetch, not on every API
  call, so no file write per request).
- **UI:** `/account` shows the caller's own sessions
  (Gerät | IP | Angemeldet seit | Zuletzt aktiv | Aktionen,
  "Diese Sitzung" badge, per-row "Abmelden"); `/users` shows
  the same list in an expandable row per user (one row open
  at a time, fetched lazily on expand, manager/superadmin
  only for other users).

The installer and `update.sh` pre-create the registry file
owned by the backend user, mode 600
(`_web_ensure_sessions_file` in `lib/web.sh`) — the same
BASE-710 trap as the revocations file: the backend can never
create files in BASE itself.

### First login and forgot password

- **Initial superadmin credentials (random, shown once):**
  username `superadmin`, e-mail `superadmin@local`, and a
  RANDOM initial password (CSPRNG, 16 chars) generated on
  first GUI activation — there is no documented default
  password. The installer shows the credentials once, at the
  end of the install (final summary; on abort, the exit
  handler prints them instead). Only when no users exist yet;
  an existing superadmin is never regenerated. `superadmin@local`
  is a placeholder, not a real address. The agent logs a
  reminder once at the first GUI start (no password in the
  log), and never again.
- **No forced change anymore (0.2.11, Alex 2026-12-10).**
  After the first login the user lands on the dashboard like
  everyone else — no forced redirect to `/change-password`, no
  gate, no skip flow. Instead the dashboard shows a dismissible
  warning alert (`securityAlert.*` in `dashboard.json`) while
  the initial password (`must_change_password=1`) and/or the
  placeholder e-mail are still active: it links to the
  password change (Security page, Passwort tab — the stepped
  modal) and, when the e-mail applies, to the e-mail tab on
  `/account`. Dismiss hides it for the current session only
  (sessionStorage, cleared on logout); the next login shows it
  again until the password and the e-mail are fixed.
  `must_change_password` clears on a password change; the
  e-mail condition clears on an e-mail change.
- **The `/change-password` page stays** as the voluntary
  password-change route (reachable from the Security page and
  from the dashboard alert). It still asks for a real e-mail
  while the account has the placeholder address, so both can
  be fixed in one go — e-mail first, then password, because a
  password change revokes the session.
- **E-mail is required for every user.** `users.email` is NOT
  NULL + unique (case-insensitive: stored lower-cased). Every
  creation path requires a valid e-mail: `wireguard user create`
  (CLI) and `/users` (GUI). The initial superadmin with
  `superadmin@local` is the one documented exception. An e-mail
  can never be cleared to empty, and a duplicate (ignoring
  case) is rejected. Changing your own e-mail is allowed
  (`email:update`); changing another user's e-mail needs
  `users:update`.
- **Forgot password, two paths.** When SMTP is configured (see
  Settings below), `/forgot-password` asks for the user's
  e-mail and the backend sends a reset link/token (the same
  one-time, 1-hour, single-use reset token as the CLI flow —
  there is no second token type). The response is always the
  same generic "check your inbox" message, whether the address
  exists or not — no user enumeration. When SMTP is NOT
  configured, the page says so clearly and falls back to the
  CLI-token path: the operator creates a one-time token with
  `wireguard user reset-password <username>` (printed once, valid 1
  hour, single use) and hands it to the user out of band; the
  same `/forgot-password` page accepts username + token + new
  password. A superadmin can also issue the same token from the
  GUI: `/users` → "Reset password" calls
  `POST /api/users/:username/reset-token`, which is the same
  agent flow (`createResetToken`, same 1-hour single-use token,
  same `/api/v1/auth/reset-password` endpoint that consumes
  it). The token is shown once in the UI and never logged.
- No self-registration anywhere. New users are created by a
  manager or superadmin on the `/users` page, or via
  `wireguard user create` on the server. A WireGuard peer is never a
  user. New roles are data: `wireguard user create-role <role>
  --permissions <p1,p2,...>` registers a role in `users.db`;
  the GUI role dropdown offers only the four standard roles.

### User management (`/users`, manager + superadmin)

The `/users` page is the GUI alternative to `wireguard user ...`:
same `users.db`, same rules, no separate user store. It lists
username, role, e-mail, created date, must-change-password flag
and last login (stamped by the agent on every successful login),
and offers create (username + role + required e-mail +
optional password; a generated password is shown once), change role and
e-mail, delete (confirm dialog; never yourself, never the last
superadmin — the agent enforces both and the UI surfaces its
error) and reset password (issues a one-time token, see above).
Row actions (Rolle ändern / Passwort zurücksetzen / Löschen)
are icon-only on a phone and icon + text on a wider screen —
one shared `ActionButton` component (`hidden sm:inline` label,
always `aria-label` + `title`), not per-page copy-paste (0.2.10,
Alex: "Mobile fände ich Icons auf den action Buttons besser!
Am Computer bzw mit mehr Platz gerne Text!"). Each row expands
to that user's GUI sessions (device, IP, since, last active,
per-session "Abmelden"; see "GUI sessions" above) — one row
open at a time, fetched lazily on expand.
The master user shows a "Master" badge and his edit/delete
buttons are disabled — he cannot be deleted, his role cannot be
changed and other admins cannot edit his profile (see
`docs/SECURITY.md`, "Master user"); no second superadmin can be
created. The sidebar link is visible only to roles with `users:read`;
other roles get a translated 403 page and no link. Every action
goes Express → agent with the Dual-Check (one permission per
action: `users:read/create/update/delete/reset-password`) and is
audit-logged by the agent (`user-create`, `user-role-change`,
`user-profile-change`, `user-delete`, `user-reset-token`).

The CLI stays the fallback/operator path: `wireguard user create |
list | set-role | set-email | create-role | list-roles |
reset-password | delete` (root, only when `GUI_ENABLED=yes`).
Role changes from the CLI use the same `updateUserRole` guard
as the GUI, except the self-change guard (the CLI runs as root,
there is no actor).

### Own account (`/account`, every role)

`/account` is the one page every logged-in user sees, split
into tabs (Profil | E-Mail | Darstellung, shared `Tabs` bar,
0.2.11): their username, role, created date and last login,
plus forms for their username (`profile:update` — validated
like on creation, unique across users; the session cookie is
re-issued with the new name), their display name
(`profile:update`), their e-mail (`email:update`, validated,
unique across users). The routes act on the session user only
— there is no way to address another user's account here. A
`user` role can change nothing except this page and
`/security`.

**Appearance (0.2.10, model reworked in 0.2.16, header
shortcuts added in 0.2.18).** The theme toggle (Hell / Dunkel /
Automatisch) and the language switcher moved from the topbar
to `/account` in 0.2.10 (Alex: "Topbar ist mir zu voll") —
and came BACK into the header in 0.2.18 (Alex: the GUI uses
the TailAdmin layout as-is), as shortcuts for the SAME
server-bound preferences: the header toggle cycles the theme
and saves via `api.updatePreferences`, the user menu's
"Sprache" submenu saves the language the same way. The full
selects stay on `/account` (Darstellung tab) — two controls
for the same stored values, never two different settings.
Since 0.2.11 the Appearance section lives in the Darstellung
tab.

Language and theme are TWO scopes, symmetric (0.2.16, Alex
2026-12-11 — the Account control and the Settings control used
to be the same `LanguageSwitcher`, and they must not be):

- **USER preference** — per-user, stored with the user data in
  `users.db` (`language` / `theme` columns, `''` = app
  default), edited on Account > Appearance ("Deine Sprache" /
  "Dein Theme", each with an "App-Sprache" / "App-Theme"
  option). The hints say they apply only to this user's own
  account. Saved server-side through the own-account update
  path (`PATCH /api/v1/account/profile`, agent validates
  against allowlists); the scope is visible in the UI, not
  just in the docs.
- **APP default** — `APP_LANGUAGE` (default `en`) on Settings >
  General, `APP_THEME` (default `light`) on Settings >
  Appearance, superadmin only via the settings API. The hints
  say they are the app-wide default, NOT per-user.

Resolution order (same for both): logged in → user value,
else app default when the user chose app/empty; before login
(login page) → app default; final fallback en / light. The
public `GET /api/branding` returns `app_language` +
`app_theme` next to the title and logo URL, so the login page
renders in the app default.

**One-time adoption:** a user with a stored `wg-lang` /
`wg-theme` in the browser (from before 0.2.16, when both lived
only in `localStorage`) and no server value yet gets the local
value adopted into their user record on the first login after
0.2.16. An existing server value is never overwritten with a
local one. `localStorage` is then only the adoption source —
it is NOT the pre-login fallback anymore, and resolved values
are deliberately NOT mirrored back into it (mirroring would
re-adopt on the next login and silently turn "follow the app
default" into a frozen personal value).

**LanguageSwitcher** survives only on the login /
forgot-password pages, as a temporary pre-login choice
(`persist={false}`): it changes the language in memory and
never persists. The theme toggle on the login page is likewise
temporary (local state only).

### Security page (`/security`, every role)

Own route + sidebar entry (shield icon, vendored Lucide
path) under "Konto", for every logged-in user (route guard:
`account:read`, same as `/account`). Tabs (0.2.11, shared
`Tabs` bar): Sitzungen | Passwort |
Zwei-Faktor-Authentifizierung.

- **Sitzungen:** the caller's own GUI sessions — the same
  `SessionList` as on `/users`, with the "Diese Sitzung"
  badge and a per-row "Abmelden"; revoking the current
  session logs the user out. Moved here from `/account`
  (0.2.11); the `/users` expandable rows stay. See "GUI
  sessions" above.
- **Passwort:** a button that opens a stepped modal (0.2.11
  amendment, Alex: "in sicherheit einen button .. der ein
  modal mit steps öffnet .. erster step current password ..
  2ter stepp neues pw .. 3stepp neues password wiederholen!"):
  step 1 current password, step 2 new password, step 3 repeat
  — validated per step with the same rules as the change page
  (current required, new min 8 chars, repeat must match),
  back/next navigation between steps. On success the flow
  matches the page exactly (change API, logout, toast,
  redirect to `/login`). The `/change-password` page itself
  is unchanged — it stays as the voluntary change route (the
  first-login force was removed in 0.2.11; the dashboard warns
  instead); the modal is only a second entry point for voluntary
  changes from `/security`.
- **Zwei-Faktor-Authentifizierung (0.2.13, TOTP):** the real
  tab — status (enabled/disabled; required by the policy or
  optional), setup wizard (QR code + manual key + code confirm;
  backup codes shown once, 10 codes), disable (current password
  + valid code — both factors, because disabling removes a
  security control) and backup-code regeneration (TOTP code
  only — a backup code cannot mint new backup codes). Enabling
  or disabling revokes the user's other sessions (the current
  one stays). Status comes from `GET /api/account` (agent),
  never from the session payload. See `docs/SECURITY.md` and
  `docs/AGENT.md` for storage, policy and the login state
  machine.

### Settings (`/settings`, superadmin writes)

Settings are editable in the GUI — the alternative to editing
`installer.conf` by hand. The page is split into tabs
(General, Network, Server, E-Mail, Appearance), one section
visible at a time — the same fields, hints, validation and
save buttons as before, only the presentation changed (0.2.6:
the stacked cards made the page feel overloaded). The
Overview tab is gone (0.2.8): its read-only config duplicated
the Server page Details card, so its three unique rows (agent
bind address, GUI enabled, agent version) moved there — the
rest is not repeated anywhere. The restart note sits as a
footnote below the tabs, visible on every tab. Express never
writes the file itself; `POST /api/settings` goes to the agent, which
validates every value, writes `installer.conf` atomically
(backup in `<base>/backups/` first), applies IP forwarding
live, and reports what needs a restart. See the table below
and `docs/CONFIGURATION.md` for the key list.

Tabs persist in the URL (0.2.15): the active tab lives in
`?tab=<id>` through the shared `usePersistentTab` hook, on all
four tabbed pages (Settings, Account, Security, Server) — a
reload keeps the tab and the URL is shareable (the existing
`?tab=` deep links keep working). An unknown tab id, or an id
of a tab the user cannot see (permission-gated Settings tabs),
falls back to the default tab, never a blank page. URL over
localStorage, deliberately: the tab is part of the address, so
it survives reloads and can be linked to; tab changes use
`replace`, so switching tabs does not fill the browser history.

Tabs are PILL tabs (0.2.16, Alex 2026-12-11): the shared
`Tabs` component renders each tab as a rounded-full button —
active pill filled brand-500 with white text, inactive pills
on a subtle muted background with gray text and a visible
hover state, readable in light and dark themes. Responsive:
on wide screens the pills sit side by side in a row
(wrapping, so a long tab list never gets cut off or forces
page-level sideways scrolling); on a phone they stack
vertically, each pill full width. Same component API, same
aria roles — all tabbed pages get the new look at once.

Tabs-to-content spacing + divider (0.2.18, Alex
2026-12-11): the shared `Tabs` component owns the WHOLE
spacing — pill row, then a subtle divider directly under it,
then the content. Uniform on every tabbed page: 8px pills →
divider (`mt-2`) + 8px divider → content (wrapper `mb-2`) =
16px total, the value the good pages already had. The
divider is `border-gray-200` in light mode and
`border-gray-800` in dark mode (the same TailAdmin border
tokens as the sidebar and the table row borders). Pages must
NOT add their own margin between `Tabs` and the content:
the Settings page keeps its `Tabs` OUTSIDE the save form,
because the form's `flex flex-col gap-4` doubled the 16px
(32px tabs-to-content on Settings vs 16px everywhere else)
— that was the inconsistency Alex saw. All four tabbed
pages (Settings, Account, Security, Server) render the
shared `Tabs` with nothing between it and the content.

## Header, sidebar, user menu: TailAdmin layout as-is (0.2.18)

Standing rule (Alex 2026-12-11: "Dabei dachte ich es ist
klar das du alles von dem Layout nutzen sollst"): the GUI
uses the TailAdmin template's layout components as they are
— the vendored `ui/dropdown`, `ui/select`, `menu-item`
utilities and icons in `web/frontend/src` — no custom
lookalikes, no rebuilt header/sidebar/user menu. The audit
against the TailAdmin demo (Alex 2026-12-11, 5 screenshots)
found these deviations, and this is what happened to each:

- **Header theme toggle — ALIGNED.** The header now has
  the template's sun/moon toggle (SunIcon in dark mode,
  MoonIcon in light mode, same as the login page). It cycles
  Hell -> Dunkel -> Automatisch (same cycle and
  `switchToDark` / `switchToAuto` / `switchToLight` labels
  as the login page) and saves the SERVER-bound user
  preference via `api.updatePreferences` + applies it
  immediately — a shortcut for the same setting as Account
  > Darstellung, not a second one. Prefs are re-read when
  the user menu opens and before each cycle, so a change
  made on the Account page never leaves the header stale.
- **User menu — ALIGNED.** The dropdown header shows name
  (display name, else username) + e-mail (was username +
  role), then "Profil bearbeiten" (`/account?tab=profile`),
  "Kontoeinstellungen" (`/account`), a "Sprache" submenu
  (the template's `DropdownMenuSub` + `RadioGroup` /
  `RadioItem`, Deutsch / English / Русский with a check on
  the current language — same server-bound preference,
  applied immediately, no localStorage write), and
  "Abmelden" (destructive, as before). New i18n keys
  `userMenu.editProfile` / `userMenu.accountSettings`
  (de/en/ru); `language` and the `switchTo*` labels already
  existed.
- **Sidebar — AUDITED, no change (0.2.18); icon-collapse
  implemented in 0.2.19 (see below).** Grouped nav with
  section labels (Menü / Verwaltung / Konto), icons and the
  template's `menu-item` active state — already the
  template's structure. No collapsible submenus: no page has
  children. No "NEU" badges: nothing to badge.
- **Notification bell — LEFT OUT.** There is no
  notification data behind it, and no notifications system
  is built in this version. A bell showing nothing (or fake
  entries) would be dead UI.
- **Topbar search — LEFT OUT.** There is no search feature
  behind the "Suchen oder Befehl eingeben..." field.
- **"Support" menu item — LEFT OUT.** There is no support
  target to link to; a dead link stays out.

### Sidebar collapse: icon rail on desktop (0.2.19)

Alex clarified the sidebar point (2026-12-11): in the
TailAdmin preview the sidebar collapses on the PC to an
icon-only rail — and that is what he wants. Implemented
with the template's own layout behaviour, no new component:

- **Desktop only (xl and up).** The header hamburger toggle
  (next to the app title, desktop-only) collapses the
  290px sidebar to the 90px icon rail and expands it
  again, with the template's width transition; the content
  padding follows. Collapsed state: logo icon only (no
  wordmark), section headings become the template's "..."
  marker, category icons stacked vertically, the active
  category icon in a filled brand pill, all other icons
  plain muted, labels as tooltips (`title` + `aria-label`).
  Nav content and permission gating are identical in both
  modes; there are still no submenus and no badges (nothing
  to show).
- **Mobile is unchanged** (Alex 2026-12-11: "Mobil ist es
  aber nach wie vor so wie es war! Das mit den Icons ist
  nur am PC .. bzw auf grossen Displays"): the slide-over
  drawer via the header hamburger always renders expanded.
  The collapse is gated behind the desktop breakpoint, so
  a persisted collapsed state can never produce an icon
  rail at phone width.
- **Persistence:** the collapsed state lives in
  `localStorage` (`wg-sidebar-collapsed`,
  `lib/sidebarState.ts`) — a device/view preference, NOT
  one of the server-bound account settings like language
  and theme (0.2.16). The same user on a second machine
  starts expanded there. Missing/unreadable storage means
  expanded.
- **Mobile drawer toggle (0.2.20):** the header hamburger
  TOGGLES the drawer — tap opens, tap again closes, exactly
  like the backdrop click (Alex 2026-12-11: "Sidebar lässt
  sich über das Icon zwar öffnen aber nicht mehr schließen.
  Das muss genauso gehen wie klick außerhalb, der geht.").
  The header (`z-50`) sits above the drawer backdrop
  (`z-40`), so the hamburger stays tappable while the drawer
  is open; the old handler only ever set the state to open.
  Where the states live: the mobile drawer open state is
  in-memory React state only (not persisted, resets closed
  on every load); only the desktop collapsed state persists
  in `localStorage` (`wg-sidebar-collapsed`).

The login page keeps its own temporary toggles (it has no
header): language switcher with `persist={false}` and the
theme cycle button.

The agent's rewrite of `installer.conf` preserves the file's
mode and owner/group (0.2.15): the installer grants the
`wireguard-gui` group read access (`root:wireguard-gui` 0640),
and an atomic rewrite with a fresh 0600 file destroyed that
grant — after any GUI settings save the backend could no longer
read the file (a saved `TRUST_PROXY=yes` read back as "no", and
a GUI restart crashed until `wireguard gui on` re-granted the
file; live incident 2026-12-11). When the backend cannot re-read
the file it now logs a warning instead of silently serving the
stale startup config.

| Setting | What it does | Takes effect |
|---|---|---|
| `APP_TITLE` | Display name in the GUI header/title | Immediately (frontend re-reads `/api/settings`) |
| `APP_LOGO_URL` | URL of a logo image, shown in the sidebar header and on the login page (empty = the bundled shield logo); a failing image falls back to the shield too | Immediately (frontend re-reads `/api/settings`) |
| `APP_URL` | Public URL the GUI is reachable at; basis for links shown to users | Immediately |
| `APP_LANGUAGE` | Default language of the app (0.2.16, General tab): `de` / `en` / `ru`. Shown on the login page and for users without their own language (or who chose "App-Sprache") | Immediately |
| `APP_THEME` | Default theme of the app (0.2.16, Appearance tab): `light` / `dark` / `auto`. Shown on the login page and for users without their own theme (or who chose "App-Theme") | Immediately |
| `SPINNER_COLOR` | Loading-spinner color (0.2.21, Appearance tab): `brand` (default) / `green` / `red` / `amber` / `violet` / `cyan`. Applies app-wide incl. the login page (via public `/api/branding`); unknown values fall back to `brand` | Immediately |
| `ENDPOINT` | Public endpoint for clients (`host:port`) | Immediately (the CLI reads `installer.conf` fresh on every run) |
| `CLIENT_DNS` | DNS server in client profiles | Immediately, for newly created profiles |
| `IP_FORWARDING` | Kernel IPv4 forwarding (`sysctl`, as `install.sh` does) + persistent `sysctl.d` file + NAT `PostUp`/`PostDown` rules in `wg0.conf` | Kernel flag immediately; NAT rules after a WireGuard interface restart |
| `TRUST_PROXY` | Trust `X-Forwarded-*` headers from a reverse proxy | After a GUI backend restart |
| `GUI_BIND` | Backend bind address (localhost or private IP only, never `0.0.0.0`) | After a GUI backend restart |
| `GUI_PORT` | Backend port (not 51820) | After a GUI backend restart |
| `AGENT_PORT` | Agent port (not 51820, not the GUI port) | After an agent + GUI backend restart |
| `SMTP_HOST` | SMTP server for password-reset e-mails (empty = no e-mail) | Immediately (the mail module re-reads config on every send) |
| `SMTP_PORT` | SMTP port (default 587) | Immediately |
| `SMTP_USER` | SMTP login user (empty = no auth) | Immediately |
| `SMTP_FROM` | Sender address for reset/test e-mails | Immediately |
| `SMTP_SECURE` | TLS mode: `none`, `STARTTLS` or `TLS` | Immediately |

The SMTP settings have a dedicated card on the settings page:
host, port, user, from, TLS mode, plus a password field with a
"password set / not set" indicator — the stored value is never
shown. The password itself is **not** a setting and is never
written to `installer.conf`: it lives in `<base>/smtp-password`
(mode 600, same pattern as the agent token and the identity
secret) and is set/changed via `POST /api/settings/smtp-password`
(superadmin, `settings:write`). The settings API returns it
masked/absent, never the value, and it is never logged.
"Send test e-mail" (superadmin, with confirm, rate-limited to 5
per 10 minutes, audit-logged) sends a test mail to the
superadmin's own e-mail and reports success/failure with the
real SMTP error (without leaking credentials).

The **Appearance** tab (0.2.6) holds `APP_LOGO_URL`: a URL
pointing at a logo image, validated like `APP_URL` (http(s)
only, empty = no logo), with a live preview next to the field
— the image when it loads, the bundled shield logo
(`web/frontend/public/logo.png`, 0.2.11) when the field is empty
or the image fails to load. The shield is also the favicon
(`<link rel="icon">` in `index.html`). The logo is used wherever
the logo appears today: the sidebar/header logo and the
branded panel on the login page. The setting loads from the
settings API (no new endpoint for logged-in use); the public
`GET /api/branding` endpoint (no session) returns the title
and logo URL for the login page. There is no file-upload flow
yet — that would need multipart handling, file storage and
serving; follow-up candidates are a file upload, a favicon
URL and a server-side default theme. Since 0.2.16 the tab also
holds `APP_THEME`, the app-wide default theme (see "Appearance"
under `/account` for the user/app split), and since 0.2.21
`SPINNER_COLOR`, the loading-spinner color with a live preview.

**Loading spinner (0.2.21):** ONE generic `Spinner` component
(`web/frontend/src/components/ui/spinner.tsx`) for every
loading state — a colored border ring (Material-Tailwind
style), customizable per usage: `size` (sm/md/lg), `label`
(WHAT is being loaded, e.g. "Loading settings…" /
"Loading audit log…", i18n de/en/ru), `percent` (renders
inside the ring as a determinate arc + percentage — ONLY for
callers with real progress; plain API loads get the
indeterminate ring, never a fake percentage) and an optional
per-usage `color` override. With a label it renders CENTERED
in its area, label below the ring — the page/table loading
pattern everywhere (Settings, Audit, Users, Clients,
ClientDetail + history, Dashboard, Server, Account, Security,
Sessions, 2FA setup, app start); the login submit button uses
the small inline variant. The ring color is the
`SPINNER_COLOR` appearance setting, applied as the
`--spinner-color` CSS variable from `/api/branding` (public,
so pre-login too) and cached in localStorage
(`wg-spinner-color`) so the first loading state already uses
it; palette + brand fallback in `lib/spinnerColor.ts`.

The save response carries `restart_required: {gui, agent,
interface}` plus `applied` / `apply_failed` lists. When
`IP_FORWARDING` cannot be applied (e.g. `sysctl` fails), the
value is still saved — the file is the source of truth — but
the UI shows "saved, application failed: <reason>", never a
plain success.

**Restart is a separate, confirmed action.** After a save that
needs one, the page offers "Apply restart", which calls
`POST /api/settings/restart-services` (superadmin,
`settings:write`, Dual-Check). The agent schedules
`systemctl restart wireguard-gui wireguard-agent` 500 ms after
the response, so the response itself is never cut off. The
restart does not log the operator out; the GUI is briefly
unreachable. Nothing restarts automatically after a save.

**Not editable in the GUI, on purpose:** `AGENT_BIND` (the
agent stays localhost — the field is shown locked, and the API
rejects any change with 400 `not_editable`), `BASE` (it moves
data — a server-side operation, never a silent GUI edit),
`WG_IF` / `NETWORK_CIDR` /
`SERVER_IP` / `LISTEN_PORT` (they change the tunnel itself; a
wrong value strands every client), `GUI_ENABLED` (use
`wireguard gui on/off`). `STORAGE_MODE` is not a setting anymore: file
storage is the only client storage, and an old `STORAGE_MODE`
line in `installer.conf` is ignored (unknown key). Unknown keys
answer 400 `unknown_setting`.

**Reverse proxy:** `TRUST_PROXY=yes` only makes Express trust
the `X-Forwarded-*` headers so the GUI sees the real client IP
behind nginx/Traefik. No nginx configuration is generated or
changed — that stays the admin's job. There is no base-path /
URL-prefix setting: a sub-path deployment needs a build-time
Vite base plus a router basename, which the GUI does not
manage; the admin configures the proxy prefix manually.

**SSE streaming (0.2.16):** the Live-Konsole tab streams
`GET /api/server/logs/stream` (Server-Sent Events). A reverse
proxy in front of the GUI must NOT buffer this endpoint
(`proxy_buffering off` in nginx, or the equivalent) — with
buffering on, the stream arrives in chunks or not at all, and
the console looks dead while the services are logging.

**Live-Konsole states + pending filters (0.2.17):** the stream
connects on open; the initial badge is "connecting" (warning),
never the misleading "disconnected" of 0.2.16. A stream that
never opens shows a visible error with a Retry button (fresh
EventSource); a drop after a successful connect goes back to
"connecting" (EventSource retries by itself). Service and Level
are PENDING selections: changing a select does not restart the
stream — "Apply filters" applies the pending values and
restarts it, "Reset filters" restores gui,agent / info and
restarts with those (same button styling as the Audit page).
Applying clears the lines, so no stale lines from the previous
service/level mix in.

**Live-Konsole filter box (0.2.20):** the console's filter
controls (Services + Level selects + Apply/Reset) live in the
SAME generic `FilterBar` as Audit/Clients/Logs/Users/Sessions
— collapsed behind the "Filter" disclosure (active-count badge
for non-default pending selections) on mobile, always open
side-by-side in flex on desktop (PC / large displays). Alex
2026-12-11: "Warum ist hier der Filter nicht einblendbar bzw
ausblendbar ..? So wie auf den anderen Seiten? Filter soll nur
am PC bzw auf grossen Displays offen sein." Pause / Clear /
Auto-scroll and the connection badge are STREAM controls, not
filters: they stay always visible below the FilterBar, never
hidden in the collapsible box. Apply/Reset semantics are
unchanged (pending selections, Apply disabled while nothing is
pending, Reset restores gui,agent / info, applying clears the
lines and collapses the box on mobile, like Audit).
Filter-control inventory (0.2.20): every list filter in the
frontend now uses the generic FilterBar — Audit, Clients,
Server Logs, Users, Sessions, ClientDetail history and the
Live console. All remaining `Select`/`Input` usages are form
fields (settings, account, create/edit dialogs, login,
language switcher), not list filters; no search input exists
outside the generic `FilterSearch` (suite-asserted).

## i18n (languages)

The GUI is translated with **react-i18next + i18next** (the
standard choice; a hand-rolled loader would have duplicated
its fallback/plural machinery for no benefit). Translation
files live as JSON, organised by language and namespace:

```text
web/frontend/src/locales/<lang>/<namespace>.json
  <lang>:      de | en | ru
  <namespace>: common | auth | dashboard | clients | server | settings | users | account | security | audit
```

- **Default language is English** when nobody has chosen one.
  The language a user reads is resolved per user (0.2.16):
  the user's stored language, else the app default
  (`APP_LANGUAGE`, Settings > General), else English; before
  login the app default applies. **English is the fallback**
  for missing keys.
- **Russian is fully translated** (all namespaces, same key
  set as de/en) — written by the agent, not by a native
  speaker; native review is welcome. Nothing in `ru/` is
  machine-filled placeholder text pretending to be a
  translation.
- Files are lazy-loaded per language and namespace (dynamic
  `import()` in `src/lib/i18n.ts`, code-split by Vite): only
  the active language is ever fetched.
- The language switcher lives only on the login /
  forgot-password pages, as a temporary pre-login choice — it
  never persists (0.2.16). A logged-in user changes their
  language on Account > Appearance (stored with the user);
  the app default lives in Settings > General.
- All user-visible strings come from the locale files. The
  intentional exceptions are: brand/product names
  ("WireGuard", "WireGuard Installer" as the default app title,
  `wireguard user create`), the confirm word `YES` (the same word in
  every language, matching the CLI), and developer-only error
  strings thrown when a hook is used outside its provider
  (never shown in the UI).

**Adding a language:** create `src/locales/<code>/` with one
JSON file per namespace (copy `en/` as a template), add the
language to `SUPPORTED_LANGUAGES` in `src/lib/i18n.ts` — the
switcher picks it up automatically, no other code change is
needed. **Missing keys:** at runtime a missing key falls back
to English (`fallbackLng: 'en'`); in development a console
warning is logged. `tests/i18n-check.js` (part of
`tests/run.sh`) fails the suite when `de` and `en` differ by
even one key, so a new string must be translated into both
before it ships. A missing `ru` key is allowed (it falls back
to English) but is reported by the check, so the gap stays
visible.

## Filter + Pagination: generic, opt-in (0.2.17)

Filter and Pagination are GENERIC, standalone components —
usable with or without a table — and `DataTable` composes
them. They are OPTIONAL per table: a page opts in by passing
`filters` and/or `pagination` to `DataTable`; a plain
`DataTable` has neither.

- `FilterBar` (`web/frontend/src/components/FilterBar.tsx`):
  the collapsible filter box — on small screens it starts
  COLLAPSED behind a "Filter" disclosure button (active-filter
  count as a badge), from `sm` up it is always open with the
  fields side-by-side in a flex row with wrapping. `FilterSearch`
  / `FilterSelect` are the shared field blocks. With `onSubmit`
  it renders a `<form>` (Apply/Reset inside, Audit pattern);
  without it the search applies on every keystroke.
- `PaginationControls` (`web/frontend/src/components/Pagination.tsx`):
  "Seite X von Y · N Einträge" + per-page select (25/50/100,
  the Audit pattern) + Zurück/Weiter. `idPrefix` keeps the
  per-page select id unique when several instances share one
  page.
- Hooks: `usePagination` (page/perPage state, per-page change
  resets to page 0, out-of-range pages clamp) and `useFilter`
  (query + memoised filtered list over a pure matcher from
  `web/frontend/src/lib/tableFilters.ts`); pure pagination math
  in `web/frontend/src/lib/pagination.ts`.
- **One shared look:** the same components define the filter
  and pagination look on every page — identical filter bar
  styling, identical pagination controls, identical spacing and
  behaviour everywhere. Pages must NOT restyle them locally:
  no per-page filter/pagination CSS, no per-page copies of the
  controls. If a page needs a different filter, it adds a field
  to the shared bar; it does not build its own bar.

**Opt-in rule:** every LONG, growing table opts in to filter +
pagination; small fixed tables stay plain. Opted in: Audit
(server-side, default 50/page), Clients (search by name/IP),
Server Logs (search + source SELECT), Users (search by
username/e-mail/role + online-status SELECT + role SELECT,
0.2.21), Sessions (search by
device/browser/OS/IP), ClientDetail history (standalone
`FilterBar` WITHOUT a table over the last connections, capped
at 5, no pagination — the reuse-without-a-table case). Plain:
Server Details (fixed Eigenschaft | Wert property list),
ClientDetail details table (fixed property list), Dashboard
summaries (bounded lists linking to the full pages).

**List action row (0.2.21):** page-level LIST actions (Server
Logs Refresh, Users Add user, Clients Add client) render in
ONE left-aligned action row BELOW the FilterBar and directly
ABOVE the table — the same spot on every list page, via
`DataTable`'s optional `actions` prop. They never sit
top-right in the page header (Alex 2026-12-11, marked on
desktop screenshots). Header actions that are not list
actions stay in the `PageHeader`: Server start/stop/restart/
sync (lifecycle for the whole page, not one table) and
ClientDetail Back/Revoke. Audit Apply/Reset live inside its
FilterBar form; Dashboard "show all" is a card footer link.

**Users filters (0.2.21):** search + online status (All /
Online / Offline) + role (All + superadmin / developer /
manager / user), all generic `FilterSelect` fields in the
shared FilterBar; matchers `matchUserStatus` / `matchUserRole`
in `web/frontend/src/lib/tableFilters.ts`. A GUI user is
**online** when they have at least one active session — not
expired and not revoked (token hash in the revocation list,
or issued before the user's last password change/reset). The
session registry is Express-side, so Express derives the
boolean (`onlineUsernames` in `web/server/lib/sessions.js`)
and adds `online` to each user in the `GET /api/users`
response; only the boolean is exposed, no session details,
and the `users:read` permission gate is unchanged.

**Client detail tabs (0.2.21):** `/clients/:name` uses the
shared `Tabs` component with `?tab=` persistence
(`usePersistentTab`): **Details** (details table + client
profile/QR) and **History** (7/30/90-day range, stats,
traffic chart, last connections with their standalone
FilterBar). Stacked full-width pills on mobile like every
tabbed page; Back/Revoke stay header actions.

**Audit filter rules (0.2.17):** From/To are FOUR native
inputs (date + time per side), not `datetime-local` — on
Android the combined wheel opens one date+time picker, while
separate inputs open the native calendar / clock. Default
window: the last 12 hours (From = now−12h, To = now,
pre-filled). Editing ONLY a time keeps the current date
(today) for that side; editing ONLY a date keeps the 12-hour
span (the times stay, only the day moves). A partial edit
never widens the window to a whole day and never jumps to a
wrong date. Pure helpers: `web/frontend/src/lib/auditFilters.ts`
(unit-tested, incl. the midnight crossing).

**Native date/time look (0.2.18):** the inputs are the shared
TailAdmin `Input`, so background, border, radius, padding and
focus ring already match every text input. The picker
indicator and popup follow the theme through ONE global rule
in `web/frontend/src/index.css` (`@layer base`):
`:root { color-scheme: light; }` and
`:root.dark { color-scheme: dark; }` — the `.dark` class on
`<html>` comes from `lib/theme.ts`, so the scheme follows the
resolved theme (user, else `APP_THEME`, else light; "auto"
follows the OS). The icon colours ALWAYS follow the theme, in
BOTH directions (Alex 2026-12-11: "die icons farben müssen
sich immer nach dem theme richten!!"): light mode renders
dark icons, dark mode renders light icons, switching the
theme flips them — never a fixed colour, never a one-way fix.
Without it the browser rendered the native controls in the
light scheme: black indicator on the dark input, light popup
in dark mode (Alex 2026-12-11). No
per-page date/time styling exists; deliberately no
`filter: invert()` on the indicator (under `color-scheme:
dark` Chromium already renders it light). Not visually
verified in the build VM (no browser there) — live check on
node1 in both themes stays owed.

**Audit actor + details (0.2.17):** an empty stored actor
renders as "system". Installer/updater/migrator write audit
rows as actors (`install`/`installer`, `update`/`updater`,
`migrate`/`migrator`); the agent passes the real username as
`client` where it used to pass `''` with `by=` in the detail.
There is no Details column in the table: one action button per
row opens a modal with the details as a key/value list — JSON
object strings (new rows) parse directly, legacy `key=value`
strings parse best-effort with a raw fallback. The modal works
at 390px (scrollable content).

## Routes

| Route | What it shows / does | Permission |
|---|---|---|
| `/login` | Login form — TailAdmin-style split sign-in (0.2.6): form on the left on a plain background (no card), dark-navy branded panel with grid pattern on the right, theme toggle on the page. Deliberately no Google/X buttons, no Sign Up link, no "Back to dashboard" link and no "Keep me logged in" checkbox (see below). | — |
| `/forgot-password` | Reset by e-mail when SMTP is configured (generic "check your inbox" response); CLI-token form as fallback when SMTP is not configured. | — |
| `/change-password` | Voluntary password-change page (password + e-mail away from `superadmin@local` while the placeholder is still set); also reachable from the Security page (stepped modal). | logged in |
| `/` | Dashboard: server state, client count, connected clients, doctor issues (summary endpoint). | `dashboard:read` |
| `/clients` | Client table: generic FilterBar (search by name/IP) + generic PaginationControls (per-page 25/50/100), add, revoke (confirm), export. The Clients page is the proof case for the generic components: the same Filter box, Pagination and per-page select as the Audit page (0.2.17). Row actions (Details / Revoke) are icon-only on a phone and icon + text on a wider screen (shared `ActionButton`, 0.2.10). | `clients:read` / `create` / `delete` / `export` |
| `/clients/:name` | Client details, live status, profile export (confirm) + QR code + download. Connection history (0.2.7): sessions, total connected time, last connections and a traffic graph (7/30/90 days). The details card is a real table since 0.2.9 (Eigenschaft \| Wert, same DataTable as the Server Details — the public key cell wraps with break-all instead of nowrap, it is one long token). Tabs Details | History since 0.2.21 (shared Tabs, ?tab= persistence; Back/Revoke stay header actions). The last-connections list has a standalone FilterBar (search by date/duration, 0.2.17) without a table, capped at 5, no pagination. | `clients:read` / `delete` / `export` |
| `/server` | Server details (Details tab) and logs (Logs tab, one row per journal line: Zeit \| Quelle \| Meldung), live console (Live-Konsole tab, 0.2.16: SSE tail of `wireguard-gui` + `wireguard-agent` (+ `wg-quick@<iface>`), service + level filter, pause, auto-scroll, 500-line cap — a reverse proxy must not buffer the stream, see "Reverse proxy" above; 0.2.17: connecting/error states with Retry, pending Apply/Reset filters; 0.2.20: console filters in the generic collapsible FilterBar, stream controls always visible), start/stop/restart (restart needs confirm), sync, doctor. The raw `wg show` Status card was removed in 0.2.6 — it duplicated the Details card and the Clients page; the server-show API endpoint still returns the data (the CLI uses it). Details also shows the agent bind address, GUI enabled and the agent version (0.2.8, moved from the removed Settings Overview tab — the other Overview rows already lived here and are not repeated). Details renders as a real table since 0.2.9 (Eigenschaft \| Wert header, horizontally scrollable on mobile, values whitespace-nowrap so the endpoint never wraps letter by letter; the agent-bind note is a second line inside its value cell). Details is a FIXED property list: no filter, no pagination (0.2.17, opt-in rule). The Logs tab opts in to the generic FilterBar (search + source SELECT) + PaginationControls (0.2.17). | `server:read` / `start` / `stop` / `restart` / `logs` / `sync` / `doctor` |
| `/users` | User management: list, create, change role/e-mail, delete, reset password. Manager + superadmin; other roles get a 403 page and no sidebar link. Generic FilterBar (search by username/e-mail/role + online-status SELECT + role SELECT, 0.2.21; online = at least one active, not expired/revoked, session — boolean derived Express-side) + generic PaginationControls (0.2.17); Add user sits in the left-aligned action row below the FilterBar (0.2.21); the redundant outer Card with its duplicate title is gone (the PageHeader already carries it). Each row expands to that user's GUI sessions (0.2.10, `sessions:read` / `revoke`) — the shared `SessionList` has the same FilterBar (search by device/browser/OS/IP) + PaginationControls (0.2.17). | `users:read` / `create` / `update` / `delete` / `reset-password` |
| `/account` | Own account in tabs (Profil \| E-Mail \| Darstellung, 0.2.11): username, display name, e-mail. Appearance (own language + theme, stored with the user — "Deine Sprache" / "Dein Theme", each with an "App-…" option that follows the app default; 0.2.16, see "Appearance" above). Every role. | `account:read` / `profile:update` / `email:update` |
| `/security` | Own security in tabs (Sitzungen \| Passwort \| Zwei-Faktor-Authentifizierung, 0.2.11; real 2FA tab since 0.2.13): own GUI sessions with per-session logout, password-change button (opens the stepped modal), 2FA setup in a stepped modal (0.2.14: current password, QR + masked manual key, code, backup codes with a required saved-checkbox)/disable/backup codes. Every role. | `account:read` / `password:update` / `sessions:read` / `sessions:revoke` / `two-factor:update` |
| `/settings` | Server configuration, now editable (superadmin): tabs for General, Network, Server, E-Mail, Appearance, Security (0.2.13: the 2FA policy — optional / required for all / required per role). Tabs persist in the URL (`?tab=`, 0.2.15). The Overview tab was removed in 0.2.8 (its read-only config duplicated the Server page Details card); the restart note is a footnote below the tabs. General holds the app default language (`APP_LANGUAGE`, 0.2.16), Appearance the app default theme (`APP_THEME`, 0.2.16) — both app-wide defaults, NOT per-user. | `settings:read` / `settings:write` |
| `/audit` | Audit log (0.2.16, superadmin only): the viewer for the audit data the agent has written since the beginning. Real table (Zeit \\| Akteur \\| Aktion, plus a per-row Details button opening a modal with the details as a key/value list, 0.2.17 — no Details column anymore). Generic collapsible FilterBar (action dropdown, free-text search, From/To as four separate date/time inputs with a 12-hour default window, see "Filter + Pagination" above), generic PaginationControls (server-side, per-page 25/50/100, default 50). Empty actor renders as "system"; installer/updater/migrator write rows as actors (0.2.17). Sidebar entry in the admin group, visible only with `audit:read`. | `audit:read` |

Destructive actions (revoke, server restart, user delete) need
an explicit confirm in the UI (type `YES`, like the CLI) and
again at the agent (`?confirm=YES` / `{"confirm":"YES"}`).

The client profile export is the **only** response that carries
a private key, and only with an explicit confirm. It is shown in
the UI, downloadable as `<name>.conf`, and rendered as a QR code
for the WireGuard app — generated locally in the browser, the
profile never leaves the device. Private keys are never logged
anywhere.

## Frontend: TailAdmin, trimmed

The React app is built on the **TailAdmin React template**
([TailAdmin/free-react-tailwind-admin-dashboard](https://github.com/TailAdmin/free-react-tailwind-admin-dashboard),
v2.5.1, MIT) — the React version, **not**
`tailadmin-free-tailwind-dashboard-template` (HTML/Alpine.js).

Only the components this GUI uses were vendored into
`web/frontend/src/components/ui/` (see
`src/components/ui/README.md`): button, card, badge, table,
dialog, input, spinner, field, label, alert, separator, plus
`utils/cn.ts` and two icons. The theme in `src/index.css` is a
trimmed copy of the template's tokens (brand palette, theme
shadows), with a system font stack instead of a Google Fonts
import so the GUI works without network access.

Deliberately **not** vendored: the template's demo pages,
charts, maps, calendar, kanban, i18n and full icon set — ~40
dependencies and hundreds of files this GUI never uses. Our own
components (`Layout`, `DataTable`, `ConfirmDialog`, `Toast`,
`StatCard`, `QrCode`) and pages use the vendored primitives and
never duplicate them.

**0.2.6 frontend polish.** The Settings and Server pages use
a shared `Tabs` component (TailAdmin-style underline tabs,
active state brand-500 text/border, horizontally scrollable on
phones). The login page follows the TailAdmin sign-in demo:
split screen, form on the left on a plain background, dark-navy
branded panel with a grid pattern on the right (hidden below
the `lg` breakpoint). Deliberately **not** copied from the
demo: Google/X sign-in buttons (no OAuth here), a "Sign Up"
link (no self-registration — new users are created by the
server operator), a "Back to dashboard" link (there is no
dashboard before login), and a "Keep me logged in" checkbox —
that would need a real longer session lifetime, a security
decision that has not been approved, so no decorative checkbox
that does nothing. Modals follow the TailAdmin modal pattern:
wide form dialogs (`sm:max-w-2xl`), paired fields in a
two-column grid, a divider section where a modal has a second
block, and a light frosted overlay — one documented deviation
from the vendored dialog primitive: the overlay is
`bg-black/30` + `backdrop-blur-md` (`dark:bg-black/40`)
instead of the upstream `bg-black/50` + `backdrop-blur-xs`
(`dark:bg-black/70`), because over a dark page the upstream
overlay reads as a solid black wall (see
`src/components/ui/README.md`).

**0.2.7 client history.** The Client Detail page shows a
history section below Details/Profile: sessions, total
connected time, last connections and a traffic graph, with a
7/30/90-day selector. The data comes from the agent, which
samples `wg show dump` every 5 minutes into
`<base>/history.db` (one row per peer: sample time,
handshake time, rx/tx counters; rows older than 90 days are
pruned on every sample). History only accrues while the agent
runs — a fresh install has no data yet, and a gap in the
samples is a gap in the data, not a disconnection. A session
is a maximal run of samples whose handshake is at most
3 minutes old (the same rule as the live `connected` flag);
its length is estimated as (last − first) + one 5-minute
interval. WireGuard rekeys while connected, so counting
handshake advances would count rekeys, not sessions. Traffic
is per-interval deltas of the cumulative counters; a decrease
means the counters reset (interface restart) and is reported
as the current counter value, never negative. The graph is a
dependency-free SVG area chart (`TrafficChart.tsx`): the
TailAdmin demo charts use ApexCharts, but vendoring that
library for one small chart would add weight to an offline
GUI. Long ranges are bucket-averaged down to 240 points. The
endpoint is `GET /api/clients/:name/history?days=N`
(`clients:read`, Dual-Check like the other client routes);
it returns samples, stats and the traffic series and never
exposes private keys.

**User-facing copy (0.2.7).** The GUI shows no placeholder
texts: no CLI command syntax (`wireguard user ...`), no
internal file names (`installer.conf`, `users.db`,
`wg0.conf`, `*.sh`) and no server paths in any locale string
(de/en/ru). The login page no longer carries the
"no self-registration" note at all, and the forgot-password,
settings and users texts were reworded to say the same thing
without the command or file name. The first-login security
warnings are gone with the force (0.2.11): the dashboard alert
warns instead, and the skip keys were removed from `auth.json`
with the gate. Code comments and `docs/` may still mention
commands and files; they are not shown to the user.

**0.2.10 responsive action buttons and topbar cleanup.**
Table row actions use one shared `ActionButton` component
(`components/ActionButton.tsx`): the icon is always visible,
the label is `<span className="hidden sm:inline">` — icon-only
on a phone, icon + text from the `sm` breakpoint up — with
`aria-label` and `title` always set, so the icon-only state
stays usable with a screen reader and a tooltip. Used by the
Users table (Rolle ändern / Passwort zurücksetzen / Löschen),
the Clients table (Details / Revoke) and the session lists
(Abmelden). The topbar holds only the hamburger, the title
and the avatar user menu: the theme toggle and the language
switcher moved to `/account` (Appearance section, see above).
(0.2.18 reverses this in part on Alex's order to use the
TailAdmin layout as-is: the header toggle + the user menu's
"Sprache" submenu are back — shortcuts for the same
server-bound preferences, see "Header, sidebar, user menu"
below. The bell, the topbar search and "Support" stay out:
no feature behind them.)

**0.2.11 account tabs and security page.** `/account` is
split into tabs (Profil | E-Mail | Darstellung) with the
shared `Tabs` bar — same content, only reorganised. The
own-sessions list and the password-change trigger moved to
the dedicated `/security` page (own route + shield-icon
sidebar entry under "Konto", route guard `account:read`),
also with tabs: Sitzungen (same `SessionList`, per-session
logout), Passwort (button opens a stepped modal — step 1
current password, step 2 new password, step 3 repeat; same
rules and same success flow as the `/change-password` page,
which stays untouched for the first-login gate),
Zwei-Faktor-Authentifizierung (the real 2FA tab since 0.2.13;
setup in a stepped modal since 0.2.14 — step 1 current
password, step 2 QR + masked manual key, step 3 code, step 4
backup codes with a required saved-checkbox). The
`/users` expandable session rows are untouched. New i18n
namespace `security.json` (de/en/ru) and `tabs.*` keys in
`account.json`; `sessions.*` + `password.*` moved out of
`account.json`.
The login page keeps its own toggles — it sits outside
`Layout` and has no topbar.

## Mobile-first (binding rule)

Alex uses the GUI on his phone. Tables **stay tables** on
mobile — no card-layout substitute. Every table lives in a
horizontally scrollable container (`DataTable`, `overflow-x-auto`)
with sensible per-column min-widths, so buttons are never cut
off and long values (public keys, endpoints) wrap only at
sensible points (`break-all` / `break-words` on the value, not
letter-by-letter). The page itself never scrolls sideways. The
sidebar becomes a slide-over drawer on phones. Verified at
390px width with a real browser login (see Testing below):
dashboard, clients and server all measure
`document.documentElement.scrollWidth = 390`; the clients table
scrolls inside its container (`scrollWidth 945` vs `clientWidth
364`) instead of pushing the page wider. Screenshots were read
before reporting: no cut-off buttons, no sideways page scroll,
long values wrap at word boundaries.

One real bug was found by this check and fixed: the `/server`
page initially measured 517px. A long `<pre>` line in the Status
card (raw `wg show` output) propagated its min-content width up
through `CardContent` and `Card` (both flex items with
`min-width: auto`) and forced the grid item — and the page —
wider. Fix: `min-w-0` on the vendored `Card` and `CardContent`
(see `web/frontend/src/components/ui/README.md`); the `<pre>`
now scrolls inside the card. The Status card itself was
removed in 0.2.6 — its raw dump duplicated the Details card
and the Clients page — and the Logs are now a real table (one
row per journal line), which scrolls inside its container like
every other table.

## API (Express backend)

Base: `http://127.0.0.1:51823/api`. JSON only, session cookie
for auth (except the auth entry points). Error shape:
`{ "error": "<code>", "message": "..." }`.

| Method & path | Permission | Notes |
|---|---|---|
| `GET /api/health` | — | Backend up, no auth. |
| `POST /api/auth/login` | — | `{username, password}` → user info + session cookie. |
| `POST /api/auth/logout` | logged in | Revokes the session server-side. |
| `GET /api/auth/me` | logged in | Current user. |
| `POST /api/auth/change-password` | `password:update` | `{current_password, new_password}` → clears the session, re-login required. |
| `POST /api/auth/forgot-password` | — | `{username, reset_token, new_password}` (CLI token, single use). |
| `POST /api/auth/forgot-password-request` | — | `{email}` → generic `{request_received, smtp_configured}` — same response for known/unknown addresses. When SMTP is configured and the address belongs to a user, a one-time reset token is mailed (same token as the CLI flow). Rate-limited: 5 per address per 10 minutes. |
| `GET /api/auth/smtp-configured` | — | `{smtp_configured}` — whether the GUI can send reset e-mails. |
| `GET /api/clients` | `clients:read` | Registry + live `wg show` data. No private keys. |
| `POST /api/clients` | `clients:create` | `{name?, publicKey?}`. |
| `DELETE /api/clients/:name?confirm=YES` | `clients:delete` | Confirm is a query parameter (see note below). |
| `GET /api/clients/:name/export?confirm=YES` | `clients:export` | The one response with a private key. |
| `GET /api/clients/:name/history?days=N` | `clients:read` | Samples, stats and traffic for one peer (`days` 1..90, default 7). |
| `GET /api/server/status` | `server:read` | |
| `GET /api/server/show` | `server:read` | |
| `POST /api/server/start` | `server:start` | |
| `POST /api/server/stop` | `server:stop` | |
| `POST /api/server/restart` | `server:restart` | Restart needs `{"confirm":"YES"}`. |
| `GET /api/server/logs?lines=N` | `server:logs` | |
| `GET /api/server/doctor` | `server:doctor` | |
| `POST /api/server/sync` | `server:sync` | |
| `GET /api/settings` | `settings:read` | Config (no secrets) + agent health. Re-reads `installer.conf` on every call. |
| `POST /api/settings` | `settings:write` | `{settings: {KEY: value}}` → validated + saved by the agent; returns `updated`, `restart_required`, `applied`, `apply_failed`. |
| `GET /api/settings/smtp` | `settings:read` | SMTP config + `{configured, password_set}` — never the password. |
| `POST /api/settings/smtp-password` | `settings:write` | `{password}` → stored in `<base>/smtp-password` (mode 600); empty password deletes the file. Returns `{password_set}` only. |
| `POST /api/settings/test-email` | `settings:write` | `{to?}` → sends a test mail to the superadmin's own e-mail (or the given address); rate-limited, audit-logged. |
| `POST /api/settings/restart-services` | `settings:write` | Schedules `systemctl restart wireguard-gui wireguard-agent` (delayed, so the response is sent first). |
| `GET /api/server/dashboard` | `dashboard:read` | Status summary for the dashboard page. |
| `GET /api/account` | `account:read` | Own profile only. |
| `PATCH /api/account/profile` | `profile:update` | `{display_name}` — own account only. |
| `PATCH /api/account/email` | `email:update` | `{email}` — own account only. |
| `GET /api/account/sessions` | `sessions:read` | Own GUI sessions: `{sessions: [{id, username, device, browser, os, ip, created_at, last_seen_at, expires_at, current}]}`. Never a token or token hash. |
| `DELETE /api/account/sessions/:id` | `sessions:revoke` | Revokes one own session immediately → `{revoked: <id>, current}`; revoking the current session logs the caller out. |
| `GET /api/users` | `users:read` | User list; each user carries `online` (boolean, 0.2.21: at least one active, not expired/revoked, GUI session — derived Express-side from the session registry, no session details). |
| `POST /api/users` | `users:create` | `{username, role, password?, email, display_name?}` — e-mail is REQUIRED → generated password shown once when omitted. |
| `PATCH /api/users/:username` | `users:update` | `{role?, email?, display_name?}` → change role/e-mail. E-mail must stay valid, unique and non-empty. Not your own role, not the last superadmin. |
| `POST /api/users/:username/reset-token` | `users:reset-password` | Issues a one-time reset token (1 hour, single use) — same flow as `wireguard user reset-password`. |
| `DELETE /api/users/:username` | `users:delete` | Cannot delete your own account or the last superadmin. |
| `GET /api/users/:username/sessions` | `sessions:read` (+ `users:read` for anyone else's) | One user's GUI sessions, same shape as `/api/account/sessions`. Own sessions need only `sessions:read`; anyone else's needs `users:read` on top. Unknown usernames answer an empty list, never a 404. |
| `DELETE /api/users/:username/sessions/:id` | `sessions:revoke` (+ `users:read` for anyone else's) | Revokes one session of that user → `{revoked: <id>, current}`; revoking someone else's session is written to the journal. A missing id, or an id of another user, answers 404 (no session enumeration); a malformed id answers 400. |

> **Why `?confirm=YES` on DELETE:** a DELETE body sent
> chunked without `Content-Length` is silently dropped by
> Express's JSON parser (verified during development), so a
> body confirm is unreliable. The confirm travels as a query
> parameter to Express; Express still forwards
> `{"confirm":"YES"}` in the body to the agent (Node fetch
> sets `Content-Length` there), and the agent enforces it.

## Development

```sh
cd web/server && npm install && npm start   # backend on :51823
cd web/frontend && npm install && npm run dev  # Vite on :5173, proxies /api
cd web/frontend && npm run build            # production build -> dist/
```

The backend serves `web/frontend/dist/` itself when it exists
(production); in development the Vite dev server serves the app
and proxies `/api` to the backend.

## Testing

`tests/run.sh` (full suite, `timeout 300 bash tests/run.sh < /dev/null`):

- `test_frontend_build`: `tsc -b && vite build`, dist serves the React root.
- `test_gui_api`: real agent + real Express backend against the
  mocks — login wrong password 401, no session 401, must-change
  gate 403, session cleared after password change, user write
  403, permission matrix per route, shell injection rejected,
  export/revoke confirm rules, reset-token single use, agent
  unreachable → 502 `agent_unavailable`, no private key in list
  responses, logout clears the session, frontend served at `/`.
  Plus: user role change (superadmin 200, admin/viewer 403,
  own role 400, unknown role/user 400), GUI-issued reset token
  (single use, no hash leaked), `last_login_at` stamped on
  login, no password/reset-token hashes in the user list;
  settings write (superadmin 200, admin/viewer 403, invalid
  values / `AGENT_BIND` / `BASE` / unknown key
  → 400, atomic save + backup, fresh re-read, IP forwarding
  applied via the `sysctl` mock + NAT rules in `wg0.conf`,
  failure path reported as `apply_failed`, restart-services
  scheduled via the `systemctl` mock, audit entries in the
  agent log).
- `test_i18n`: `tests/i18n-check.js` — de/en key parity per
  namespace, ru subset, no empty values.
- `test_cli_user_set_role`: `wireguard user set-role` on the CLI,
  last-superadmin guard, last-login column in `wireguard user list`.
- Phone-width check: real browser (Playwright + Chromium) logs
  in as superadmin at 390px, visits dashboard/clients/server/
  users/settings, checks `document.documentElement.scrollWidth
  <= 390` and screenshots. Manual helper, not part of the suite
  (needs a browser download): `tests/phone-check/run-phone-check.sh` +
  `tests/phone-check/shot.js`. Needs `playwright-core` and a
  Playwright Chromium (`npx playwright install chromium`) in
  `/tmp/pwtest`; the Meta Chromium in this VM refuses headless
  startup outside its sandbox, so the Playwright build is used.

## Known limitations

- A stolen session cookie stays usable until its 8-hour expiry
  unless the user logs out or changes their password (see
  Session revocation above).
- No TLS on the backend socket — reach it via localhost, the
  WireGuard tunnel, or a reverse proxy with TLS. Never expose
  `51823` publicly without authentication in front of it.
- Settings are read-only in the GUI for every role except
  superadmin; only superadmin writes them. Changing `WG_IF`, `NETWORK_CIDR`,
  `SERVER_IP`, `LISTEN_PORT` or `BASE` is a
  server-side operation, never a GUI edit.
- No live-host verification yet (real systemd, real interface,
  real install on node1) — same as Phase 1/2.
- The Russian translations were written by the agent, not by a
  native speaker; they cover all namespaces but welcome a
  native review.
