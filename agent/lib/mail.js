'use strict';
// agent/lib/mail.js - SMTP e-mail for password resets and the
// test e-mail. Node stdlib only (net + tls): no extra dependency,
// because the agent is stdlib-only by design.
//
// What it does:
//   - readSmtpConfig(config): SMTP settings from installer.conf
//     (SMTP_HOST/PORT/USER/FROM/SECURE, via settings.readCurrent)
//     plus the password from <base>/smtp-password. The password is
//     NEVER returned by any function that hands data to a caller
//     outside this module — only smtpStatus() (password_set flag)
//     and sendMail() (which needs it on the wire) see it.
//   - setSmtpPassword(config, password): write the password file
//     (mode 600) or delete it when the password is empty.
//   - sendMail(config, {to, subject, text}): one plain-text
//     e-mail via raw SMTP: EHLO, STARTTLS when configured,
//     AUTH LOGIN when a username is set, MAIL FROM / RCPT TO /
//     DATA, QUIT. Timeouts everywhere; errors never contain the
//     password (it is only ever sent base64-encoded on the wire,
//     never interpolated into an error string).
//   - sendPasswordReset(config, user, token): the forgot-password
//     e-mail. The reset link uses APP_URL when set, otherwise the
//     token itself with instructions to enter it on the
//     forgot-password page.
//   - smtpConfigured(config): true when SMTP_HOST and SMTP_FROM
//     are set — the minimum for sending. A missing password only
//     matters when SMTP_USER is set (authentication required).
//
// The password file follows the existing secret-file pattern
// (agent-token, agent-identity-secret, express-session-secret):
// <base>/smtp-password, mode 600, root only. The agent is the
// only process that reads it — Express never touches it.
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const { readCurrent } = require('./settings');

const SMTP_TIMEOUT_MS = 15000;

class MailError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function smtpPasswordFile(config) {
  return config.SMTP_PASSWORD_FILE
    || process.env.WG_SMTP_PASSWORD_FILE
    || path.join(config.BASE, 'smtp-password');
}

function readSmtpPassword(config) {
  try {
    const value = fs.readFileSync(smtpPasswordFile(config), 'utf8').trim();
    return value || null;
  } catch (e) {
    return null;
  }
}

// readSmtpConfig(config): SMTP settings + password (internal
// use only — callers that answer HTTP must use smtpStatus()).
function readSmtpConfig(config) {
  const current = readCurrent(config);
  return {
    host: current.SMTP_HOST || config.SMTP_HOST || '',
    port: Number.parseInt(current.SMTP_PORT || config.SMTP_PORT || '587', 10),
    user: current.SMTP_USER || config.SMTP_USER || '',
    from: current.SMTP_FROM || config.SMTP_FROM || '',
    secure: current.SMTP_SECURE || config.SMTP_SECURE || 'starttls',
    password: readSmtpPassword(config),
  };
}

// smtpStatus(config): what the GUI / API may show. No password,
// no password value — only whether one is stored.
function smtpStatus(config) {
  const cfg = readSmtpConfig(config);
  return {
    configured: Boolean(cfg.host && cfg.from),
    password_set: Boolean(cfg.password),
    host: cfg.host,
    port: Number.isInteger(cfg.port) ? cfg.port : 587,
    user: cfg.user,
    from: cfg.from,
    secure: cfg.secure,
  };
}

function smtpConfigured(config) {
  return smtpStatus(config).configured;
}

function validateSmtpConfig(cfg) {
  if (!cfg.host) throw new MailError('smtp_not_configured', 'SMTP is not configured (set SMTP_HOST and SMTP_FROM in the settings).');
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    throw new MailError('smtp_invalid', 'SMTP port must be 1-65535.');
  }
  if (!cfg.from || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cfg.from)) {
    throw new MailError('smtp_invalid', 'SMTP_FROM must be a valid e-mail address.');
  }
  if (cfg.user && !cfg.password) {
    throw new MailError('smtp_invalid', 'SMTP password is not set (SMTP_USER requires a password).');
  }
  if (cfg.secure !== 'none' && cfg.secure !== 'starttls' && cfg.secure !== 'tls') {
    throw new MailError('smtp_invalid', 'SMTP_SECURE must be none, starttls or tls.');
  }
}

