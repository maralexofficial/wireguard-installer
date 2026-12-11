'use strict';
// agent/lib/handlers.js - one function per API route.
// Handlers call the existing `wireguard` CLI (lib/exec.js) for every
// mutation and never re-implement storage, config generation or
// WireGuard control. Responses are plain JSON objects; private
// keys appear in exactly one response (the export, see below) and
// are stripped from every error message as a defence in depth.
const fs = require('fs');
const path = require('path');
const { runCli, runWgDump, runJournalctl } = require('./exec');
const { validName, validPublicKey, requireConfirm } = require('./validate');
const { audit } = require('./audit');
const auditLog = require('./auditLog');
const history = require('./history');

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// stripKeyMaterial: remove any PrivateKey line from CLI output
// before it is returned or logged. The CLI never prints private
// keys, but the agent must not rely on that alone.
function stripKeyMaterial(text) {
  return String(text || '')
    .split('\n')
    .filter((line) => !/^PrivateKey\s*=/.test(line))
    .join('\n');
}

function cliFailed(result, what) {
  const detail = stripKeyMaterial(result.stderr || result.stdout || '').trim();
  throw new ApiError(500, 'cli_failed', `${what} failed${detail ? `: ${detail}` : ''}`);
}

function parseCliJson(text, what) {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new ApiError(500, 'cli_failed', `${what} returned unparseable output`);
  }
}

// --- clients ---------------------------------------------------------------

async function listClients(ctx) {
  const { config } = ctx;
  const result = await runCli(['list', '--json']);
  if (result.code !== 0) cliFailed(result, 'List clients');
  const clients = parseCliJson(result.stdout, 'List clients');
  if (!Array.isArray(clients)) {
    throw new ApiError(500, 'cli_failed', 'List clients returned unexpected data');
  }
  // Live status: merge `wg show <if> dump` by public key. When the
  // interface is down the dump fails — the registry data is still
  // returned, with live fields set to null. A failed dump is
  // logged: silently swallowing it (the old `.catch(() => null)`)
  // made every client look Offline with no trace in the journal.
  const dump = await runWgDump(config.WG_IF).catch((err) => {
    console.warn(`[agent] live dump failed for ${config.WG_IF}: ${err && err.message ? err.message : err}`);
    return null;
  });
  const liveByKey = new Map();
  if (dump) {
    for (const peer of dump.peers) {
      if (peer.public_key) liveByKey.set(peer.public_key, peer);
    }
  }
  const now = Date.now();
  return clients.map((client) => {
    const live = liveByKey.get(client.public_key) || null;
    const handshakeMs = live && live.latest_handshake
      ? now - Date.parse(live.latest_handshake) : null;
    return {
      name: client.name,
      tunnel_ip: client.tunnel_ip,
      public_key: client.public_key,
      type: client.type,
      endpoint: live ? live.endpoint : null,
      latest_handshake: live ? live.latest_handshake : null,
      transfer_rx: live ? live.transfer_rx : null,
      transfer_tx: live ? live.transfer_tx : null,
      // Connected = a handshake in the last 3 minutes.
      connected: handshakeMs !== null && handshakeMs >= 0 && handshakeMs <= 180000,
    };
  });
}

async function createClient(ctx, body) {
  const { config } = ctx;
  const name = body.name !== undefined ? body.name : null;
  const publicKey = body.publicKey !== undefined ? body.publicKey : null;
  if (name !== null && !validName(name)) {
    throw new ApiError(400, 'invalid_name', 'Invalid client name (letters, digits, hyphen, underscore, 1-32 chars).');
  }
  if (publicKey !== null && !validPublicKey(publicKey)) {
    throw new ApiError(400, 'invalid_public_key', 'Invalid public key (44 base64 chars ending in =).');
  }
  const args = ['add'];
  if (name) args.push(name);
  if (publicKey) args.push('--public-key', publicKey);
  const result = await runCli(args);
  if (result.code !== 0) cliFailed(result, 'Create client');
  const createdName = /Name:\s+(\S+)/.exec(result.stdout);
  const createdIp = /Tunnel IP:\s+(\S+)/.exec(result.stdout);
  const created = {
    name: createdName ? createdName[1] : (name || null),
    tunnel_ip: createdIp ? createdIp[1] : null,
  };
  await audit(config, 'add', created.name, created.tunnel_ip || '', ctx.fingerprint);
  return { ...created, device_held_key: publicKey !== null };
}

