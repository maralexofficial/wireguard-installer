# Configuration

All settings live in `<base>/installer.conf` as plain `key=value` data.
The file is parsed line by line; it is never sourced or executed, so a
crafted config cannot run code. Unknown keys are ignored. The file is
mode 600.

Only the base path is asked during installation. Everything else below
it is derived automatically.

## Settings

| Key | Default | Description |
|---|---|---|
| `WG_IF` | `wg0` | WireGuard interface name. |
| `BASE` | `/etc/wireguard` | Base install path. The only path setting. |
| `NETWORK_CIDR` | `10.66.66.0/24` | Private network for the tunnel. |
| `SERVER_IP` | `10.66.66.1` | Server address inside `NETWORK_CIDR`. |
| `LISTEN_PORT` | `51820` | UDP port the server listens on. |
| `ENDPOINT` | _(auto-detected)_ | Public endpoint clients connect to, `host:port`. The installer tries to detect the public IP; if that fails it asks. No endpoint is hardcoded. |
| `CLIENT_DNS` | `1.1.1.1` | DNS server written into client profiles. |
| `IP_FORWARDING` | `yes` | `yes` enables IPv4 forwarding and NAT `PostUp`/`PostDown` rules. |
| `GUI_ENABLED` | `no` | `yes` runs the privileged agent (web GUI on), `no` leaves it installed but disabled and stopped. Set by the installer question "Use the web GUI?" and by `wireguard gui on/off`. |
| `AGENT_BIND` | `127.0.0.1` | Address the agent listens on. Localhost only by default; optionally the WireGuard interface IP. |
| `AGENT_PORT` | `51822` | Port the agent listens on. Not 51820 (WireGuard UDP) and not 51821. |
| `GUI_BIND` | `127.0.0.1` | Address the Express backend listens on. Localhost only by default; optionally the WireGuard interface IP so the GUI is reachable inside the tunnel. |
| `GUI_PORT` | `51823` | Port the Express backend listens on. |
| `APP_TITLE` | `WireGuard Installer` | Display name shown in the GUI header and browser title. Editable in the GUI (Settings → General), takes effect immediately. |
| `APP_URL` | _(empty)_ | Public URL the GUI is reachable at, e.g. `https://wg.example.com`. Basis for links shown to users. Editable in the GUI, takes effect immediately. Empty means "no public URL". |
| `APP_LOGO_URL` | _(empty)_ | URL of a logo image (http(s)), shown in the sidebar header and on the login page. Empty = the default logo (shield) is shown; a custom image that fails to load also falls back to the default logo. Editable in the GUI (Settings → Appearance), takes effect immediately. |
| `SPINNER_COLOR` | `brand` | Color of the GUI loading spinner (0.2.21): `brand` (brand blue, default) / `green` / `red` / `amber` / `violet` / `cyan`. Editable in the GUI (Settings → Appearance, superadmin), takes effect immediately, also on the login page (public `/api/branding`). An unknown hand-edited value falls back to `brand` in the GUI. |
| `TRUST_PROXY` | `no` | `yes` trusts `X-Forwarded-*` headers from a reverse proxy (nginx/Traefik) so the GUI sees the real client IP. Editable in the GUI; needs a GUI backend restart. No nginx configuration is generated — that stays the admin's job; see [docs/REVERSE-PROXY.md](docs/REVERSE-PROXY.md) for a complete example. |
| `SMTP_HOST` | _(empty)_ | SMTP server for password-reset e-mails, e.g. `smtp.example.com`. Empty = SMTP not configured (forgot-password falls back to the CLI token). Editable in the GUI (Settings → SMTP). |
| `SMTP_PORT` | `587` | SMTP port (1–65535). Editable in the GUI. |
| `SMTP_USER` | _(empty)_ | SMTP login user. Empty = no authentication. Editable in the GUI. |
| `SMTP_FROM` | _(empty)_ | Sender address for reset/test e-mails, e.g. `wireguard@example.com`. Editable in the GUI. |
| `SMTP_SECURE` | `STARTTLS` | TLS mode: `none`, `STARTTLS` or `TLS`. Editable in the GUI. |
| `TWOFA_POLICY` | `optional` | Two-factor authentication policy (0.2.13): `optional` (per-user, default — existing behaviour unchanged), `required-all` (every user must set up 2FA at their next login), `required-roles` (only the roles in `TWOFA_REQUIRED_ROLES` must). Editable in the GUI (Settings → Security, superadmin only). Takes effect immediately, no restart — the agent re-reads it on every login. |
| `TWOFA_REQUIRED_ROLES` | _(empty)_ | Comma-separated role names that must use 2FA when `TWOFA_POLICY=required-roles`, e.g. `superadmin,manager`. Unknown role names match nobody; empty = nobody is required. Editable in the GUI (Settings → Security). |

The SMTP password is **not** a key in this file: it lives in the
separate file `<base>/smtp-password` (mode 600, see Derived paths
below), set via the GUI (Settings → SMTP) or `POST
/api/settings/smtp-password`. It is never returned by any API and
never logged.

`STORAGE_MODE` is no longer a setting: file storage
(`wg0.conf` + `<base>/clients/`) is the only WireGuard client
storage. Old `installer.conf` files may still contain a
`STORAGE_MODE=file` line — the parser ignores unknown keys, so
it is harmless and can be deleted. SQLite remains only where the
GUI needs it (`users.db` for GUI logins/roles/permissions,
`audit.db` for the audit log), never for clients.

