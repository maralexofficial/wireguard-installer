'use strict';
// tests/gui_http.js - minimal HTTP client for the GUI (Express)
// backend tests. Raw Node http, no dependencies. Usage:
//   node tests/gui_http.js <port> <method> <path> [cookie] [body]
// Prints the status code on the first line, then the body, then
// (when the response sets a cookie) a "Set-Cookie: ..." line.
// The cookie is passed back in as an argument on the next call,
// exactly like a browser jar.
const http = require('http');

const [port, method, path, cookie, body] = process.argv.slice(2);

const headers = { 'Content-Type': 'application/json' };
if (cookie) headers.Cookie = cookie;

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