async function deleteClient(ctx, name, body) {
  const { config } = ctx;
  if (!validName(name)) {
    throw new ApiError(400, 'invalid_name', 'Invalid client name.');
  }
  if (!requireConfirm(body)) {
    throw new ApiError(400, 'confirm_required', 'Revoking a client requires {"confirm":"YES"}.');
  }
  const result = await runCli(['revoke', name, '--yes']);
  if (result.code !== 0) cliFailed(result, 'Revoke client');
  await audit(config, 'revoke', name, '', ctx.fingerprint);
  return { revoked: name };
}

async function exportClient(ctx, name, query) {
  if (!validName(name)) {
    throw new ApiError(400, 'invalid_name', 'Invalid client name.');
  }
  // The export contains the private key. It is the one response
  // allowed to carry key material, and only with an explicit
  // confirm in the query string (?confirm=YES).
  if (query.confirm !== 'YES') {
    throw new ApiError(400, 'confirm_required', 'Exporting a client profile requires ?confirm=YES.');
  }
  const { config } = ctx;
  const profilePath = path.join(config.EXPORTS_DIR, `${name}.conf`);
  if (!fs.existsSync(profilePath)) {
    const regenerated = await runCli(['export', name]);
    if (regenerated.code !== 0 || !fs.existsSync(profilePath)) {
      throw new ApiError(404, 'not_found', `Export profile not found for client: ${name}`);
    }
  }
  const profile = fs.readFileSync(profilePath, 'utf8');
  await audit(config, 'export', name, '', ctx.fingerprint);
  return { name, profile };
}

// --- client history --------------------------------------------------------
// getClientHistory(ctx, name, query): connection history for one
// peer — raw samples, derived stats (sessions, total connected
// time, last connections) and the per-interval traffic series.
// The client is resolved by NAME through the CLI list (same as
// the other per-client routes); the history itself is keyed by
// public key. `days` is clamped to 1..90, default 7. History
// contains only timestamps, handshake times and byte counters —
// never private keys.
async function getClientHistory(ctx, name, query) {
  const { config } = ctx;
  if (!validName(name)) {
    throw new ApiError(400, 'invalid_name', 'Invalid client name.');
  }
  const result = await runCli(['list', '--json']);
  if (result.code !== 0) cliFailed(result, 'List clients');
  const clients = parseCliJson(result.stdout, 'List clients');
  if (!Array.isArray(clients)) {
    throw new ApiError(500, 'cli_failed', 'List clients returned unexpected data');
  }
  const client = clients.find((c) => c.name === name);
  if (!client) {
    throw new ApiError(404, 'not_found', `Client not found: ${name}`);
  }
  let days = Number.parseInt(query.days || '7', 10);
  if (!Number.isInteger(days)) days = 7;
  days = Math.max(1, Math.min(90, days));
  const data = await history.historyForClient(config, client.public_key, days);
  return {
    name: client.name,
    public_key: client.public_key,
    days,
    samples: data.samples,
    stats: data.stats,
    traffic: data.traffic,
  };
}

// --- dashboard -------------------------------------------------------------
// dashboardSummary(ctx): the read-only status view for the `user`
// role (permission dashboard:read). Aggregates the pieces a plain
// user may see — server state, client count, connected clients,
// recent clients, doctor issues — without the detail routes that
// need clients:read / server:read. No private key material: the
// client list here carries no keys at all (names, IPs and live
// status only).
async function dashboardSummary(ctx) {
  const server = await serverShow(ctx);
  const clients = await listClients(ctx);
  const doc = await doctor(ctx);
  const connected = clients.filter((c) => c.connected).length;
  return {
    server: {
      interface: server.interface,
      state: server.state,
      endpoint: server.endpoint,
      network: server.network,
      server_ip: server.server_ip,
      listen_port: server.listen_port,
    },
    clients_total: clients.length,
    clients_connected: connected,
    recent_clients: clients.slice(0, 8).map((c) => ({
      name: c.name,
      tunnel_ip: c.tunnel_ip,
      connected: c.connected,
      latest_handshake: c.latest_handshake,
    })),
    doctor: doc,
  };
}

