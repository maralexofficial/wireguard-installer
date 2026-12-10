'use strict';
// agent/lib/router.js - route table, authentication and permission
// enforcement. Every response is JSON; error responses never contain
// HTML, tokens or private keys.
//
// DUAL-CHECK (Alex's decision, 2026-12-09 — same principle as the
// docker-watchdog broker). Two checks, two different principals:
//
//   1. Express checks FIRST (Phase 3, for UX and an early 403):
//      login/session, role, permission.
//   2. The agent checks AUTHORITATIVELY: it gets NO boolean from
//      Express. It gets a signed user identity — a short-lived
//      token (X-Agent-Identity) that Express signs with a shared
//      secret (HMAC-SHA256, see lib/identity.js). The agent
//      verifies the signature itself, then loads the user and
//      their permissions from users.db and checks the permission
//      for exactly this action. Only then does it execute.
//
//   A third credential authenticates the CALLER to the agent:
//   the agent token (Authorization: Bearer <token>) proves the
//   request comes from Express / the operator's tooling.
//
// What the agent NEVER trusts:
//   - any `allowed: true/false` flag or role claim from Express —
//     a forged flag or a `role: "superadmin"` claim in the identity
//     payload changes nothing, because the agent loads the role and
//     permissions for the uid from its own users.db on every
//     request. A uid that does not exist is rejected.
//   - an identity token without a valid signature, an expired
//     token, or a token issued before the user's last password
//     change — all are rejected with 403 + an audit-log entry.
//
// Status codes: missing/wrong agent token -> 401; missing, forged,
// expired or revoked identity -> 403; valid identity but the
// database role lacks the permission -> 403; first-login change
// pending -> 403 password_change_required (except change-password,
// e-mail change and the confirmed skip-first-login — see below).
//
// First-login gate: after the first login with the example
// credentials (superadmin/superadmin, superadmin@local) the user
// must change the password AND the e-mail, OR explicitly confirm
// the skip. The prompt comes exactly once (Alex, 2026-12-09): a
// confirmed skip sets first_login_skipped=1 and the gate never
// applies to that user again. The skip is audit-logged.
//
// First-login gate: a user with must_change_password=1 may only
// call POST /api/v1/auth/change-password; every other route
// answers 403 password_change_required.
//
// No direct agent call without a signed identity is accepted,
// except /health (unauthenticated) and the entry points
// POST /api/v1/auth/login, POST /api/v1/auth/reset-password,
// POST /api/v1/auth/forgot-password-request and
// GET /api/v1/auth/smtp-status (agent token only — they are how
// a user proves themselves, or asks for a reset, in the first
// place). Internal CLI admin commands (wireguard user ...,
// wireguard agent token-*) run as root locally and are separate; they
// never go through HTTP.
//
// Login brute-force guard: 5 failed logins per username within
// 10 minutes -> 429. Kept in memory only.
const { authenticate } = require('./auth');
const { parseJsonBody } = require('./validate');
const { hasPermission } = require('./permissions');
const { verifyIdentity, loadIdentitySecret } = require('./identity');
const { audit } = require('./audit');
const users = require('./users');
const settings = require('./settings');
const mail = require('./mail');
const handlers = require('./handlers');
const { ApiError } = handlers;

// Login attempts: username -> [timestamps]. In-memory only.
const LOGIN_FAILURES = new Map();
const LOGIN_MAX_FAILURES = 5;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;

// Rate limits for the two e-mail actions that need no login:
// forgot-password requests (per e-mail address) and the
// superadmin test e-mail (per username). 5 per 10 minutes each.
// In-memory only, same pattern as the login guard.
const EMAIL_RATE_LIMITS = new Map();
const EMAIL_MAX_ATTEMPTS = 5;
const EMAIL_WINDOW_MS = 10 * 60 * 1000;

function emailAllowed(key) {
  const now = Date.now();
  const attempts = (EMAIL_RATE_LIMITS.get(key) || []).filter((t) => now - t < EMAIL_WINDOW_MS);
  EMAIL_RATE_LIMITS.set(key, attempts);
  return attempts.length < EMAIL_MAX_ATTEMPTS;
}

function recordEmailAttempt(key) {
  const attempts = EMAIL_RATE_LIMITS.get(key) || [];
  attempts.push(Date.now());
  EMAIL_RATE_LIMITS.set(key, attempts);
}

function loginAllowed(username) {
  const now = Date.now();
  const attempts = (LOGIN_FAILURES.get(username) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
  LOGIN_FAILURES.set(username, attempts);
  return attempts.length < LOGIN_MAX_FAILURES;
}

function recordLoginFailure(username) {
  const attempts = LOGIN_FAILURES.get(username) || [];
  attempts.push(Date.now());
  LOGIN_FAILURES.set(username, attempts);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: code, message });
}

