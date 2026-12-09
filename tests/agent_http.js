'use strict';
// tests/agent_http.js - tiny HTTP client for the agent API tests.
// Usage:
//   node tests/agent_http.js <port> <method> <path> [agentToken] [identityToken] [bodyJson]
// Prints the status code on the first line, then the raw response
// body. Exits 1 on a connection error.
const http = require('http');

const port = Number(process.argv[2]);
const method = process.argv[3];
const pathArg = process.argv[4];
const agentToken = process.argv[5] || '';
const identityToken = process.argv[6] || '';
const bodyJson = process.argv[7] || '';

const headers = { 'Content-Type': 'application/json' };
if (agentToken) headers.Authorization = `Bearer ${agentToken}`;
if (identityToken) headers['X-Agent-Identity'] = identityToken;
// A body MUST carry Content-Length: Node's http client does not
// chunk-encode DELETE bodies, so without it the body bytes are sent
// unframed after the headers and the server's parser rejects the
// request with an empty 400 before the agent ever sees it.
if (bodyJson) headers['Content-Length'] = Buffer.byteLength(bodyJson);

const req = http.request(
  { host: '127.0.0.1', port, method, path: pathArg, headers, timeout: 5000 },
  (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      process.stdout.write(`${res.statusCode}\n${body}\n`);
    });
  },
);
req.on('timeout', () => req.destroy(new Error('request timed out')));
req.on('error', (err) => {
  process.stderr.write(`agent_http error: ${err.message}\n`);
  process.exit(1);
});
if (bodyJson) req.write(bodyJson);
req.end();