## Example

```ini
WG_IF=wg0
BASE=/etc/wireguard
NETWORK_CIDR=10.66.66.0/24
SERVER_IP=10.66.66.1
LISTEN_PORT=51820
ENDPOINT=203.0.113.10:51820
CLIENT_DNS=1.1.1.1
IP_FORWARDING=yes
```

All values above are examples (the endpoint uses a TEST-NET address).
Use your own network, server IP and public endpoint.

## Derived paths

| Path | Purpose |
|---|---|
| `<base>/<WG_IF>.conf` | Server configuration (`wg0.conf` by default). |
| `<base>/clients/<name>/` | Per-client `private.key`, `public.key`, `tunnel-ip`. |
| `<base>/exports/<name>.conf` | Client profiles to hand out. |
| `<base>/backups/` | Timestamped server config backups. |
| `<base>/audit.db` | Audit log (`audit_log` table, via the `sqlite3` CLI, mode 600). Separate from `users.db`. |
| `<base>/users.db` | GUI users, roles and permissions (mode 600). Separate from the client registry. Created on first GUI activation. |
| `<base>/agent-token.hash` | SHA-256 hash of the agent token (mode 600). The token itself is never stored. |
| `<base>/agent-token` | Plain agent token for the Express backend (mode 600). Never printed or logged except once at creation/rotation. |
| `<base>/agent-identity-secret` | Shared HMAC secret for signing user identity tokens (mode 600). Never printed or logged. |
| `<base>/express-session-secret` | HMAC secret for GUI login session cookies (mode 600). Created by the installer or by Express on first start. |
| `<base>/express-session-revocations.json` | Revoked GUI sessions: logged-out tokens and per-user revocation timestamps (mode 600). |
| `<base>/smtp-password` | SMTP password for password-reset e-mails (mode 600). Never in `installer.conf`, never returned by any API, never logged. Set via the GUI (Settings → SMTP) or `POST /api/settings/smtp-password`; an empty password deletes the file. |
| `<base>/.initial-superadmin-notice` | Marker file (mode 600) recording that the one-time initial-superadmin log line was already printed, so it is never repeated. |

## Migrating a v1 installation

`wireguard migrate` creates this file from an existing
`wg0.conf` (install.sh's adopt path writes it too, from the same
detected values). See the Migration section in the README and
[docs/LIVE-TEST.md](LIVE-TEST.md) for the full flow: server key,
IP, network and port are detected from `wg0.conf`, hand-made
peers are adopted automatically when their public key matches a
client directory, and a full backup is taken first.

## Changing settings

Edit `<base>/installer.conf` and run `wireguard sync` to regenerate the
server config from the current storage. Changing `WG_IF`,
`NETWORK_CIDR` or `SERVER_IP` after clients exist requires care:
existing clients keep their old tunnel IPs until they are recreated.

Most settings can also be changed in the GUI (`/settings`,
superadmin only) instead of editing the file — see
`docs/GUI.md` for which setting takes effect when, and which
ones need a restart. The GUI writes the same file, through the
privileged agent, with validation, an atomic write and a backup;
Express itself never writes it. Not editable in the GUI:
`AGENT_BIND` (localhost only), `BASE`,
`WG_IF`, `NETWORK_CIDR`, `SERVER_IP`, `LISTEN_PORT` and
`GUI_ENABLED` (use `wireguard gui on/off`).

## Environment overrides (tests only)

`WG_BASE` points the CLI at another base directory, `WG_SKIP_ROOT_CHECK=1`
skips the root check, `WG_LOCK_FILE` overrides the lock file, and
`WG_INSTALL_*` variables pre-answer installer questions. These exist
for the test suite; do not rely on them in production.

## Installer bootstrap (remote one-liner)

`install.sh` is its own bootstrap, like docker-watchdog's
installer. Run from a local clone it uses the repo next to it.
Run via the one-liner (`curl ... | sudo bash`) it downloads the
repo tarball from GitHub and runs the installer from the
extracted tree. One tarball = one consistent snapshot; nothing
is fetched per-file afterwards.

| Variable | Default | Purpose |
|---|---|---|
| `WG_INSTALL_REF` | `main` | Git ref (branch/tag) of the tarball to download |
| `WG_INSTALL_ARCHIVE_URL` | `https://github.com/maralexofficial/wireguard-installer/archive/<ref>.tar.gz` | Full tarball URL (override for tests / mirrors) |

Order of operations in the remote case: download the tarball to a
temp directory, extract it to `./wireguard-installer` in the
directory where the one-liner runs (the only actions before the
guard, and harmless) → existing-config guard (aborts on a
`wg0.conf` with peers) → only then prompts, package installs and
writes. The tarball temp directory is removed on exit; the
extracted tree in `./wireguard-installer` always stays — on
success and on every abort path. A re-run replaces a previous
download (recognised by the `.wireguard-installer-downloaded`
marker file); a directory of that name without the marker, or a
non-writable working directory, aborts with a clear error before
anything is downloaded. `WG_INSTALL_ARCHIVE_URL` exists so the
test suite can point the bootstrap at a local `file://` tarball;
it is not needed for normal installs.
