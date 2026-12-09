# Live test on node1 — migrate, then install

This is the procedure Alex ordered for the first live test on
node1, where WireGuard is already running with two peers (Samsung
Galaxy S22 `10.66.66.2`, Laptop `10.66.66.3`).

Migration and installation are two separate steps with one job
each — there is no combined migrate-and-install flow anymore.
`install.sh` is a first-time installer only: it never migrates and
never overwrites a `wg0.conf` with peers. It aborts with exit 1
(the peer guard, in both guard positions) and points at the
migrate one-liner instead. So the live procedure is:

1. **Migrate** with the `scripts/migrate.sh` one-liner (adopts the
   running installation).
2. **Install** with the `install.sh` one-liner (installs the CLI,
   agent and GUI on top of the adopted install).

## 0. Preconditions

- The repo has been pushed to GitHub (`main` branch). The remote
  one-liners only work after that; until then, copy the repo to
  node1 (e.g. `scp -r` / `git clone` after the push) and run the
  local `./scripts/migrate.sh` / `./install.sh`.
- You are root (or `sudo`) on node1.
- A shell with the WireGuard tools (`wg`, `wg-quick`).

## 1. Snapshot before (do this first)

```bash
sha256sum /etc/wireguard/wg0.conf | tee /tmp/wg0-before.sha256
cp /etc/wireguard/wg0.conf /tmp/wg0-before.conf
wg show wg0
cp -a /etc/wireguard /tmp/wireguard-backup-before-test
```

Record the output of `wg show wg0`: both peers must show a
recent handshake and transfer counters. This is the baseline the
tunnels are up.

## 2. Migrate — the migrate one-liner

```bash
curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/scripts/migrate.sh | sudo bash
# or from a local clone:
# sudo ./scripts/migrate.sh
```

When run interactively with no `--dry-run`/`--yes` flags, the
dry-run preview runs FIRST (prints only, changes nothing), then
ONE question asks whether to migrate for real (default NO).
`--dry-run` alone prints the preview and exits 0, changing
nothing; `--yes` migrates for real without asking. Without a
terminal and without `--yes` it aborts safely. The script reads
its questions from `/dev/tty` when piped in, so the one-liner
still asks interactively.

Expected during the migration:

1. The preview shows the two peers and what would change.
2. After confirming, the real migration runs: full backup to
   `/etc/wireguard/backups/migration-<timestamp>/`,
   `installer.conf` + per-client `tunnel-ip` files written,
   missing export profiles generated.
3. **Automatic peer adoption:** both peers match a client
   directory by public key, so both are adopted automatically as
   managed clients named after their directories
   (`android-s22`, `laptop`). Adoption rewrites ONLY the comment
   line above each peer block in `wg0.conf` — from
   `# Samsung Galaxy S22` to `# Client: android-s22` (and
   `# Laptop` to `# Client: laptop`) — with the original comment
   preserved as an extra line directly below the marker. That is
   a comment-only change: WireGuard ignores comments, so the
   tunnels are unaffected. Nothing else in `wg0.conf` changes:
   peers, keys, IPs and the extra `10.255.250.1/32` in the S22
   profile are preserved verbatim. WireGuard is NOT restarted.
4. On success it prints the next step: install the CLI, agent
   and GUI with the install one-liner.

Verify after the migration, before installing:

```bash
diff /tmp/wg0-before.conf /etc/wireguard/wg0.conf
# must show ONLY the two comment-line rewrites (+ the preserved
# original comments below the markers) — no peer, key or IP change
wg show wg0    # both peers still connected
```

If the diff shows anything but comment lines, or a peer is gone,
STOP — do not continue. Restore from
`/tmp/wireguard-backup-before-test` and report the failure.

## 3. Install — the install one-liner

```bash
curl -fsSL https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/install.sh | sudo bash
# or from the kept tree: sudo ./wireguard-installer/install.sh
```

After the standalone migrate, `installer.conf` exists, so
`install.sh` detects the adopted install (installer.conf present,
no installed CLI yet) and skips the peer guard and the fresh
`wg0.conf` rewrite, installing CLI/agent/GUI on top of it. Only
the GUI yes/no question is asked (the adopted `installer.conf`
is authoritative for everything else).

Note: in the piped one-liner, stdin is the curl pipe, so the GUI
question takes its default (`no`); enable the GUI afterwards
with `wireguard gui on` if wanted.

An installation that already has the CLI installed is refused
by `install.sh` — updates go through `update.sh` (see
[docs/UPDATE.md](UPDATE.md)).

The downloaded repo stays in `./wireguard-installer` in the
directory where the one-liner ran — on success as well as on
abort. Re-running a one-liner later replaces a previous download
(recognised by the `.wireguard-installer-downloaded` marker).

## 4. Verify after the run

```bash
wg show wg0                            # both peers still connected
wireguard list                                # both clients listed as managed (android-s22, laptop)
sudo wireguard clients                        # interactive menu works
sudo wireguard server show                    # server details, no keys printed
```

`migrate.sh` preserved `wg0.conf` apart from the two adopted
comment lines, the server key, both peers and the extra
`10.255.250.1/32` in the S22 profile verbatim, and did not
restart WireGuard. The adopted `installer.conf` is in place, and
the CLI, agent and GUI are installed. If a peer is gone, STOP —
do not continue. Restore from `/tmp/wireguard-backup-before-test`
and report the failure.

## 5. Re-adopting peers that stayed unmanaged

If a peer had no matching client directory at migrate time, it
stayed unmanaged and verbatim. It can be adopted later without
re-installing anything:

```bash
sudo ./scripts/migrate.sh --force   # re-adopts still-unmanaged peers
# or adopt one peer explicitly:
sudo ./scripts/migrate.sh --force --adopt 10.66.66.9=printer
```

## What the guard checks

- `install.sh` checks `<base>/wg0.conf` twice: once before any
  prompt (base/interface from the environment, defaults
  `/etc/wireguard` / `wg0`), and once after the base path was
  entered, before any package install or write.
- It aborts only when the config is non-empty **and** contains a
  `[Peer]` section. A missing, empty or interface-only config
  proceeds (an interface-only config keeps its `PrivateKey`).
- The guard is a hard abort (exit 1) in both positions: it prints
  the error and points at the migrate one-liner (remote mode) or
  `scripts/migrate.sh` (local clone). There is no question, no
  A/B choice, no automatic migration inside `install.sh`.
- In the remote one-liner case the order is: download the tarball
  to a temp directory, extract it to `./wireguard-installer` in
  the directory where the one-liner runs (harmless, nothing
  outside that directory and the tarball temp dir) → guard → only
  then prompts, `apt`, writes. The downloaded tree in
  `./wireguard-installer` is always kept — on success and on
  abort — never cleaned up. In dry-run mode
  (`WG_INSTALL_DRY_RUN=1`) the installation stays a dry run.