// setSmtpPassword(config, password): store or clear the SMTP
// password. Empty (or missing) deletes the file. Mode 600.
function setSmtpPassword(config, password) {
  const file = smtpPasswordFile(config);
  if (!password) {
    try { fs.unlinkSync(file); } catch (e) { /* already gone */ }
    return { password_set: false };
  }
  if (typeof password !== 'string' || password.length > 512 || /[\r\n]/.test(password)) {
    throw new MailError('smtp_invalid', 'SMTP password must be a string of at most 512 characters, no line breaks.');
  }
  fs.writeFileSync(file, `${password}\n`, { mode: 0o600 });
  return { password_set: true };
}

// --- raw SMTP client (stdlib only) -----------------------------------------

class SmtpConnection {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.waiters = [];
    this.closed = false;
    this.socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    this.socket.on('error', (err) => this.failAll(err));
    this.socket.on('close', () => { this.closed = true; this.failAll(new Error('connection closed')); });
  }

  drain() {
    let idx;
    while ((idx = this.buffer.indexOf('\r\n')) !== -1) {
      const line = this.buffer.slice(0, idx).toString('utf8');
      this.buffer = this.buffer.slice(idx + 2);
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(line);
    }
  }

  failAll(err) {
    while (this.waiters.length) this.waiters.shift().reject(err);
  }

  // readLine(): one SMTP reply line. Multi-line replies (code
  // followed by '-') are consumed here: the caller only sees the
  // final line, which carries the code.
  readLine(timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SMTP timeout waiting for a reply')), timeoutMs);
      const onLine = (line) => {
        clearTimeout(timer);
        if (/^\d{3}-/.test(line)) {
          // Continuation line of a multi-line reply: keep reading.
          this.readLine(timeoutMs).then(resolve, reject);
          return;
        }
        resolve(line);
      };
      this.waiters.push({ resolve: onLine, reject: (e) => { clearTimeout(timer); reject(e); } });
    });
  }

  async command(line, expect, timeoutMs) {
    this.socket.write(`${line}\r\n`);
    const reply = await this.readLine(timeoutMs);
    const code = Number.parseInt(reply.slice(0, 3), 10);
    if (expect && code !== expect) {
      throw new Error(`SMTP server rejected the command (reply: ${reply.slice(0, 120)})`);
    }
    return reply;
  }

  async readGreeting(timeoutMs) {
    const reply = await this.readLine(timeoutMs);
    const code = Number.parseInt(reply.slice(0, 3), 10);
    if (code !== 220) throw new Error(`SMTP server greeting failed (reply: ${reply.slice(0, 120)})`);
    return reply;
  }
}

function connectPlain(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('SMTP connection timed out')); }, timeoutMs);
    socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

function connectTls(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('SMTP connection timed out')); }, timeoutMs);
    socket.once('secureConnect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

function upgradeToTls(socket, host, timeoutMs) {
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, servername: host });
    const timer = setTimeout(() => { secure.destroy(); reject(new Error('SMTP STARTTLS timed out')); }, timeoutMs);
    secure.once('secureConnect', () => { clearTimeout(timer); resolve(secure); });
    secure.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

