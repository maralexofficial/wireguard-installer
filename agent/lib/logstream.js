'use strict';
// agent/lib/logstream.js - live tail of the service journals
// (0.2.16, Live-Konsole). The agent spawns ONE journalctl -f
// per SSE client and pipes its lines as Server-Sent Events.
//
// Services are allowlisted to exactly three units — the two
// services of this project plus the wg-quick unit the existing
// Logs tab already reads (runJournalctl in lib/exec.js). The
// unit names are constructed here, never from client input: the
// client only picks ids from LOG_SERVICE_IDS. The level filter
// is journalctl -p (that level AND more severe — `-p info`
// shows info, notice, warning, err, ...), validated against
// LOG_LEVELS. Backlog is the -n count (default 100, clamped
// 1..500): the client gets the recent lines first, then the
// live follow.
//
// Secret safety: every line passes through sanitizeLogLine
// before it leaves the agent. journalctl lines from the agent
// itself are audit lines (action/client/detail + the token
// fingerprint — first 8 hash chars, never the token) and plain
// status lines; passwords, secrets and tokens are never written
// to any log by this codebase (see docs/SECURITY.md), but the
// stream does not rely on that alone: any `key = value` pair
// whose key looks secret is redacted to `key=***`, and any
// PrivateKey line is dropped entirely (same rule as
// handlers.stripKeyMaterial). If a future log line class could
// carry a secret, it is redacted here, not at the call site.
//
// Lifetime: the journalctl child is killed when the client
// disconnects (req 'close'), when the stream ends, and when the
// child errors — no orphaned journalctl processes. A 25 s
// heartbeat comment keeps the stream alive through reverse
// proxies (nginx closes idle SSE streams otherwise). Back-
// pressure: if the HTTP response buffers, the child stdout is
// paused until the socket drains.
const { spawnProcess } = require('./exec');

const LOG_SERVICE_IDS = ['gui', 'agent', 'wg-quick'];
const LOG_SERVICE_UNITS = {
  gui: 'wireguard-gui',
  agent: 'wireguard-agent',
  // wg-quick is resolved with the interface: wg-quick@<iface>.
  'wg-quick': null,
};
const LOG_LEVELS = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];
const DEFAULT_BACKLOG = 100;
const MAX_BACKLOG = 500;
const HEARTBEAT_MS = 25000;

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function stripKeyMaterial(text) {
  return String(text || '')
    .split('\n')
    .filter((line) => !/^PrivateKey\s*=/.test(line))
    .join('\n');
}

// sanitizeLogLine: drop PrivateKey lines, redact secret-looking
// key=value pairs. The key name stays (so the shape of the line
// is visible), the value becomes ***. `actor=` (the 8-char
// token fingerprint in audit lines) is NOT in the key list —
// it is a hash prefix, not a secret.
function sanitizeLogLine(line) {
  const stripped = stripKeyMaterial(line);
  if (!stripped) return '';
  return stripped.replace(/(password|passwd|secret|token|privatekey)\s*[:=]\s*\S+/gi, '$1=***');
}

// buildJournalctlArgs(config, { services, level, backlog }):
// pure function — the exact argv for the journalctl child.
// Unit-testable without spawning anything.
function buildJournalctlArgs(config, { services, level, backlog }) {
  const args = [];
  for (const service of services) {
    const unit = service === 'wg-quick' ? `wg-quick@${config.WG_IF}` : LOG_SERVICE_UNITS[service];
    args.push('-u', unit);
  }
  args.push('-n', String(backlog), '-f', '--no-pager', '-p', level);
  return args;
}