// --- server ----------------------------------------------------------------

async function serverStatus(ctx) {
  const { config } = ctx;
  const result = await runCli(['status']);
  if (result.code !== 0) cliFailed(result, 'Server status');
  return { interface: config.WG_IF, status: stripKeyMaterial(result.stdout).trim() };
}

async function serverShow(ctx) {
  const { config } = ctx;
  const result = await runCli(['server', 'show', '--json']);
  if (result.code !== 0) cliFailed(result, 'Server details');
  const data = parseCliJson(result.stdout, 'Server details');
  // The GUI Server page shows the agent's own bind address and
  // version next to the CLI values (0.2.8): the CLI does not
  // emit them, and the agent is authoritative for both. The
  // dashboard summary picks only the fields it needs, so the
  // extra fields are ignored there.
  return { ...data, agent_bind: config.AGENT_BIND, agent_version: config.VERSION };
}

async function serverAction(ctx, action, body) {
  const { config } = ctx;
  if (action === 'restart' && !requireConfirm(body)) {
    throw new ApiError(400, 'confirm_required', 'Restarting the server requires {"confirm":"YES"}.');
  }
  const result = await runCli(['server', action]);
  if (result.code !== 0) cliFailed(result, `Server ${action}`);
  // 0.2.17: the actor is the client (was '' — a server action
  // with no actor rendered as "—"; it renders as "system"
  // only when there really is no user).
  await audit(config, `server-${action}`, (ctx.identity && ctx.identity.username) || '', '', ctx.fingerprint);
  return { server: action, ok: true };
}

// --- logs, sync, doctor ----------------------------------------------------

async function getLogs(ctx, query) {
  const { config } = ctx;
  let lines = Number.parseInt(query.lines || '100', 10);
  if (!Number.isInteger(lines)) lines = 100;
  lines = Math.max(1, Math.min(500, lines));
  const result = await runJournalctl(config.WG_IF, lines);
  if (result.code !== 0) {
    const detail = stripKeyMaterial(result.stderr || '').trim();
    throw new ApiError(500, 'logs_failed', `Reading logs failed${detail ? `: ${detail}` : ''}`);
  }
  return { interface: config.WG_IF, lines: result.stdout.split('\n').filter((l) => l.length > 0) };
}

// getAuditLog: the audit-log reader (0.2.16). The query
// validation lives in lib/auditLog.js; an invalid filter is a
// 400 from there, never a half-built query here.
async function getAuditLog(ctx, query) {
  const { config } = ctx;
  try {
    return await auditLog.listAuditEntries(config, query);
  } catch (err) {
    if (err instanceof auditLog.ApiError) {
      throw new ApiError(err.status, err.code, err.message);
    }
    throw new ApiError(500, 'audit_failed', 'Reading the audit log failed.');
  }
}

async function syncConfig(ctx) {
  const { config } = ctx;
  const result = await runCli(['sync']);
  if (result.code !== 0) cliFailed(result, 'Sync');
  // 0.2.17: the actor is the client (was '' — see serverAction
  // above).
  await audit(config, 'sync', (ctx.identity && ctx.identity.username) || '', '', ctx.fingerprint);
  return { synced: true };
}

async function doctor(ctx) {
  const result = await runCli(['doctor']);
  const text = stripKeyMaterial(`${result.stdout || ''}\n${result.stderr || ''}`).trim();
  const issues = text.split('\n').filter((l) => l.length > 0 && !/No issues found/.test(l));
  return { ok: result.code === 0, issues };
}

module.exports = {
  ApiError,
  listClients,
  createClient,
  deleteClient,
  exportClient,
  getClientHistory,
  dashboardSummary,
  serverStatus,
  serverShow,
  serverAction,
  getLogs,
  getAuditLog,
  syncConfig,
  doctor,
};
