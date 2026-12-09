'use strict';
// agent/lib/validate.js - input validation at the trust boundary.
// Everything the API accepts is checked here before it reaches the
// CLI or the shell. No validated value can break out into a shell
// command: the agent never uses a shell at all (see lib/exec.js).
const NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const IP_RE = /^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$/;
const PUBLIC_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;

function validName(name) {
  return typeof name === 'string' && NAME_RE.test(name);
}

function validIp(ip) {
  if (typeof ip !== 'string') return false;
  const m = IP_RE.exec(ip);
  if (!m) return false;
  return m.slice(1).every((octet) => Number(octet) <= 255);
}

function validPublicKey(key) {
  return typeof key === 'string' && PUBLIC_KEY_RE.test(key);
}

function validPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

// parseJsonBody(req, limit): read and parse a JSON request body.
// Empty bodies are allowed (POST start/stop/sync send none).
// Rejects on oversized bodies, wrong content type and bad JSON.
function parseJsonBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    const type = req.headers['content-type'] || '';
    if (type && !type.includes('application/json')) {
      reject(new Error('Content-Type must be application/json'));
      return;
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new Error('Request body too large'));
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('Request body must be a JSON object'));
          return;
        }
        resolve(parsed);
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', () => reject(new Error('Failed to read request body')));
  });
}

// requireConfirm(body): destructive actions need {"confirm":"YES"}.
function requireConfirm(body) {
  return body && body.confirm === 'YES';
}

module.exports = { validName, validIp, validPublicKey, validPort, parseJsonBody, requireConfirm };
