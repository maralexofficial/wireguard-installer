'use strict';
// tests/gui_http.js - minimal HTTP client for the GUI (Express)
// backend tests. Raw Node http, no dependencies. Usage:
//   node tests/gui_http.js <port> <method> <path> [cookie] [body] [user-agent]
// Prints the status code on the first line, then the body, then
// (when the response sets a cookie) a "Set-Cookie: ..." line.
// The cookie is passed back in as an argument on the next call,
// exactly like a browser jar. The optional User-Agent lets a
// test log in as a real browser (the session list parses it);
// without it Node sends no User-Agent at all, which the session
// registry records as unknown.
const http = require('http');

const [port, method, path, cookie, body, userAgent] = process.argv.slice(2);

const headers = { 'Content-Type': 'application/json' };
if (cookie) headers.Cookie = cookie;
if (userAgent) headers['User-Agent'] = userAgent;

const req = http.request(
  { host: '127.0.0.1', port: Number(port), path, method, headers },
  (res) => {
    let data = '';
    res.on('data', (chunk) => { data += chunk; });
    res.on('end', () => {
      process.stdout.write(`${res.statusCode}\n${data}\n`);
      const setCookie = res.headers['set-cookie'];
      if (setCookie && setCookie.length) {
        process.stdout.write(`Set-Cookie: ${setCookie[0]}\n`);
      }
    });
  },
);
req.on('error', (err) => {
  process.stdout.write(`0\n{"error":"request_failed","message":${JSON.stringify(err.message)}}\n`);
});
if (body) req.write(body);
req.end();