// Route table. `permission` is the ONE permission the route
// needs — the agent checks permissions, never roles (see
// lib/permissions.js). null means the route needs no user identity
// (health, login, reset-password). `identity: true` marks routes
// that need a signed user identity + the listed permission.
// The table is the single audit point: a reviewer reads here
// which permission guards which route.
//
//   dashboard:read - GET /api/v1/dashboard (summary for `user`)
//   account:read   - GET /api/v1/account (own profile only)
//   profile:update - PATCH /api/v1/account/profile (own only)
//   email:update   - PATCH /api/v1/account/email (own only)
//   profile:update - PATCH /api/v1/account/username (own only)
//   password:update- POST /api/v1/auth/change-password (own only)
//   clients:*      - manager + superadmin only
//   client history - GET /api/v1/clients/:name/history
//                    (clients:read): samples, stats and traffic
//                    for one peer, from <base>/history.db.
//                    The agent samples `wg show dump` every
//                    5 minutes (see lib/history.js); history
//                    only accrues while the agent runs.
//   server:*       - developer + superadmin only
//   users:*        - manager + superadmin only
//   settings:*     - superadmin only
//   SMTP           - GET /api/v1/settings/smtp (settings:read),
//                    POST /api/v1/settings/smtp-password and
//                    POST /api/v1/settings/test-email
//                    (settings:write); the SMTP password lives in
//                    <base>/smtp-password, never in installer.conf.
//   forgot-password by e-mail - POST /api/v1/auth/forgot-password-request
//                    (no identity; same generic response whether the
//                    address exists or not — no user enumeration).
//   auth:me        - GET /api/v1/auth/me (0.2.10): the caller's OWN
//                    fresh identity + permissions, re-loaded from
//                    users.db. Express calls it as the Dual-Check
//                    part 2 for the GUI session routes, whose data
//                    (the Express session registry) the agent does
//                    not own. No permission declared: it returns
//                    only the caller's own record.
const ROUTES = [
  { method: 'GET', pattern: /^\/health$/, permission: null, identity: false, handler: (ctx) => ({ status: 'ok', version: ctx.config.VERSION }) },
  { method: 'POST', pattern: /^\/api\/v1\/auth\/login$/, permission: null, identity: false, handler: 'login' },
  { method: 'GET', pattern: /^\/api\/v1\/auth\/me$/, permission: null, identity: true, handler: 'getMe' },
  { method: 'POST', pattern: /^\/api\/v1\/auth\/change-password$/, permission: 'password:update', identity: true, handler: 'changePassword' },
  { method: 'POST', pattern: /^\/api\/v1\/auth\/skip-first-login$/, permission: 'password:update', identity: true, handler: 'skipFirstLogin' },
  { method: 'POST', pattern: /^\/api\/v1\/auth\/reset-password$/, permission: null, identity: false, handler: 'resetPassword' },
  { method: 'POST', pattern: /^\/api\/v1\/auth\/forgot-password-request$/, permission: null, identity: false, handler: 'forgotPasswordRequest' },
  { method: 'GET', pattern: /^\/api\/v1\/auth\/smtp-status$/, permission: null, identity: false, handler: (ctx) => ({ smtp_configured: mail.smtpConfigured(ctx.config) }) },
  { method: 'GET', pattern: /^\/api\/v1\/dashboard$/, permission: 'dashboard:read', identity: true, handler: (ctx) => handlers.dashboardSummary(ctx) },
  { method: 'GET', pattern: /^\/api\/v1\/account$/, permission: 'account:read', identity: true, handler: 'getAccount' },
  { method: 'PATCH', pattern: /^\/api\/v1\/account\/profile$/, permission: 'profile:update', identity: true, handler: 'updateOwnProfile' },
  { method: 'PATCH', pattern: /^\/api\/v1\/account\/email$/, permission: 'email:update', identity: true, handler: 'updateOwnEmail' },
  { method: 'PATCH', pattern: /^\/api\/v1\/account\/username$/, permission: 'profile:update', identity: true, handler: 'updateOwnUsername' },
  { method: 'GET', pattern: /^\/api\/v1\/clients$/, permission: 'clients:read', identity: true, handler: (ctx) => handlers.listClients(ctx) },
  { method: 'POST', pattern: /^\/api\/v1\/clients$/, permission: 'clients:create', identity: true, handler: (ctx, body) => handlers.createClient(ctx, body) },
  { method: 'DELETE', pattern: /^\/api\/v1\/clients\/([^/]+)$/, permission: 'clients:delete', identity: true, handler: (ctx, body, m) => handlers.deleteClient(ctx, decodeURIComponent(m[1]), body) },
  { method: 'GET', pattern: /^\/api\/v1\/clients\/([^/]+)\/export$/, permission: 'clients:export', identity: true, handler: (ctx, _b, m, q) => handlers.exportClient(ctx, decodeURIComponent(m[1]), q) },
  { method: 'GET', pattern: /^\/api\/v1\/clients\/([^/]+)\/history$/, permission: 'clients:read', identity: true, handler: (ctx, _b, m, q) => handlers.getClientHistory(ctx, decodeURIComponent(m[1]), q) },
  { method: 'GET', pattern: /^\/api\/v1\/server\/status$/, permission: 'server:read', identity: true, handler: (ctx) => handlers.serverStatus(ctx) },
  { method: 'GET', pattern: /^\/api\/v1\/server\/show$/, permission: 'server:read', identity: true, handler: (ctx) => handlers.serverShow(ctx) },
  { method: 'POST', pattern: /^\/api\/v1\/server\/start$/, permission: 'server:start', identity: true, handler: (ctx, body) => handlers.serverAction(ctx, 'start', body) },
  { method: 'POST', pattern: /^\/api\/v1\/server\/stop$/, permission: 'server:stop', identity: true, handler: (ctx, body) => handlers.serverAction(ctx, 'stop', body) },
  { method: 'POST', pattern: /^\/api\/v1\/server\/restart$/, permission: 'server:restart', identity: true, handler: (ctx, body) => handlers.serverAction(ctx, 'restart', body) },
  { method: 'GET', pattern: /^\/api\/v1\/logs$/, permission: 'server:logs', identity: true, handler: (ctx, _b, _m, q) => handlers.getLogs(ctx, q) },
  { method: 'POST', pattern: /^\/api\/v1\/sync$/, permission: 'server:sync', identity: true, handler: (ctx) => handlers.syncConfig(ctx) },
  { method: 'GET', pattern: /^\/api\/v1\/doctor$/, permission: 'server:doctor', identity: true, handler: (ctx) => handlers.doctor(ctx) },
  { method: 'GET', pattern: /^\/api\/v1\/users$/, permission: 'users:read', identity: true, handler: async (ctx) => ({ users: await users.listUsers(ctx.config) }) },
  { method: 'POST', pattern: /^\/api\/v1\/users$/, permission: 'users:create', identity: true, handler: 'createUser' },
  { method: 'PATCH', pattern: /^\/api\/v1\/users\/([^/]+)$/, permission: 'users:update', identity: true, handler: 'updateUser' },
  { method: 'DELETE', pattern: /^\/api\/v1\/users\/([^/]+)$/, permission: 'users:delete', identity: true, handler: 'deleteUser' },
  { method: 'POST', pattern: /^\/api\/v1\/users\/([^/]+)\/reset-token$/, permission: 'users:reset-password', identity: true, handler: 'createResetToken' },
  { method: 'POST', pattern: /^\/api\/v1\/settings$/, permission: 'settings:write', identity: true, handler: 'updateSettings' },
  { method: 'POST', pattern: /^\/api\/v1\/settings\/restart-services$/, permission: 'settings:write', identity: true, handler: 'restartServices' },
  { method: 'GET', pattern: /^\/api\/v1\/settings\/smtp$/, permission: 'settings:read', identity: true, handler: (ctx) => mail.smtpStatus(ctx.config) },
  { method: 'POST', pattern: /^\/api\/v1\/settings\/smtp-password$/, permission: 'settings:write', identity: true, handler: 'setSmtpPassword' },
  { method: 'POST', pattern: /^\/api\/v1\/settings\/test-email$/, permission: 'settings:write', identity: true, handler: 'testEmail' },
];

