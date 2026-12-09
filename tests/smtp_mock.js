'use strict';
// tests/smtp_mock.js - a minimal fake SMTP server for tests.
// Listens on an ephemeral port (prints PORT=<n>), accepts plain
// SMTP (no TLS): EHLO, AUTH LOGIN, MAIL FROM, RCPT TO, DATA, QUIT.
// Every accepted message is appended as one JSON line to the
// file given as argv[2]: {from, to, data}. No mail ever leaves
// this process.
//
// Usage: node smtp_mock.js <outfile>
//   prints: PORT=<port> (first line, on stdout)
const net = require('net');
const fs = require('fs');

const outfile = process.argv[2];
if (!outfile) {
  console.error('Usage: smtp_mock.js <outfile>');
  process.exit(1);
}

function appendMail(mail) {
  fs.appendFileSync(outfile, `${JSON.stringify(mail)}\n`);
}

const server = net.createServer((socket) => {
  socket.setEncoding('utf8');
  socket.write('220 localhost mock-smtp\r\n');
  let buffer = '';
  let inData = false;
  let dataLines = [];
  let from = '';
  let to = '';
  let authStep = 0; // 0 = none, 1 = username expected, 2 = password expected

  socket.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\r\n')) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (inData) {
        if (line === '.') {
          inData = false;
          appendMail({ from, to, data: dataLines.join('\n') });
          dataLines = [];
          socket.write('250 OK: message accepted\r\n');
        } else {
          dataLines.push(line);
        }
        continue;
      }
      if (authStep === 1) {
        authStep = 2;
        socket.write('334 UGFzc3dvcmQ6\r\n');
        continue;
      }
      if (authStep === 2) {
        authStep = 0;
        socket.write('235 Authentication successful\r\n');
        continue;
      }
      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
        socket.write('250-localhost\r\n250 AUTH LOGIN\r\n');
      } else if (upper.startsWith('AUTH LOGIN')) {
        authStep = 1;
        socket.write('334 VXNlcm5hbWU6\r\n');
      } else if (upper.startsWith('MAIL FROM:')) {
        from = line.slice(10).trim();
        socket.write('250 OK\r\n');
      } else if (upper.startsWith('RCPT TO:')) {
        to = line.slice(8).trim();
        socket.write('250 OK\r\n');
      } else if (upper === 'DATA') {
        inData = true;
        socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
      } else if (upper === 'QUIT') {
        socket.write('221 Bye\r\n');
        socket.end();
      } else if (upper === 'RSET') {
        from = '';
        to = '';
        dataLines = [];
        socket.write('250 OK\r\n');
      } else {
        socket.write('250 OK\r\n');
      }
    }
  });
});

server.listen(0, '127.0.0.1', () => {
  console.log(`PORT=${server.address().port}`);
});
