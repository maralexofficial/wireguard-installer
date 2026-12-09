'use strict';
// web/server/server.js - entry point of the Express backend.
//
// Unprivileged: runs as the wireguard-gui user (systemd unit
// web/wireguard-gui.service), binds to localhost by default
// (GUI_BIND/GUI_PORT, 127.0.0.1:51823), and talks to the
// privileged agent only (127.0.0.1:51822). It never calls wg,
// systemctl or journalctl and never writes wg0.conf.
//
// Fail-closed: missing installer config, missing agent token or
// unreadable identity secret -> exit with an error instead of
// serving an unauthenticated backend.
const http = require('http');
const { loadConfig, loadAgentToken, loadSessionSecret } = require('./lib/config');
const { createApp } = require('./app');

function main() {
  let config;
  let agentToken;
  let sessionSecret;
  try {
    config = loadConfig();
    agentToken = loadAgentToken(config);
    if (!agentToken) {
      throw new Error(`Missing agent token file: ${config.AGENT_TOKEN_FILE} (run: wireguard gui on, or wireguard agent token-create).`);
    }
    sessionSecret = loadSessionSecret(config);
  } catch (err) {
    process.stderr.write(`wireguard-gui: ${err.message}\n`);
    process.exit(1);
  }

  const app = createApp(config, agentToken, sessionSecret);
  const server = http.createServer(app);
  server.on('error', (err) => {
    process.stderr.write(`wireguard-gui: cannot listen on ${config.GUI_BIND}:${config.GUI_PORT}: ${err.message}\n`);
    process.exit(1);
  });
  server.listen(config.GUI_PORT, config.GUI_BIND, () => {
    process.stderr.write(`wireguard-gui listening on ${config.GUI_BIND}:${config.GUI_PORT} (agent ${config.AGENT_URL})\n`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main();