// verifyUserIdentity(config, req, fingerprint): the authoritative
// second check. Verifies the HMAC signature, expiry and shape of
// the X-Agent-Identity token, then re-loads the user from
// users.db — the database, not the token, decides role and
// permissions. Returns the identity object or throws an ApiError
// (403, + audit entry). The token's role claim is returned only
// for logging; it is never used for enforcement.
async function verifyUserIdentity(config, req, fingerprint) {
  const token = req.headers['x-agent-identity'];
  const secret = loadIdentitySecret(config);
  if (!secret) {
    // Fail closed: without the shared secret the agent cannot
    // verify any identity, so no identity-requiring route runs.
    await audit(config, 'identity-rejected', '', 'identity secret unavailable', fingerprint);
    throw new ApiError(503, 'identity_unavailable', 'Identity verification is unavailable.');
  }
  const check = verifyIdentity(secret, token);
  if (!check.ok) {
    await audit(config, 'identity-rejected', '', `reason=${check.error}`, fingerprint);
    if (check.error === 'identity_expired') {
      throw new ApiError(403, 'identity_expired', 'The signed identity has expired.');
    }
    throw new ApiError(403, 'invalid_identity', 'A valid signed user identity is required.');
  }
  const payload = check.payload;
  const user = await users.getUserById(config, payload.uid);
  if (!user || user.username !== payload.username) {
    await audit(config, 'identity-rejected', '', `reason=unknown_user uid=${payload.uid}`, fingerprint);
    throw new ApiError(403, 'invalid_identity', 'A valid signed user identity is required.');
  }
  // Revocation via password change: a token issued before the
  // user's last password change is dead, even if not expired yet.
  if (user.password_changed_at) {
    const changedAt = new Date(`${user.password_changed_at.replace(' ', 'T')}Z`).getTime();
    if (!Number.isNaN(changedAt) && payload.iat * 1000 < changedAt) {
      await audit(config, 'identity-rejected', user.username, 'reason=password_changed', fingerprint);
      throw new ApiError(403, 'identity_revoked', 'The signed identity was revoked by a password change.');
    }
  }
  // The role in the token is informational only; the database
  // role is what enforcement uses. A mismatch is worth an audit
  // line (someone tried to claim a different role).
  if (payload.role && payload.role !== user.role) {
    await audit(config, 'identity-role-mismatch', user.username, `claimed=${payload.role} actual=${user.role}`, fingerprint);
  }
  return {
    user_id: user.id,
    username: user.username,
    role: user.role,
    must_change_password: user.must_change_password,
    email: user.email,
    first_login_skipped: user.first_login_skipped,
  };
}

