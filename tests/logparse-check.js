'use strict';
// tests/logparse-check.js - journalctl short-format parsing for
// the Server page Logs table (web/frontend/src/lib/logparse.ts).
//   node tests/logparse-check.js
// journalctl's default short format is:
//   Dec 10 15:30:01 node1.maralexno.de wg-quick[87220]: [#] ip link add ...
//   Dec 10 15:30:01 node1.maralexno.de systemd[1]: Started WireGuard ...
// i.e. timestamp, host, unit[pid]: message. The table shows
// Zeit | Quelle (host + unit) | Meldung, one row per line.
// Lines that do not match fall back gracefully: the whole line
// goes into the Meldung column, Zeit/Quelle stay empty. A line
// is never dropped and parsing never throws. Exit 0 when all
// checks pass, 1 otherwise.
import { parseLogLine } from '../web/frontend/src/lib/logparse.ts';

let failures = 0;
const fail = (msg) => { failures += 1; console.log(`[FAIL] logparse: ${msg}`); };
const pass = (msg) => console.log(`[PASS] logparse: ${msg}`);

/** @param {ReturnType<typeof parseLogLine>} actual */
function check(actual, expected, what) {
  const ok =
    actual.time === expected.time &&
    actual.source === expected.source &&
    actual.message === expected.message;
  if (ok) pass(what);
  else fail(`${what}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

check(
  parseLogLine('Dec 10 15:30:01 node1.maralexno.de wg-quick[87220]: [#] ip link add wg0 type wireguard'),
  { time: 'Dec 10 15:30:01', source: 'node1.maralexno.de wg-quick[87220]', message: '[#] ip link add wg0 type wireguard' },
  'wg-quick line',
);
check(
  parseLogLine('Nov 25 16:53:03 node1.maralexno.de systemd[1]: Started WireGuard via wg-quick(8) for wg0.'),
  { time: 'Nov 25 16:53:03', source: 'node1.maralexno.de systemd[1]', message: 'Started WireGuard via wg-quick(8) for wg0.' },
  'systemd line',
);
check(
  parseLogLine('Dec  5 08:00:00 host.example.com sshd[1234]: Accepted publickey for eduardo'),
  { time: 'Dec  5 08:00:00', source: 'host.example.com sshd[1234]', message: 'Accepted publickey for eduardo' },
  'single-digit day keeps its double space',
);
check(
  parseLogLine('Dec 10 15:30:01 node1.maralexno.de wg-quick[87220]:'),
  { time: 'Dec 10 15:30:01', source: 'node1.maralexno.de wg-quick[87220]', message: '' },
  'empty message after the colon',
);
check(
  parseLogLine('Dec 10 15:30:01 node1.maralexno.de wg-quick[87220]: message: with: colons inside'),
  { time: 'Dec 10 15:30:01', source: 'node1.maralexno.de wg-quick[87220]', message: 'message: with: colons inside' },
  'colons inside the message are kept',
);
check(
  parseLogLine('some random line without a timestamp'),
  { time: '', source: '', message: 'some random line without a timestamp' },
  'unparseable line falls back to the whole line as the message',
);
check(
  parseLogLine(''),
  { time: '', source: '', message: '' },
  'empty line parses to empty fields, never throws',
);
check(
  parseLogLine('Dec 10 15:30:01 node1.maralexno.de kernel: [12345.678] wireguard: wg0: peer abc (10.66.66.2:51820)'),
  { time: 'Dec 10 15:30:01', source: 'node1.maralexno.de kernel', message: '[12345.678] wireguard: wg0: peer abc (10.66.66.2:51820)' },
  'unit without a pid',
);

if (failures > 0) {
  console.log(`logparse check: ${failures} failure(s)`);
  process.exit(1);
}
console.log('logparse check: all lines OK');