// parseStreamQuery(config, query): validated { services, level,
// backlog } or an ApiError (400). Throws BEFORE any SSE header
// is written, so the caller can still answer with JSON.
function parseStreamQuery(config, query) {
  const rawServices = String(query.services || 'gui,agent');
  const services = [...new Set(rawServices.split(',').map((s) => s.trim()).filter(Boolean))];
  if (services.length === 0) {
    throw new ApiError(400, 'invalid_request', 'At least one service is required.');
  }
  for (const service of services) {
    if (!LOG_SERVICE_IDS.includes(service)) {
      throw new ApiError(400, 'invalid_request', `Unknown service: ${service}`);
    }
  }
  const level = String(query.level || 'info');
  if (!LOG_LEVELS.includes(level)) {
    throw new ApiError(400, 'invalid_request', `Unknown level: ${level}`);
  }
  let backlog = DEFAULT_BACKLOG;
  if (query.backlog !== undefined && query.backlog !== '') {
    if (!/^-?\d+$/.test(String(query.backlog).trim())) {
      throw new ApiError(400, 'invalid_request', 'backlog must be an integer.');
    }
    backlog = Math.max(1, Math.min(MAX_BACKLOG, Number.parseInt(String(query.backlog).trim(), 10)));
  }
  return { services, level, backlog };
}

// startLogStream({ spawnFn, args, onLine, onEnd, onError }):
// spawn journalctl, split its stdout into lines and call
// onLine per complete line. Returns { stop, pause, resume }.
// The spawn function is injectable so the lifecycle (kill on
// disconnect, no orphans) is unit-testable without a real
// journalctl — see tests/logstream-check.js.
function startLogStream({ spawnFn = spawnProcess, args, onLine, onEnd, onError }) {
  const child = spawnFn('journalctl', args);
  let buffer = '';
  let ended = false;
  const stop = () => {
    if (ended) return;
    ended = true;
    try { child.kill('SIGTERM'); } catch (e) { /* already gone */ }
  };
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (line.length > 0) onLine(line);
      idx = buffer.indexOf('\n');
    }
  });
  // Drain stderr so a chatty child can never block on a full
  // pipe; journalctl errors are reported via 'error'/'close'.
  if (child.stderr) child.stderr.on('data', () => {});
  child.on('error', (err) => { if (!ended) { ended = true; onError(err); } });
  child.on('close', () => { if (!ended) { ended = true; onEnd(); } });
  return {
    stop,
    pause: () => { try { child.stdout.pause(); } catch (e) { /* already gone */ } },
    resume: () => { try { child.stdout.resume(); } catch (e) { /* already gone */ } },
  };
}

// handleLogStream(ctx, query, req, res): the SSE endpoint.
// Validation happens first (JSON error on failure); only then
// are the SSE headers written and journalctl spawned.
async function handleLogStream(ctx, query, req, res) {
  const params = parseStreamQuery(ctx.config, query);
  const args = buildJournalctlArgs(ctx.config, params);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  let closed = false;
  const send = (event, data) => {
    if (closed) return;
    try { res.write(`event: ${event}\ndata: ${data}\n\n`); } catch (e) { /* client gone */ }
  };
  const stream = startLogStream({
    args,
    onLine: (line) => {
      if (closed) return;
      const safe = sanitizeLogLine(line);
      if (!safe) return;
      let ok = true;
      try { ok = res.write(`data: ${safe}\n\n`); } catch (e) { ok = false; }
      if (!ok) stream.pause();
    },
    onEnd: () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      send('end', '{}');
      try { res.end(); } catch (e) { /* already closed */ }
    },
    onError: () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      send('error', JSON.stringify({ message: 'journalctl failed' }));
      try { res.end(); } catch (e) { /* already closed */ }
    },
  });
  const heartbeat = setInterval(() => {
    if (closed) return;
    try { res.write(': ping\n\n'); } catch (e) { /* client gone */ }
  }, HEARTBEAT_MS);
  res.on('drain', () => stream.resume());
  // The client disconnecting (tab closed, Pause pressed, tab
  // switched away) kills the journalctl child — a stream never
  // outlives its viewer.
  req.on('close', () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    stream.stop();
  });
}

module.exports = {
  ApiError,
  LOG_SERVICE_IDS,
  LOG_LEVELS,
  DEFAULT_BACKLOG,
  MAX_BACKLOG,
  sanitizeLogLine,
  buildJournalctlArgs,
  parseStreamQuery,
  startLogStream,
  handleLogStream,
};
