# wireguard-installer web GUI — Express backend

Unprivileged Express backend (`web/server/`). It is the **only**
caller of the privileged agent and never touches WireGuard
directly: no `wg`, `systemctl`, `journalctl`, no `wg0.conf` writes.

## Run

```sh
cd web/server
npm install
npm start          # listens on 127.0.0.1:51823 by default
```

Needs a real install first (`install.sh` with the GUI on) or a
test base: `installer.conf` under `WG_BASE`, an agent token file
`<base>/agent-token`, the identity secret
`<base>/agent-identity-secret`, and the agent running on
`127.0.0.1:51822`. Without the token file the backend refuses to
start (fail-closed).

## Layout

| Path | Purpose |
|---|---|
| `server.js` | Entry point: load config/secrets, listen. |
| `app.js` | Express app factory (used by tests too). |
| `lib/config.js` | `installer.conf` as data + secret file loading. |
| `lib/session.js` | HMAC-signed login session cookie (8 h). |
| `lib/agentClient.js` | The only agent caller (token + fresh signed identity per request). |
| `lib/auth.js` | Login + permission middleware (Dual-Check, part 1). |
| `lib/validate.js` | Boundary validation, mirrors the agent. |
| `routes/auth.js` | Login, logout, me, change-password, forgot-password. |
| `routes/clients.js` | List/add/revoke/export (proxy to the agent). |
| `routes/server.js` | Status/show/start/stop/restart, logs, doctor, sync. |
| `routes/users.js` | User management (manager + superadmin, one permission per route). |
| `routes/account.js` | Own account (every role, identity user only). |
| `routes/settings.js` | Read-only settings + agent health. |

Full reference: `../../docs/GUI.md`.
