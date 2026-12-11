'use strict';
// agent/lib/exec.js - run other programs WITHOUT a shell.
// Every call uses execFile with an explicit argv array, so no
// validated (or unvalidated) value can ever become shell syntax.
// This is the only place the agent spawns processes, and it is the
// only path by which the agent touches WireGuard: through the
// existing `wg` CLI (mutations, list, status, sync, doctor), the
// `wg` binary itself (read-only `show <if> dump` for live status),
// and `journalctl` (read-only logs).
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const TIMEOUT_MS = 30000;
const MAX_BUFFER = 1024 * 1024;

// run(cmd, args, opts): promise resolving { code, stdout, stderr }.
// Never rejects on a non-zero exit code — callers decide what a
// failure means. Rejects only on spawn errors and timeouts.
// NOTE: there is deliberately no stdin option here. Node's execFile
// silently ignores an `input` option (the child then blocks on
// stdin forever, or reads EOF), so interactive CLI prompts must
// never be fed this way — non-interactive callers use explicit
// flags instead (e.g. `wireguard revoke <name> --yes`).
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      timeout: TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      env: { ...process.env, ...(opts.env || {}) },
    }, (err, stdout, stderr) => {
      if (err && (err.code === 'ENOENT' || err.code === 'ETIMEDOUT')) {
        resolve({ code: -1, stdout: stdout || '', stderr: err.message });
        return;
      }
      resolve({ code: err ? (err.code || 1) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

// isCliScript(file): true when the file is the wireguard-installer
// CLI script (recognised by its header marker). Used to tell a
// legacy CLI copy named `wg` apart from the system binary, which
// is also named `wg`.
function isCliScript(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(2048);
    const n = fs.readSync(fd, buf, 0, 2048, 0);
    fs.closeSync(fd);
    return buf.subarray(0, n).toString('utf8').includes('wireguard-installer CLI');
  } catch {
    return false;
  }
}

// resolveCli(): the `wireguard` CLI binary. Explicit override first
// (tests), then the installed location, then the checkout next to
// this file. Legacy 0.2.0 installs used /usr/local/bin/wg: accept
// it ONLY when it really is the CLI script (header marker) — never
// the system binary, which is also named `wg`.
function resolveCli() {
  if (process.env.WG_AGENT_CLI) return process.env.WG_AGENT_CLI;
  if (fs.existsSync('/usr/local/bin/wireguard')) return '/usr/local/bin/wireguard';
  if (isCliScript('/usr/local/bin/wg')) return '/usr/local/bin/wg';
  return path.join(__dirname, '..', '..', 'bin', 'wireguard');
}

// runCli(args, opts): run the wireguard-installer CLI. The CLI
// itself requires root (or WG_SKIP_ROOT_CHECK=1 in tests) and takes
// the lock; the agent never bypasses either.
function runCli(args, opts = {}) {
  return run(resolveCli(), args, opts);
}

// resolveWg(): the real WireGuard `wg` binary. Defence in depth:
// a legacy 0.2.0 CLI copy named `wg` (installed at
// /usr/local/bin/wg, or a checkout copy) would shadow the system
// binary in PATH, and a bare `wg ...` would spawn the CLI script
// instead of the binary — the CLI has no `show` subcommand, so
// live status silently returned null. Scan PATH and skip any file
// that is the CLI script itself (known legacy paths, or its header
// marker). Test mocks (WG_AGENT_WG override, or a mock earlier in
// PATH) are not the CLI, so they still win. Falls back to a bare
// `wg` when no real binary exists.
function resolveWg() {
  if (process.env.WG_AGENT_WG) return process.env.WG_AGENT_WG;
  const cliPaths = new Set([
    path.resolve('/usr/local/bin/wg'),
    path.resolve(path.join(__dirname, '..', '..', 'bin', 'wg')),
  ]);
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.resolve(path.join(dir, 'wg'));
    let st;
    try {
      st = fs.statSync(candidate);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    let real = candidate;
    try {
      real = fs.realpathSync(candidate);
    } catch {
      // keep the unresolved path
    }
    if (cliPaths.has(real)) continue;
    if (isCliScript(candidate)) continue;
    return candidate;
  }
  return 'wg';
}

// runWgDump(iface): `wg show <if> dump`, parsed tolerantly.
// Real output: one header line, then one tab-separated peer line
// with 8 fields. Mocked/test output may have fewer fields; missing
// fields become null/0 instead of crashing the parse.
// A failed dump returns null AND logs a warning: silently
// swallowing it made every client look Offline with no trace in
// the journal (live, 2026-12-09). The stderr is trimmed and never
// contains key material (a failed dump prints no keys).
async function runWgDump(iface) {
  const { code, stdout, stderr } = await run(resolveWg(), ['show', iface, 'dump']);
  if (code !== 0) {
    const detail = String(stderr || '').trim();
    console.warn(`[agent] live dump failed for ${iface} (code ${code})${detail ? `: ${detail}` : ''}`);
    return null;
  }
  const lines = stdout.trim().split('\n').filter(Boolean);
  if (lines.length === 0) return { peers: [] };
  const peers = [];
  for (const line of lines.slice(1)) {
    const f = line.split('\t');
    const handshake = Number.parseInt(f[4] || '0', 10);
    peers.push({
      public_key: f[0] || null,
      endpoint: f[2] && f[2] !== '(none)' ? f[2] : null,
      allowed_ips: f[3] || null,
      latest_handshake: handshake > 0 ? new Date(handshake * 1000).toISOString() : null,
      transfer_rx: Number.parseInt(f[5] || '0', 10) || 0,
      transfer_tx: Number.parseInt(f[6] || '0', 10) || 0,
    });
  }
  return { peers };
}

// runJournalctl(iface, lines): last N lines of the wg-quick unit log.
// Fixed arguments only; `lines` is clamped by the caller.
// spawnProcess(cmd, args): spawn WITHOUT a shell and return the
// ChildProcess — the caller owns its lifetime (kill on
// disconnect). Used only by the live log stream (lib/logstream.js):
// every other agent spawn goes through run() above. No shell
// means no validated (or unvalidated) value can ever become
// shell syntax, same as run().
function spawnProcess(cmd, args) {
  return spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
}

function runJournalctl(iface, lines) {
  return run('journalctl', ['-u', `wg-quick@${iface}`, '-n', String(lines), '--no-pager']);
}

module.exports = { run, runCli, runWgDump, runJournalctl, spawnProcess, resolveCli, resolveWg };