async function handleLogin(ctx, body) {
  const username = body.username;
  const password = body.password;
  if (typeof username !== 'string' || typeof password !== 'string') {
    throw new ApiError(400, 'invalid_request', 'username and password are required.');
  }
  if (!loginAllowed(username)) {
    throw new ApiError(429, 'too_many_attempts', 'Too many failed login attempts. Try again later.');
  }
  try {
    // Returns user info only — NO token. Express signs a
    // short-lived identity token with the shared secret and sends
    // it as X-Agent-Identity on every API call.
    const result = await users.authenticate(ctx.config, username, password);
    // auth:login is a real permission, not a formality: a role
    // without it may not log in at all (403, after the password
    // check, so usernames cannot be probed).
    const permissions = await users.userPermissions(ctx.config, result.role);
    if (!hasPermission(permissions, 'auth:login')) {
      await audit(ctx.config, 'forbidden', username, 'permission=auth:login', ctx.fingerprint);
      throw new ApiError(403, 'forbidden', 'This account may not log in.');
    }
    // First login of the initial superadmin: log the example
    // credentials once (see lib/users.js) — whichever happens
    // first, this login or an agent start.
    if (result.username === users.INITIAL_SUPERADMIN_USER && result.must_change_password) {
      await users.maybeLogInitialSuperadmin(ctx.config);
    }
    // Stamp the login time (best effort — never blocks the login).
    await users.recordLoginAt(ctx.config, username);
    return result;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    recordLoginFailure(username);
    throw new ApiError(401, 'invalid_credentials', 'Invalid username or password.');
  }
}

// --- own account -----------------------------------------------------------
// Ownership is structural here, not a permission check on a
// username parameter: these routes only ever act on the identity
// user (ctx.identity.username). There is no way to address
// another user's account through them — a `user` role can read
// and change ONLY their own profile, e-mail and password.

function publicProfile(user) {
  return {
    id: user.id, username: user.username, role: user.role,
    email: user.email || null, display_name: user.display_name || null,
    must_change_password: user.must_change_password,
    first_login_skipped: user.first_login_skipped,
    is_master: Boolean(user.is_master),
    created_at: user.created_at, last_login_at: user.last_login_at || null,
  };
}

async function handleGetAccount(ctx) {
  const user = await users.getUser(ctx.config, ctx.identity.username);
  if (!user) throw new ApiError(404, 'not_found', 'Account not found.');
  return publicProfile(user);
}

// handleGetMe: the caller's OWN fresh identity + permissions
// (0.2.10). Express calls this as the Dual-Check part 2 for the
// GUI session routes: the session cookie only proves "this
// browser logged in as this user" — the role inside it can be
// stale (a demoted manager keeps an 8-hour cookie). This
// endpoint re-loads the user and permissions from users.db, so
// Express can enforce the sessions scope (own sessions, or
// anyone's with users:read) on fresh data. It returns only the
// caller's own record — no permission is needed to see oneself,
// so the route declares none.
async function handleGetMe(ctx) {
  const user = await users.getUser(ctx.config, ctx.identity.username);
  if (!user) throw new ApiError(404, 'not_found', 'Account not found.');
  const permissions = await users.userPermissions(ctx.config, user.role);
  return { ...publicProfile(user), permissions };
}