// sendMail(config, {to, subject, text}): send one plain-text
// e-mail. Throws MailError on a configuration problem, Error on
// a transport/protocol problem. The password never appears in
// any error message.
async function sendMail(config, { to, subject, text }) {
  const cfg = readSmtpConfig(config);
  validateSmtpConfig(cfg);
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    throw new MailError('invalid_request', 'Recipient must be a valid e-mail address.');
  }
  const timeoutMs = SMTP_TIMEOUT_MS;
  let socket;
  try {
    if (cfg.secure === 'tls') {
      socket = await connectTls(cfg.host, cfg.port, timeoutMs);
    } else {
      socket = await connectPlain(cfg.host, cfg.port, timeoutMs);
    }
    let conn = new SmtpConnection(socket);
    await conn.readGreeting(timeoutMs);
    await conn.command('EHLO wireguard-installer', 250, timeoutMs);
    if (cfg.secure === 'starttls') {
      const reply = await conn.command('STARTTLS', 220, timeoutMs).catch((e) => {
        throw new Error(`STARTTLS failed: ${e.message}`);
      });
      void reply;
      const secureSocket = await upgradeToTls(socket, cfg.host, timeoutMs);
      conn = new SmtpConnection(secureSocket);
      socket = secureSocket;
      await conn.command('EHLO wireguard-installer', 250, timeoutMs);
    }
    if (cfg.user) {
      await conn.command('AUTH LOGIN', 334, timeoutMs);
      await conn.command(Buffer.from(cfg.user, 'utf8').toString('base64'), 334, timeoutMs);
      await conn.command(Buffer.from(cfg.password, 'utf8').toString('base64'), 235, timeoutMs);
    }
    await conn.command(`MAIL FROM:<${cfg.from}>`, 250, timeoutMs);
    await conn.command(`RCPT TO:<${to}>`, 250, timeoutMs);
    await conn.command('DATA', 354, timeoutMs);
    const messageId = `<${Date.now()}.${Math.random().toString(36).slice(2)}@wireguard-installer>`;
    const date = new Date().toUTCString();
    const safeText = String(text).replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
    const data = [
      `From: ${cfg.from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Date: ${date}`,
      `Message-ID: ${messageId}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      safeText,
      '.',
      '',
    ].join('\r\n');
    socket.write(data);
    const reply = await conn.readLine(timeoutMs);
    const code = Number.parseInt(reply.slice(0, 3), 10);
    if (code !== 250) throw new Error(`SMTP server rejected the message (reply: ${reply.slice(0, 120)})`);
    try { await conn.command('QUIT', 221, timeoutMs); } catch (e) { /* already sent; ignore */ }
    return { sent: true, message_id: messageId };
  } catch (e) {
    if (e instanceof MailError) throw e;
    throw new Error(`Sending e-mail failed: ${e.message}`);
  } finally {
    try { if (socket) socket.destroy(); } catch (e) { /* ignore */ }
  }
}

// sendPasswordReset(config, user, token): the forgot-password
// e-mail for one user. The link uses APP_URL when it is set;
// without it the mail carries the token itself and tells the
// user to enter it on the forgot-password page. The token is
// the same one-time token the CLI flow uses (1 hour, single
// use) — no second token type exists.
async function sendPasswordReset(config, user, token) {
  const current = readCurrent(config);
  const appUrl = (current.APP_URL || config.APP_URL || '').replace(/\/$/, '');
  const resetPath = `/forgot-password?username=${encodeURIComponent(user.username)}&token=${encodeURIComponent(token)}`;
  const lines = [
    `Hello ${user.username},`,
    '',
    'You (or someone else) asked to reset the password for your WireGuard Installer account.',
    '',
  ];
  if (appUrl) {
    lines.push(`Reset your password here (valid for 1 hour, works once): ${appUrl}${resetPath}`);
  } else {
    lines.push('Open the forgot-password page in the WireGuard Installer GUI and enter this one-time reset token (valid for 1 hour, works once):');
    lines.push(token);
  }
  lines.push('', 'If you did not ask for this, ignore this e-mail — your password stays unchanged.');
  await sendMail(config, {
    to: user.email,
    subject: 'Reset your WireGuard Installer password',
    text: lines.join('\n'),
  });
}

module.exports = {
  MailError,
  smtpPasswordFile,
  readSmtpConfig,
  smtpStatus,
  smtpConfigured,
  validateSmtpConfig,
  setSmtpPassword,
  sendMail,
  sendPasswordReset,
};
