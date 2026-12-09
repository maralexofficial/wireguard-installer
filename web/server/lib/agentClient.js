'use strict';
// web/server/lib/agentClient.js - the ONLY caller of the agent.
//
// Express never touches WireGuard, wg0.conf, users.db or journalctl
// directly. Every privileged operation goes through the agent API
// on localhost, with two credentials (see docs/AGENT.md):
//   1. the agent token (Bearer) — authenticates Express to the agent
//   2. a fresh signed user identity (X-Agent-Identity, HMAC, 15 min)
//      — signed here with the shared secret, verified by the agent,
//      which re-checks the permission against users.db (Dual-Check).
//
// Errors from the agent are passed through with their status and
// code; an unreachable agent becomes 502 agent_unavailable.
// Private keys are never logged here — the export profile passes
// through untouched and is only returned to the requesting user.
const { loadIdentitySecret } = require('./config');

// Reuse the agent's own identity signer: one implementation of
// the token format, no second copy to drift.
const { signIdentity } = require('../../../agent/lib/identity');

class AgentError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// callAgent(config, agentToken, sessionUser, method, path, body):
// one agent request. sessionUser is null for the login/reset entry
// points (they need the agent token only).
async function callAgent(config, agentToken, sessionUser, method, path, body) {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${agentToken}`,
  };
  if (sessionUser) {
    const secret = loadIdentitySecret(config);
    if (!secret) {
      throw new AgentError(503, 'identity_unavailable', 'Identity signing is unavailable.');
    }
    headers['X-Agent-Identity'] = signIdentity(secret, {
      id: sessionUser.uid,
      username: sessionUser.username,
      role: sessionUser.role,
    });
  }
  let res;
  try {
    res = await fetch(`${config.AGENT_URL}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    throw new AgentError(502, 'agent_unavailable', 'The privileged agent is not reachable.');
  }
  let data = null;
  try {
    data = await res.json();
  } catch (e) {
    throw new AgentError(502, 'agent_unavailable', 'The agent returned an invalid response.');
  }
  if (!res.ok) {
    throw new AgentError(res.status, (data && data.error) || 'agent_error', (data && data.message) || 'Agent request failed.');
  }
  return data;
}

// agentHealth(config): GET /health, no auth. Used for the settings
// page and for a cheap "is the agent up?" check.
async function agentHealth(config) {
  try {
    const res = await fetch(`${config.AGENT_URL}/health`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { ok: false };
    return { ok: true, ...(await res.json()) };
  } catch (e) {
    return { ok: false };
  }
}

module.exports = { AgentError, callAgent, agentHealth };