async function handleUpdateOwnProfile(ctx, body) {
  if (body.display_name === undefined) {
    throw new ApiError(400, 'invalid_request', 'display_name is required.');
  }
  try {
    const result = await users.updateUserProfile(ctx.config, ctx.identity.username, { display_name: body.display_name }, ctx.identity.username);
    await audit(ctx.config, 'user-profile-change', ctx.identity.username, 'field=display_name', ctx.fingerprint);
    return result;
  } catch (e) {
    throw new ApiError(400, 'invalid_request', e.message);
  }
}

async function handleUpdateOwnEmail(ctx, body) {
  if (body.email === undefined) {
    throw new ApiError(400, 'invalid_request', 'email is required.');
  }
  try {
    const result = await users.updateUserProfile(ctx.config, ctx.identity.username, { email: body.email }, ctx.identity.username);
    await audit(ctx.config, 'user-profile-change', ctx.identity.username, 'field=email', ctx.fingerprint);
    return result;
  } catch (e) {
    throw new ApiError(400, 'invalid_request', e.message);
  }
}

// handleUpdateOwnUsername: rename your OWN account (0.2.5). The
// route is structural — there is no username parameter to address
// someone else with. Permission is profile:update (the username
// is part of your own profile, like the display name); the agent
// enforces the same. The Express route re-issues the session
// cookie with the new name, because identity tokens are bound to
// the username.
async function handleUpdateOwnUsername(ctx, body) {
  if (body.username === undefined || typeof body.username !== 'string') {
    throw new ApiError(400, 'invalid_request', 'username is required.');
  }
  try {
    const result = await users.renameUser(ctx.config, ctx.identity.username, body.username, ctx.identity.username);
    await audit(ctx.config, 'user-username-change', result.username, `from=${ctx.identity.username} by=${ctx.identity.username}`, ctx.fingerprint);
    return result;
  } catch (e) {
    throw new ApiError(400, 'invalid_request', e.message);
  }
}

async function handleChangePassword(ctx, body) {
  const current = body.current_password;
  const next = body.new_password;
  if (typeof current !== 'string' || typeof next !== 'string') {
    throw new ApiError(400, 'invalid_request', 'current_password and new_password are required.');
  }
  const user = await users.getUser(ctx.config, ctx.identity.username);
  if (!user || !users.verifyPassword(current, user.password_hash)) {
    throw new ApiError(401, 'invalid_credentials', 'Current password is wrong.');
  }
  try {
    await users.setPassword(ctx.config, ctx.identity.username, next, false);
  } catch (e) {
    throw new ApiError(400, 'invalid_request', e.message);
  }
  return { password_changed: true };
}

// handleSkipFirstLogin: the CONFIRMED skip of the first-login
// change page (Alex's decision, 2026-12-09). The user confirmed
// in the GUI that the initial password (superadmin/superadmin)
// and the placeholder e-mail (superadmin@local) stay active.
// That is their explicit decision — it is audit-logged here
// (who skipped, when), and the prompt never comes back: the
// first-login gate is lifted for this user for good. No
// reminder loop exists anywhere.
async function handleSkipFirstLogin(ctx) {
  try {
    const result = await users.skipFirstLogin(ctx.config, ctx.identity.username);
    await audit(ctx.config, 'first-login-skipped', ctx.identity.username, 'initial password and placeholder e-mail deliberately kept', ctx.fingerprint);
    return result;
  } catch (e) {
    throw new ApiError(400, 'invalid_request', e.message);
  }
}

async function handleResetPassword(ctx, body) {
  const username = body.username;
  const token = body.reset_token;
  const next = body.new_password;
  if (typeof username !== 'string' || typeof token !== 'string' || typeof next !== 'string') {
    throw new ApiError(400, 'invalid_request', 'username, reset_token and new_password are required.');
  }
  try {
    await users.resetPassword(ctx.config, username, token, next);
  } catch (e) {
    throw new ApiError(400, 'invalid_reset_token', e.message);
  }
  return { password_reset: true };
}

