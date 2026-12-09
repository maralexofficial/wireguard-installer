'use strict';
// agent/lib/exec.js - run other programs WITHOUT a shell.
// Every call uses execFile with an explicit argv array, so no
// validated (or unvalidated) value can ever become shell syntax.
// This is the only place the agent spawns processes, and it is the
// only path by which the agent touches WireGuard: through the
// existing `wg` CLI (mutations, list, status, sync, doctor), the
// `wg` binary itself (read-only `show <if> dump` for live status),
// and `journalctl` (read-only logs).
const { execFile } = require('child_process');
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
// flags instead (e.g. `wg revoke <name> --yes`).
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

// resolveCli(): the `wg` CLI binary. Explicit override first (tests),
// then the installed location, then the checkout next to this file.
function resolveCli() {
  if (process.env.WG_AGENT_CLI) return process.env.WG_AGENT_CLI;
  if (fs.existsSync('/usr/local/bin/wg')) return '/usr/local/bin/wg';
  return path.join(__dirname, '..', '..', 'bin', 'wg');
}

// runCli(args, opts): run the wireguard-installer CLI. The CLI
// itself requires root (or WG_SKIP_ROOT_CHECK=1 in tests) and takes
// the lock; the agent never bypasses either.
function runCli(args, opts = {}) {
  return run(resolveCli(), args, opts);
}

// runWgDump(iface): `wg show <if> dump`, parsed tolerantly.
// Real output: one header line, then one tab-separated peer line
// with 8 fields. Mocked/test output may have fewer fields; missing
// fields become null/0 instead of crashing the parse.
async function runWgDump(iface) {
  const { code, stdout } = await run('wg', ['show', iface, 'dump']);
  if (code !== 0) return null;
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
function runJournalctl(iface, lines) {
  return run('journalctl', ['-u', `wg-quick@${iface}`, '-n', String(lines), '--no-pager']);
}

module.exports = { run, runCli, runWgDump, runJournalctl, resolveCli };
