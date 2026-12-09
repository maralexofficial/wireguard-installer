# wireguard-installer agent

Privileged broker: the only component that performs WireGuard
operations, behind a token-authenticated local API with signed
user identities and permissions (Dual-Check). Node.js standard
library only, no dependencies.

Full documentation: [docs/AGENT.md](../docs/AGENT.md).

## Run

```bash
node server.js   # binds 127.0.0.1:51822 by default, reads installer.conf
```

## Files

| File | Responsibility |
|---|---|
| `server.js` | Entry point: HTTP server, listen, shutdown |
| `lib/config.js` | Installer config as data + derived paths |
| `lib/auth.js` | Agent token (SHA-256 hash, timing-safe compare) |
| `lib/identity.js` | HMAC-signed user identity (sign/verify, secret loading) |
| `lib/validate.js` | Input validation at the trust boundary |
| `lib/audit.js` | Audit to stderr + `audit_log` table in `audit.db` |
| `lib/exec.js` | Process spawning without a shell (CLI, wg dump, journalctl) |
| `lib/permissions.js` | Role/permission matrix (seed) |
| `lib/users.js` | Users, password resets (users.db), no session store |
| `lib/handlers.js` | One function per API route |
| `lib/router.js` | Route table, auth + permission enforcement |
| `user-cli.js` | Operator commands behind `wireguard user ...` |
| `package.json` | No dependencies |
| `wireguard-agent.service` | systemd unit (installed by install.sh) |
