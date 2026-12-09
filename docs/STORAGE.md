# Storage: files vs SQLite

## The two modes

| | File mode (default) | SQLite mode (opt-in) |
|---|---|---|
| Source of truth | `wg0.conf` + `<base>/clients/<name>/` | SQLite database `<base>/clients.db` |
| `wg list` reads | `wg0.conf` (parsed) | `SELECT` from the DB |
| `wg add` writes | Client directory + keys | A DB row |
| `wg0.conf` | Edited by sync, hand edits possible | Generated from the DB, header warns "do not edit, will be overwritten" |
| Private keys | One file per client, mode 600 | In the DB (mode 600) |
| Extra data | None | `notes`, `status`, `created_at`, `updated_at`, `audit_log` |

## How data gets from SQLite to WireGuard

WireGuard itself never reads SQLite. It only reads `wg0.conf` and
the kernel state. The bridge is `lib/sync.sh`, and it is the only
path:

```text
SQLite (truth for the CLI)
  -> sync_config: rebuild wg0.conf from the DB
  -> validate with wg-quick strip (temp copy)
  -> backup old wg0.conf, install new one (600)
  -> wg syncconf <if> <config>   (live, no tunnel teardown)
     fallback: wg set <if> peer <key> allowed-ips <ip>/32
  -> kernel / running interface
```

Client export profiles (`<base>/exports/<name>.conf`) are generated
in the same step, from the same DB rows. If `syncconf` or validation
fails, the old config stays in place and the storage change is
rolled back.

In file mode the same `sync_config` runs, but the peer list comes
from the client directories instead of the DB.

## Activating SQLite

Choose `sqlite` in `install.sh`. Before it is activated, the
installer checks, in order:

1. The `sqlite3` binary exists.
2. The database file can be created and is writable.
3. The schema can be created.
4. A test insert/delete runs inside a transaction.
5. The file permissions can be set to 600.

If any check fails, the installer prints a clear message with the
reason — for example `SQLite is unavailable: sqlite3 binary not
found` — falls back to file storage, removes any half-created
database, and continues the installation normally. It never claims
SQLite is active when it is not. The default remains file storage.

## Switching modes later

```bash
sudo wg migrate-to-sqlite   # import file clients into the DB (backup first)
# then set STORAGE_MODE=sqlite in <base>/installer.conf
sudo wg migrate-to-file     # export DB clients to files (backup first)
# then set STORAGE_MODE=file in <base>/installer.conf
```

`wg doctor` reports drift between storage, `wg0.conf` and exports;
`wg sync` repairs `wg0.conf` from the current storage.

## Migrating a v1 installation (scripts/migrate.sh)

A v1 installation is the original monolithic script: `wg0.conf`
with hand-made peers (plain `# Name` comments directly above
`[Peer]`, no `# Client:` markers), client directories
`<base>/clients/<name>/{private.key, public.key, *.conf}` — the
profile file may be named `client.conf` or `<name>.conf` — no
`installer.conf`, no `tunnel-ip` files, no SQLite database,
`exports/` possibly empty. `scripts/migrate.sh` brings such an
installation to the Phase 1 layout:

```bash
sudo ./scripts/migrate.sh --dry-run                 # print what would change, write nothing
sudo ./scripts/migrate.sh --yes                      # migrate, file storage (default)
sudo ./scripts/migrate.sh --yes --storage sqlite     # migrate, SQLite storage
sudo ./scripts/migrate.sh --yes --adopt 10.66.66.9=printer
sudo ./scripts/migrate.sh --yes --restart            # only with --restart is WireGuard restarted
```

### What is preserved

- The server private key from `wg0.conf` — it is never regenerated
  (a new key would break every client). Separate
  `server_private.key` / `server_public.key` files, when present,
  are only reported (match/differ), never overwritten and never
  taken as truth.
- Server IP, network CIDR (derived from `Address`, e.g.
  `10.66.66.1/24` -> `10.66.66.0/24`) and listen port, detected
  from `wg0.conf`.
- Every managed peer, with its public key (cross-checked against
  `clients/<name>/public.key`) and its private key from the client
  directory. A peer whose `public.key` does not match `wg0.conf`
  is skipped and reported; no new key pair is generated for it.
  The migration still finishes for the other clients and exits
  non-zero, listing the skipped ones.
- Extra `AllowedIPs` from a client's own profile (e.g.
  `192.168.99.1/32`): stored in
  `clients/<name>/allowed-ips` and used for the export profile
  instead of being discarded.
- Migration preserves everything verbatim: every extra `AllowedIPs`
  entry (e.g. `10.255.250.1/32` in the Samsung S22 profile) is kept
  in `clients/<name>/allowed-ips` and in the export profile.
  Migration never removes or drops anything. The dead
  `10.255.250.1/32` entry (no route or service on node1, verified
  live 2026-12-09, ping fails) is deleted by Alex himself as a
  separate manual step, on the server-side copy and by re-importing
  the profile on the S22 — it is not part of the migration.

## Schema (Phase 1)

```sql
CREATE TABLE clients (
    name TEXT PRIMARY KEY,
    tunnel_ip TEXT UNIQUE NOT NULL,
    public_key TEXT NOT NULL,
    private_key TEXT, -- NULL for adopted device-held clients (no key is invented)
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active'
);
CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    client TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
```

## Future / optional schema fields (not implemented in Phase 1)

Recorded from a review of wg-easy (https://github.com/wg-easy/wg-easy)
on 2026-12-09, which confirms this model (SQLite as truth, generated
`wg0.conf`, live apply via `wg syncconf`). These fields are ideas for
later phases, not Phase 1 scope:

- `enabled` — disable a client instead of only deleting it.
- `expires_at` — client expiry date.
- `pre_shared_key` — optional pre-shared key per peer.
- `allowed_ips` as JSON — per-client allowed IPs beyond `<ip>/32`.
- `dns`, `mtu`, `persistent_keepalive` — per-client overrides instead
  of global defaults.
- `UNIQUE` on `public_key` in addition to `tunnel_ip`, so the same key
  cannot be registered twice.

## How a future web UI docks on (not built in Phase 1)

Planned stack: Express.js backend + React app. The Express server
talks to a privileged agent that handles all WireGuard operations.

```text
React app -> Express backend -> SQLite (registry: clients, notes, status)
                              -> privileged agent -> sync path above
                                                   -> wg show <if> dump (live status)
                                                   -> journalctl -u wg-quick@<if> (logs)
```

- Registry data (name, IP, notes, created date) comes from SQLite —
  this is why SQLite mode exists.
- Live status (latest handshake, transfer Rx/Tx, connected yes/no)
  comes from merging the DB clients with `wg show <if> dump`. It is
  not stored in the DB.
- Logs come from `journalctl`, not from the DB (except the `audit_log`
  of who changed what).
- Writes (add / edit / revoke / restart) go through the backend and
  the privileged agent into the same sync path the CLI uses, so CLI
  and UI can never disagree about the state.
- The UI never writes `wg0.conf` directly and never runs as root.
  See `docs/SECURITY.md`.