// handleForgotPasswordRequest: forgot password BY E-MAIL. The
// caller gives an e-mail address; the response is ALWAYS the
// same ({ request_received: true, smtp_configured }) — whether
// the address exists or not, so addresses (and users) cannot be
// enumerated. Only when SMTP is configured AND a user with that
// address exists is a one-time reset token created and mailed
// (same token mechanism as the CLI flow: 1 hour, single use).
// When SMTP is not configured nothing is created or sent — the
// GUI then shows the CLI-token fallback. Rate-limited per
// address (5 per 10 minutes) so the endpoint cannot be used to
// spam one mailbox.
async function handleForgotPasswordRequest(ctx, body) {
  const email = body.email;
  if (typeof email !== 'string' || !email.trim()) {
    throw new ApiError(400, 'invalid_request', 'email is required.');
  }
  const address = email.trim().toLowerCase();
  const key = `forgot:${address}`;
  if (!emailAllowed(key)) {
    throw new ApiError(429, 'too_many_attempts', 'Too many reset requests. Try again later.');
  }
  recordEmailAttempt(key);
  const configured = mail.smtpConfigured(ctx.config);
  if (!configured) {
    return { request_received: true, smtp_configured: false };
  }
  const user = await users.getUserByEmail(ctx.config, address);
  if (!user) {
    // Unknown address: same response, no token, no mail.
    return { request_received: true, smtp_configured: true };
  }
  try {
    const result = await users.createResetToken(ctx.config, user.username);
    await mail.sendPasswordReset(ctx.config, user, result.reset_token);
    await audit(ctx.config, 'password-reset-requested', user.username, 'by=email', ctx.fingerprint);
  } catch (e) {
    // A failed send must not reveal whether the address exists
    // either — same generic response, the failure is only in the
    // agent log (without the address? the audit line above only
    // runs on success; here we log the SMTP error, no password).
    process.stderr.write(`${new Date().toISOString()} agent: password reset e-mail failed: ${e.message}\n`);
  }
  return { request_received: true, smtp_configured: true };
}

// handleSetSmtpPassword: store (or clear, with an empty string)
// the SMTP password in <base>/smtp-password (mode 600). The
// password is never returned, never logged, and never stored in
// installer.conf.
async function handleSetSmtpPassword(ctx, body) {
  const password = body.password;
  if (password !== undefined && password !== null && typeof password !== 'string') {
    throw new ApiError(400, 'invalid_request', 'password must be a string.');
  }
  try {
    const result = mail.setSmtpPassword(ctx.config, password || '');
    await audit(ctx.config, 'smtp-password-change', '', `by=${ctx.identity.username} password_set=${result.password_set}`, ctx.fingerprint);
    return result;
  } catch (e) {
    if (e instanceof mail.MailError) throw new ApiError(400, 'invalid_request', e.message);
    throw e;
  }
}

// handleTestEmail: send a test e-mail (superadmin, settings:write,
// confirmed in the UI). Recipient is the identity user's own
// e-mail, unless the caller gives another address. Rate-limited
// per user (5 per 10 minutes). The real SMTP error is returned
// (without credentials) so a misconfiguration can be diagnosed.
async function handleTestEmail(ctx, body) {
  const key = `test-email:${ctx.identity.username}`;
  if (!emailAllowed(key)) {
    throw new ApiError(429, 'too_many_attempts', 'Too many test e-mails. Try again later.');
  }
  recordEmailAttempt(key);
  const to = body && body.to !== undefined ? body.to : null;
  const user = await users.getUser(ctx.config, ctx.identity.username);
  const recipient = to || (user && user.email);
  if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    throw new ApiError(400, 'invalid_request', 'A valid recipient e-mail address is required.');
  }
  try {
    const result = await mail.sendMail(ctx.config, {
      to: recipient,
      subject: 'WireGuard Installer — test e-mail',
      text: [
        'This is a test e-mail from your WireGuard Installer GUI.',
        '',
        'If you can read this, the SMTP settings work.',
      ].join('\n'),
    });
    await audit(ctx.config, 'smtp-test-email', ctx.identity.username, `to=${recipient}`, ctx.fingerprint);
    return { sent: true, to: recipient, message_id: result.message_id };
  } catch (e) {
    if (e instanceof mail.MailError) throw new ApiError(400, 'invalid_request', e.message);
    throw new ApiError(502, 'smtp_failed', e.message);
  }
}

async function handleCreateUser(ctx, body) {
  const username = body.username;
  const role = body.role;
  const password = body.password !== undefined ? body.password : null;
  if (typeof username !== 'string' || typeof role !== 'string') {
    throw new ApiError(400, 'invalid_request', 'username and role are required.');
  }
  if (password !== null && typeof password !== 'string') {
    throw new ApiError(400, 'invalid_request', 'password must be a string.');
  }
  if (body.email !== undefined && body.email !== null && typeof body.email !== 'string') {
    throw new ApiError(400, 'invalid_request', 'email must be a string.');
  }
  if (body.display_name !== undefined && body.display_name !== null && typeof body.display_name !== 'string') {
    throw new ApiError(400, 'invalid_request', 'display_name must be a string.');
  }
  try {
    const result = await users.createUser(ctx.config, username, role, password, { email: body.email || null, display_name: body.display_name || null });
    await audit(ctx.config, 'user-create', username, `role=${result.role} by=${ctx.identity.username}`, ctx.fingerprint);
    return { username: result.username, role: result.role, generated_password: result.generatedPassword };
  } catch (e) {
    throw new ApiError(400, 'invalid_request', e.message);
  }
}

