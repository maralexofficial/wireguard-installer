'use strict';
// tests/logstream-check.js - unit checks for agent/lib/logstream.js
// (0.2.16, Live-Konsole). No journalctl, no systemd, no HTTP:
//   - buildJournalctlArgs: the exact argv for each service set
//   - parseStreamQuery: defaults, clamping, and every rejection
//   - sanitizeLogLine: PrivateKey lines dropped, secret-looking
//     key=value pairs redacted, the actor fingerprint kept
//   - startLogStream with a fake spawn: lines arrive sanitised,
//     stop() kills the child (no orphaned journalctl)
// Run: node tests/logstream-check.js
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const logstream = require('../agent/lib/logstream');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`[PASS] logstream: ${name}`);
}

const config = { WG_IF: 'wg0' };

check('journalctl args for gui+agent at info with backlog 100', () => {
  assert.deepStrictEqual(
    logstream.buildJournalctlArgs(config, { services: ['gui', 'agent'], level: 'info', backlog: 100 }),
    ['-u', 'wireguard-gui', '-u', 'wireguard-agent', '-n', '100', '-f', '--no-pager', '-p', 'info'],
  );
});

check('journalctl args resolve wg-quick from the interface, never from input', () => {
  assert.deepStrictEqual(
    logstream.buildJournalctlArgs({ WG_IF: 'wg1' }, { services: ['wg-quick'], level: 'err', backlog: 5 }),
    ['-u', 'wg-quick@wg1', '-n', '5', '-f', '--no-pager', '-p', 'err'],
  );
});

check('stream query defaults to gui,agent + info + backlog 100', () => {
  assert.deepStrictEqual(logstream.parseStreamQuery(config, {}), {
    services: ['gui', 'agent'], level: 'info', backlog: 100,
  });
});

check('stream query accepts one service and clamps the backlog', () => {
  assert.deepStrictEqual(logstream.parseStreamQuery(config, { services: 'agent', level: 'debug', backlog: '9999' }), {
    services: ['agent'], level: 'debug', backlog: 500,
  });
  assert.deepStrictEqual(logstream.parseStreamQuery(config, { services: 'gui', backlog: '0' }).backlog, 1);
});

check('stream query rejects an unknown service', () => {
  assert.throws(() => logstream.parseStreamQuery(config, { services: 'nginx' }), /Unknown service: nginx/);
});

check('stream query rejects an unknown level', () => {
  assert.throws(() => logstream.parseStreamQuery(config, { level: 'verbose' }), /Unknown level: verbose/);
});

check('stream query rejects a non-integer backlog', () => {
  assert.throws(() => logstream.parseStreamQuery(config, { backlog: 'abc' }), /backlog must be an integer/);
});

check('sanitize drops a PrivateKey line entirely', () => {
  assert.strictEqual(logstream.sanitizeLogLine('PrivateKey = abcdef1234567890='), '');
});

check('sanitize redacts secret-looking key=value pairs', () => {
  assert.strictEqual(
    logstream.sanitizeLogLine('login failed password=hunter2 token=abc123 for user bob'),
    'login failed password=*** token=*** for user bob',
  );
  assert.strictEqual(
    logstream.sanitizeLogLine('smtp password: s3cr3t secret: xyz'),
    'smtp password=*** secret=***',
  );
});

check('sanitize keeps a normal line and the actor fingerprint', () => {
  const line = 'audit action=login client=superadmin actor=1a2b3c4d detail=ok';
  assert.strictEqual(logstream.sanitizeLogLine(line), line);
});

check('startLogStream delivers sanitised lines and stop() kills the child', () => {
  let killed = false;
  const stdout = new EventEmitter();
  stdout.pause = () => {};
  stdout.resume = () => {};
  const child = new EventEmitter();
  child.stdout = stdout;
  child.stderr = new EventEmitter();
  child.kill = () => { killed = true; };
  const seen = [];
  const stream = logstream.startLogStream({
    spawnFn: () => child,
    args: ['-u', 'wireguard-gui'],
    onLine: (line) => seen.push(logstream.sanitizeLogLine(line)),
    onEnd: () => {},
    onError: () => {},
  });
  stdout.emit('data', Buffer.from('first line\nsecond password=hunter2\n'));
  stdout.emit('data', Buffer.from('partial'));
  stdout.emit('data', Buffer.from(' line\nPrivateKey = abc=\n'));
  assert.deepStrictEqual(seen, ['first line', 'second password=***', 'partial line', '']);
  stream.stop();
  assert.strictEqual(killed, true, 'stop() kills the journalctl child');
  stream.stop();
  assert.strictEqual(killed, true, 'stop() is idempotent');
});

console.log(`logstream checks passed (${passed})`);
