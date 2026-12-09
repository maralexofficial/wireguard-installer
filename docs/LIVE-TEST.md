# Live test on node1 — install.sh guard + migration

This is the procedure Alex ordered for the first live test:
verify that `install.sh` detects a non-empty `wg0.conf` and aborts
before touching anything. Run it on node1, where WireGuard is
already running with two peers (Samsung Galaxy S22 `10.66.66.2`,
Laptop `10.66.66.3`).

## 0. Preconditions

- The repo has been pushed to GitHub (`main` branch). The remote
  one-liner only works after that; until then, copy the repo to
  node1 (e.g. `scp -r` / `git clone` after the push) and run the
  local `./install.sh`.
- You are root (or `sudo`) on node1, in the repo directory.
- A shell with the WireGuard tools (`wg`, `wg-quick`).

## 1. Snapshot before (do this first)

```bash
sha256sum /etc/wireguard/wg0.conf | tee /tmp/wg0-before.sha256
wg show wg0
cp -a /etc/wireguard /tmp/wireguard-backup-before-test
```

Record the output of `wg show wg0`: both peers must show a
recent handshake and transfer counters. This is the baseline the
tunnels are up.

## 2. Run install.sh — the guard asks how to proceed

```bash
sudo ./install.sh
# or, once pushed:
# curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/install.sh | sudo bash
```

With a terminal, the guard does not just abort — it asks:

```
ERROR: Existing WireGuard configuration with peers detected: /etc/wireguard/wg0.conf
install.sh will not overwrite it. To adopt this installation, run:
  /tmp/tmp.XXXXXXXX/source/scripts/migrate.sh --dry-run
  /tmp/tmp.XXXXXXXX/source/scripts/migrate.sh
An existing WireGuard installation was found. How do you want to proceed?
  A) Dry run first (recommended): migrate.sh --dry-run shows what would
     happen. If it succeeds, migration runs for real and the installation
     (agent + GUI) continues automatically — no second question.
  B) Migrate directly: migrate.sh runs now, then the installation continues
     automatically. You confirm once, after a warning.
  N) Abort (default): stop here. The downloaded repo stays at /tmp/tmp.XXXXXXXX/source.
Choice [A/B/N] (default N):
```

For the live test, choose **A** (recommended). Expected sequence:

1. `migrate.sh --dry-run` prints what would change (2 unmanaged
   peers kept verbatim, nothing written) and exits 0.
2. Without a second question, the real `migrate.sh --yes` runs:
   backup to `/etc/wireguard/backups/migration-<timestamp>/`,
   `installer.conf` + client directories written, `wg0.conf`
   untouched.
3. The installation continues automatically: only the GUI yes/no
   question is asked (the adopted `installer.conf` is
   authoritative for everything else), then the CLI, the agent
   and the GUI files are installed. No second `install.sh` run,
   no second confirmation.
4. The downloaded repo is cleaned up after the complete run.

If the dry run fails, everything stops: the error is shown,
nothing further runs, and the kept repo path is printed so
`migrate.sh` can be run from there by hand.

Without a terminal (scripted/pipe run), there is no question:
the installer aborts with exit 1 and prints the kept path of
the downloaded repo, e.g. `The downloaded repository is kept
at: /tmp/tmp.XXXXXXXX/source` — run
`<that-path>/scripts/migrate.sh --dry-run` from there by hand.
In a local clone there is no downloaded tree to keep, so the
abort just points at `scripts/migrate.sh` in the repo.

Note: in the piped one-liner, stdin is the curl pipe, so the
GUI question after a migration takes its default (`no`); enable
the GUI afterwards with `wg gui on` if wanted.

## 3. Verify after the run (path A chosen)

After choosing A and letting the installation finish:

```bash
sha256sum -c /tmp/wg0-before.sha256   # must say OK — wg0.conf untouched
wg show wg0                            # both peers still connected
wg clients                             # both clients listed (android-s22, laptop)
```

`migrate.sh` preserves `wg0.conf`, the server key, both peers
and the extra `10.255.250.1/32` in the S22 profile verbatim, and
does not restart WireGuard. The adopted `installer.conf` is in
place, and the CLI, agent and GUI are installed. If the checksum
differs, or a peer is gone, STOP — do not continue. Restore from
`/tmp/wireguard-backup-before-test` and report the failure.

## 4. The other paths (only if not A)

- **N / no terminal:** the installer aborts with exit 1 and
  prints the kept path of the downloaded repo, e.g.
  `The downloaded repository is kept at:
  /tmp/tmp.XXXXXXXX/source`. Verify nothing changed first
  (step 3 checks above, but with the pre-run snapshot), then run
  the migration by hand from the kept tree:

  ```bash
  /tmp/tmp.XXXXXXXX/source/scripts/migrate.sh --dry-run   # print what would change, write nothing
  /tmp/tmp.XXXXXXXX/source/scripts/migrate.sh --yes       # adopt the installation (no restart by default)
  ```

  Re-run `wg show wg0` after the migration: both peers must
  still be connected. Only then install the agent and GUI: run
  `install.sh` again from the kept tree and choose A — the guard
  fires again (wg0.conf still has peers, by design), but
  `migrate.sh` detects the already-adopted installation, exits
  0, and the installation continues automatically.

- **B:** like A, but the migration starts immediately after the
  warning and a literal `YES` confirmation, then the
  installation continues automatically. Verify as in step 3.

## What the guard checks

- `install.sh` checks `<base>/wg0.conf` twice: once before any
  prompt (base/interface from the environment, defaults
  `/etc/wireguard` / `wg0`), and once after the base path was
  entered, before any package install or write.
- It aborts only when the config is non-empty **and** contains a
  `[Peer]` section. A missing, empty or interface-only config
  proceeds (an interface-only config keeps its `PrivateKey`).
- In the remote one-liner case the order is: download + extract
  the tarball into a temp directory (harmless, nothing outside
  `/tmp`) → guard → only then prompts, `apt`, writes.
- With a terminal, the guard asks (A: dry run, then automatic
  migrate + continue; B: direct migrate after a warning and a
  literal `YES`, then continue automatically; N: abort). Without
  a terminal it aborts with exit 1 and prints the kept path of
  the downloaded repo. The downloaded tree is cleaned up only
  after a complete run, never on abort. In dry-run mode
  (`WG_INSTALL_DRY_RUN=1`) a migration chosen via A/B still runs
  for real — it only touches the chosen base — while the rest of
  the installation stays a dry run.