async function handleUpdateUser(ctx, body, match) {
  const username = decodeURIComponent(match[1]);
  const hasRole = body.role !== undefined;
  const hasEmail = body.email !== undefined;
  const hasName = body.display_name !== undefined;
  if (!hasRole && !hasEmail && !hasName) {
    throw new ApiError(400, 'invalid_request', 'role, email or display_name is required.');
  }
  if (hasRole && typeof body.role !== 'string') {
    throw new ApiError(400, 'invalid_request', 'role must be a string.');
  }
  if (hasEmail && body.email !== null && typeof body.email !== 'string') {
    throw new ApiError(400, 'invalid_request', 'email must be a string.');
  }
  if (hasName && body.display_name !== null && typeof body.display_name !== 'string') {
    throw new ApiError(400, 'invalid_request', 'display_name must be a string.');
  }
  try {
    const changed = [];
    if (hasRole) {
      const result = await users.updateUserRole(ctx.config, username, body.role, ctx.identity.username);
      await audit(ctx.config, 'user-role-change', username, `role=${result.role} by=${ctx.identity.username}`, ctx.fingerprint);
      changed.push(`role=${result.role}`);
    }
    if (hasEmail || hasName) {
      const result = await users.updateUserProfile(ctx.config, username, {
        email: hasEmail ? body.email : undefined,
        display_name: hasName ? body.display_name : undefined,
      }, ctx.identity.username);
      await audit(ctx.config, 'user-profile-change', username, `by=${ctx.identity.username}`, ctx.fingerprint);
      changed.push('profile');
      return { username: result.username, role: hasRole ? body.role : undefined, email: result.email, display_name: result.display_name, changed };
    }
    return { username, role: body.role, changed };
  } catch (e) {
    throw new ApiError(400, 'invalid_request', e.message);
  }
}

// handleCreateResetToken: a superadmin issues a one-time reset
// token for a user from the GUI. This is the SAME flow as
// `wireguard user reset-password` (same createResetToken, same 1-hour
// single-use token, same /api/v1/auth/reset-password endpoint
// that consumes it) — no second reset mechanism exists. The
// token is returned once and never logged.
async function handleCreateResetToken(ctx, _body, match) {
  const username = decodeURIComponent(match[1]);
  try {
    const result = await users.createResetToken(ctx.config, username);
    await audit(ctx.config, 'user-reset-token', username, `by=${ctx.identity.username}`, ctx.fingerprint);
    return { username: result.username, reset_token: result.reset_token, expires_at: result.expires_at };
  } catch (e) {
    throw new ApiError(400, 'invalid_request', e.message);
  }
}

async function handleUpdateSettings(ctx, body) {
  try {
    const result = await settings.updateSettings(ctx.config, body);
    const changed = Object.entries(result.updated || {}).map(([k, v]) => `${k}=${v}`).join(' ');
    await audit(ctx.config, 'settings-change', '', `by=${ctx.identity.username} ${changed}`, ctx.fingerprint);
    return result;
  } catch (e) {
    if (e instanceof settings.SettingsError) throw new ApiError(e.status, e.code, e.message);
    throw e;
  }
}

async function handleRestartServices(ctx) {
  const result = settings.scheduleRestart();
  await audit(ctx.config, 'settings-restart-services', '', `by=${ctx.identity.username} services=${result.services.join(',')}`, ctx.fingerprint);
  return result;
}

async function handleDeleteUser(ctx, _body, match) {
  const username = decodeURIComponent(match[1]);
  if (ctx.identity && ctx.identity.username === username) {
    throw new ApiError(400, 'invalid_request', 'You cannot delete your own account.');
  }
  try {
    const result = await users.deleteUser(ctx.config, username);
    await audit(ctx.config, 'user-delete', username, `by=${ctx.identity.username}`, ctx.fingerprint);
    return result;
  } catch (e) {
    throw new ApiError(400, 'invalid_request', e.message);
  }
}

// handle(req, res, config): dispatch one request. Returns nothing;
// the response is always sent, as JSON.
async function handle(req, res, config) {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (e) {
    return sendError(res, 400, 'invalid_request', 'Invalid request URL.');
  }
  const pathname = url.pathname;
  const query = Object.fromEntries(url.searchParams.entries());
  try {
    const route = ROUTES.find((r) => r.method === req.method && r.pattern.test(pathname));
    if (!route) {
      const pathExists = ROUTES.some((r) => r.pattern.test(pathname));
      if (pathExists) return sendError(res, 405, 'method_not_allowed', `Method ${req.method} is not allowed for ${pathname}.`);
      return sendError(res, 404, 'not_found', `Unknown route: ${pathname}`);
    }
    const match = route.pattern.exec(pathname);
    const ctx = { config, query, fingerprint: null, identity: null };

    // 1. Agent token: every route except /health needs it.
    if (pathname !== '/health') {
      const auth = authenticate(req, config.TOKEN_FILE);
      if (!auth.ok) return sendError(res, 401, 'unauthorized', 'A valid agent token is required.');
      ctx.fingerprint = auth.fingerprint;
    }

    // 2. Parse the body (needed by login / change-password / writes).
    let body = {};
    if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE') {
      try {
        body = await parseJsonBody(req);
      } catch (e) {
        return sendError(res, 400, 'invalid_request', e.message);
      }
    }

    // 3. Signed user identity + permission (Dual-Check, part 2).
    if (route.identity) {
      const identity = await verifyUserIdentity(config, req, ctx.fingerprint);
      ctx.identity = identity;
      // First-login gate: a first-login change is pending while
      // the initial password has not been changed OR the e-mail
      // is still the placeholder superadmin@local — unless the
      // user already confirmed the skip (first_login_skipped=1,
      // Alex's decision: the prompt comes exactly once). While
      // pending, only a password change, an e-mail change and
      // the confirmed skip are allowed — everything else answers
      // 403 password_change_required.
      const needsFirstLogin = (identity.must_change_password
        || identity.email === users.INITIAL_SUPERADMIN_EMAIL)
        && !identity.first_login_skipped;
      const isFirstLoginCompletion = pathname === '/api/v1/auth/change-password'
        || pathname === '/api/v1/account/email'
        || pathname === '/api/v1/auth/skip-first-login';
      if (needsFirstLogin && !isFirstLoginCompletion) {
        await audit(config, 'forbidden', identity.username, 'reason=password_change_required', ctx.fingerprint);
        return sendError(res, 403, 'password_change_required', 'Change your password first.');
      }
      if (route.permission) {
        const permissions = await users.userPermissions(config, identity.role);
        if (!hasPermission(permissions, route.permission)) {
          await audit(config, 'forbidden', identity.username, `permission=${route.permission} role=${identity.role}`, ctx.fingerprint);
          return sendError(res, 403, 'forbidden', `Missing permission: ${route.permission}`);
        }
      }
    }

    // 4. Dispatch.
    let result;
    if (route.handler === 'login') result = await handleLogin(ctx, body);
    else if (route.handler === 'changePassword') result = await handleChangePassword(ctx, body);
    else if (route.handler === 'skipFirstLogin') result = await handleSkipFirstLogin(ctx);
    else if (route.handler === 'resetPassword') result = await handleResetPassword(ctx, body);
    else if (route.handler === 'forgotPasswordRequest') result = await handleForgotPasswordRequest(ctx, body);
    else if (route.handler === 'setSmtpPassword') result = await handleSetSmtpPassword(ctx, body);
    else if (route.handler === 'testEmail') result = await handleTestEmail(ctx, body);
    else if (route.handler === 'createUser') result = await handleCreateUser(ctx, body);
    else if (route.handler === 'updateUser') result = await handleUpdateUser(ctx, body, match);
    else if (route.handler === 'getAccount') result = await handleGetAccount(ctx);
    else if (route.handler === 'getMe') result = await handleGetMe(ctx);
    else if (route.handler === 'updateOwnProfile') result = await handleUpdateOwnProfile(ctx, body);
    else if (route.handler === 'updateOwnEmail') result = await handleUpdateOwnEmail(ctx, body);
    else if (route.handler === 'updateOwnUsername') result = await handleUpdateOwnUsername(ctx, body);
    else if (route.handler === 'createResetToken') result = await handleCreateResetToken(ctx, body, match);
    else if (route.handler === 'updateSettings') result = await handleUpdateSettings(ctx, body);
    else if (route.handler === 'restartServices') result = await handleRestartServices(ctx);
    else if (route.handler === 'deleteUser') result = await handleDeleteUser(ctx, body, match);
    else result = await route.handler(ctx, body, match, query);
    return sendJson(res, 200, result);
  } catch (err) {
    if (err instanceof ApiError) return sendError(res, err.status, err.code, err.message);
    // Never leak stack traces, tokens or key material in a 500.
    process.stderr.write(`${new Date().toISOString()} agent error: ${err && err.message ? err.message : 'unknown'}\n`);
    return sendError(res, 500, 'internal', 'Internal error.');
  }
}

module.exports = { handle, sendJson, sendError };
