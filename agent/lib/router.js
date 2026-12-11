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
// database role lacks the permission -> 403.
//
// No first-login force (Alex, 2026-12-10): a user with the
// generated initial password and/or the placeholder e-mail
// superadmin@local logs in normally and reaches every page —
// the old forced change-password gate (403 + the confirmed
// skip-first-login) was removed in 0.2.11. The GUI shows a
// dismissible dashboard alert instead while the initial
// password and/or the placeholder e-mail are still active.
// must_change_password is still tracked (it clears on a password
// change) and still reported in login/me responses, so the
// frontend can decide when to warn.
//
// No direct agent call without a signed identity is accepted,
// except /health (unauthenticated) and the entry points
// POST /api/v1/auth/login, POST /api/v1/auth/login/2fa,
// POST /api/v1/auth/2fa/setup/start-pending,
// POST /api/v1/auth/2fa/setup/confirm-pending,
// POST /api/v1/auth/reset-password,
// POST /api/v1/auth/forgot-password-request and
// GET /api/v1/auth/smtp-status (agent token only — they are how
// a user proves themselves, or asks for a reset, in the first
// place). The login/2fa + setup-pending entry points take a
// pending login token (issued by /login after the password was
// verified, 5 minutes, single use) instead of an identity — the
// user has no session yet at that point. Internal CLI admin
// commands (wireguard user ..., wireguard agent token-*) run as
// root locally and are separate; they never go through HTTP.
//
// Login brute-force guard: 5 failed logins per username within
// 10 minutes -> 429. Kept in memory only.
const { authenticate } = require('./auth');
const { parseJsonBody } = require('./validate');
const { hasPermission } = require('./permissions');
const { verifyIdentity, loadIdentitySecret } = require('./identity');
const { audit } = require('./audit');
const users = require('./users');
const totp = require('./totp');
const settings = require('./settings');
const mail = require('./mail');
const handlers = require('./handlers');
const logstream = require('./logstream');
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
//   audit:read     - GET /api/v1/audit (0.2.16): the audit-log
//                    viewer. Superadmin only — the log records
//                    every mutating action by every user.
//   logs/stream    - GET /api/v1/logs/stream (0.2.16): SSE tail
//                    of the service journals, permission
//                    server:logs (same as the Logs tab).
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
//   two-factor     - POST /api/v1/auth/login/2fa (no identity —
//                    pending login token, see lib/totp.js),
//                    POST /api/v1/auth/2fa/setup/start|confirm,
//                    disable, backup-codes (identity +
//                    two-factor:update, own account only), and the
//                    pending-token setup pair
//                    setup/start-pending|confirm-pending (no
//                    identity — the pending login token proves
//                    the password was just verified). The login
//                    state machine (0.2.13, documented in
//                    docs/AGENT.md for the Android app): password
//                    ok + 2FA enabled -> { twofa_required: true,
//                    pending_token }; password ok + policy
//                    requires 2FA + none set up ->
//                    { twofa_setup_required: true, pending_token };
//                    otherwise the full user record. The second
//                    step (login/2fa) and the forced setup
//                    (confirm-pending) complete the login and
//                    return the full user record.
const ROUTES = [
  { method: 'GET', pattern: /^\/health$/, permission: null, identity: false, handler: (ctx) => ({ status: 'ok', version: ctx.config.VERSION }) },
  { method: 'POST', pattern: /^\/api\/v1\/auth\/login$/, permission: null, identity: false, handler: 'login' },
  { method: 'POST', pattern: /^\/api\/v1\/auth\/login\/2fa$/, permission: null, identity: false, handler: 'loginTwoFa' },
  { method: 'POST', pattern: /^\/api\/v1\/auth\/2fa\/setup\/start$/, permission: 'two-factor:update', identity: true, handler: 'twoFaSetupStart' },
  { method: 'POST', pattern: /^\/api\/v1\/auth\/2fa\/setup\/confirm$/, permission: 'two-factor:update', identity: true, handler: 'twoFaSetupConfirm' },
  { method: 'POST', pattern: /^\/api\/v1\/auth\/2fa\/setup\/start-pending$/, permission: null, identity: false, handler: 'twoFaSetupStartPending' },
  { method: 'POST', pattern: /^\/api\/v1\/auth\/2fa\/setup\/confirm-pending$/, permission: null, identity: false, handler: 'twoFaSetupConfirmPending' },
  { method: 'POST', pattern: /^\/api\/v1\/auth\/2fa\/disable$/, permission: 'two-factor:update', identity: true, handler: 'twoFaDisable' },
  { method: 'POST', pattern: /^\/api\/v1\/auth\/2fa\/backup-codes$/, permission: 'two-factor:update', identity: true, handler: 'twoFaBackupCodes' },
  { method: 'GET', pattern: /^\/api\/v1\/auth\/me$/, permission: null, identity: true, handler: 'getMe' },
  { method: 'POST', pattern: /^\/api\/v1\/auth\/change-password$/, permission: 'password:update', identity: true, handler: 'changePassword' },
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
  // Live console (0.2.16): SSE tail of the service journals.
  // `stream: true` means the handler owns the response (it
  // writes SSE headers and ends the stream itself) — handle()
  // must not sendJson() afterwards. Permission is server:logs,
  // the same as the Server page Logs tab: the stream shows the
  // same journals, no new permission.
  { method: 'GET', pattern: /^\/api\/v1\/logs\/stream$/, permission: 'server:logs', identity: true, stream: true, handler: (ctx, _b, _m, q, req, res) => logstream.handleLogStream(ctx, q, req, res) },
  // Audit log reader (0.2.16): the data has existed since the
  // beginning (audit.db), only the reader was missing. Superadmin
  // only (audit:read) — the log records every mutating action.
  { method: 'GET', pattern: /^\/api\/v1\/audit$/, permission: 'audit:read', identity: true, handler: (ctx, _b, _m, q) => handlers.getAuditLog(ctx, q) },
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
    // Two-factor authentication (0.2.13): a password alone is NOT
    // a login when 2FA is enabled or required for this user. The
    // caller gets a pending token and completes the login with a
    // code (POST /api/v1/auth/login/2fa) or, when the policy
    // requires 2FA and none is set up, with a forced setup
    // (POST /api/v1/auth/2fa/setup/start-pending +
    // confirm-pending). Nothing is recorded yet — the login only
    // counts once the second factor (or the forced setup) is done.
    const twofaState = await users.getTotpState(ctx.config, username);
    if (twofaState.enabled) {
      const pending = totp.createPendingLogin(username);
      return { twofa_required: true, pending_token: pending.token, username: result.username };
    }
    if (totp.twofaRequiredForUser(ctx.config, result)) {
      const pending = totp.createPendingLogin(username);
      return { twofa_setup_required: true, pending_token: pending.token, username: result.username };
    }
    return completeLogin(ctx, username);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    recordLoginFailure(username);
    throw new ApiError(401, 'invalid_credentials', 'Invalid username or password.');
  }
}

// completeLogin(ctx, username): finish a login — the first login
// of the initial superadmin logs the reminder once, the login
// time is stamped, and the full user record is returned (with
// the 2FA state the frontend needs). Called by handleLogin and
// by the two second-factor completions (login/2fa,
// setup/confirm-pending) — a login only counts here, never at
// the password step alone.
async function completeLogin(ctx, username) {
  const user = await users.getUser(ctx.config, username);
  if (!user) throw new ApiError(401, 'invalid_credentials', 'Invalid username or password.');
  if (user.username === users.INITIAL_SUPERADMIN_USER && user.must_change_password) {
    await users.maybeLogInitialSuperadmin(ctx.config);
  }
  // Stamp the login time (best effort — never blocks a login).
  await users.recordLoginAt(ctx.config, username);
  return {
    user_id: user.id,
    username: user.username,
    role: user.role,
    email: user.email,
    must_change_password: user.must_change_password,
    first_login_skipped: user.first_login_skipped,
    twofa_enabled: Boolean(user.totp_enabled),
    twofa_required: totp.twofaRequiredForUser(ctx.config, user),
  };
}

// handleLoginTwoFa(ctx, body): the second login step —
// POST /api/v1/auth/login/2fa { pending_token, code }. The code
// is a 6-digit TOTP code or an 8-digit backup code (consumed on
// use). On success the pending token is consumed and the login
// completes (full user record). On failure the pending token
// stays valid until expiry so the user can retry — but failed
// codes are rate-limited per username (5 per 10 minutes -> 429).
// When 2FA was disabled between the two steps (CLI reset), the
// pending login is dead: fail closed, never fall through to a
// password-only login.
async function handleLoginTwoFa(ctx, body) {
  const pendingToken = body.pending_token;
  const code = body.code;
  if (typeof pendingToken !== 'string' || typeof code !== 'string') {
    throw new ApiError(400, 'invalid_request', 'pending_token and code are required.');
  }
  const pending = totp.getPendingLogin(pendingToken);
  if (!pending) {
    throw new ApiError(401, 'invalid_pending', 'The login session has expired. Log in again.');
  }
  const username = pending.username;
  if (!totp.totpAllowed(username)) {
    throw new ApiError(429, 'too_many_attempts', 'Too many failed codes. Try again later.');
  }
  const user = await users.getUser(ctx.config, username);
  if (!user || !user.totp_enabled) {
    totp.consumePendingLogin(pendingToken);
    throw new ApiError(401, 'invalid_pending', 'The login session has expired. Log in again.');
  }
  const ok = await users.verifyUserCode(ctx.config, user, code);
  if (!ok) {
    totp.recordTotpFailure(username);
    throw new ApiError(401, 'invalid_code', 'Invalid code.');
  }
  totp.consumePendingLogin(pendingToken);
  // The role may have changed between the two steps (5-minute
  // window) — re-check the login permission, like handleLogin.
  const permissions = await users.userPermissions(ctx.config, user.role);
  if (!hasPermission(permissions, 'auth:login')) {
    await audit(ctx.config, 'forbidden', username, 'permission=auth:login', ctx.fingerprint);
    throw new ApiError(403, 'forbidden', 'This account may not log in.');
  }
  return completeLogin(ctx, username);
}

// startSetupForUser(config, user): generate a fresh secret and
// hold it as a pending setup (in-memory, 10 minutes) — it is
// only written to the database (encrypted) once the user proves
// it with a valid code. Returns the otpauth:// URL for the QR
// code and the manual key. The secret is returned once, to the
// authenticated session that asked for it.
async function startSetupForUser(config, user) {
  if (user.totp_enabled) {
    throw new ApiError(400, 'invalid_request', 'Two-factor authentication is already enabled.');
  }
  const secret = totp.generateSecret();
  totp.createPendingSetup(user.username, secret);
  return { otpauth_url: totp.otpauthUrl(totp.issuerName(config), user.username, secret), secret };
}

async function handleTwoFaSetupStart(ctx, body) {
  // Step 1 of the stepped setup modal (0.2.14): the current
  // password is verified HERE, server-side, before anything
  // else proceeds — a frontend-only check would be worthless.
  // Missing password -> 400, wrong password -> 401 (same shape
  // as handleTwoFaDisable). The pending secret is only created
  // after the password checks out.
  const password = body && body.password;
  if (typeof password !== 'string' || !password) {
    throw new ApiError(400, 'invalid_request', 'password is required.');
  }
  const user = await users.getUser(ctx.config, ctx.identity.username);
  if (!user) throw new ApiError(404, 'not_found', 'Account not found.');
  if (!users.verifyPassword(password, user.password_hash)) {
    throw new ApiError(401, 'invalid_credentials', 'Current password is wrong.');
  }
  return startSetupForUser(ctx.config, user);
}

// activateTwoFa(config, username, secret, fingerprint): store the
// encrypted secret, mark 2FA enabled, mint the backup codes and
// audit the activation. Shared by the logged-in confirm and the
// pending-login confirm. Returns the backup codes (plaintext,
// shown once by the caller).
async function activateTwoFa(config, username, secret, fingerprint) {
  const encrypted = totp.encryptSecret(config, secret);
  await users.setTotpSecret(config, username, encrypted);
  const user = await users.getUser(config, username);
  const codes = totp.generateBackupCodes();
  await users.replaceBackupCodes(config, user.id, codes.hashes);
  await audit(config, 'two-factor-enabled', username, '', fingerprint);
  return codes.plain;
}

async function handleTwoFaSetupConfirm(ctx, body) {
  const code = body.code;
  if (typeof code !== 'string') {
    throw new ApiError(400, 'invalid_request', 'code is required.');
  }
  const user = await users.getUser(ctx.config, ctx.identity.username);
  if (!user) throw new ApiError(404, 'not_found', 'Account not found.');
  if (user.totp_enabled) {
    throw new ApiError(400, 'invalid_request', 'Two-factor authentication is already enabled.');
  }
  const pending = totp.getPendingSetup(user.username);
  if (!pending) {
    throw new ApiError(400, 'invalid_request', 'No two-factor setup in progress. Start the setup again.');
  }
  if (!totp.totpAllowed(user.username)) {
    throw new ApiError(429, 'too_many_attempts', 'Too many failed codes. Try again later.');
  }
  if (!totp.verifyTotp(pending.secret, code)) {
    totp.recordTotpFailure(user.username);
    throw new ApiError(401, 'invalid_code', 'Invalid code.');
  }
  totp.clearPendingSetup(user.username);
  const backupCodes = await activateTwoFa(ctx.config, user.username, pending.secret, ctx.fingerprint);
  return { enabled: true, backup_codes: backupCodes };
}

// handleTwoFaSetupStartPending / handleTwoFaSetupConfirmPending:
// the forced setup at login — the user has no session yet, so
// the pending login token (from /login, after the password was
// verified) is the credential. Confirm-pending also completes
// the login and returns the full user record plus the backup
// codes, so Express can sign the session cookie.
async function handleTwoFaSetupStartPending(ctx, body) {
  const pending = totp.getPendingLogin(body.pending_token);
  if (!pending) {
    throw new ApiError(401, 'invalid_pending', 'The login session has expired. Log in again.');
  }
  const user = await users.getUser(ctx.config, pending.username);
  if (!user) throw new ApiError(401, 'invalid_pending', 'The login session has expired. Log in again.');
  return startSetupForUser(ctx.config, user);
}

async function handleTwoFaSetupConfirmPending(ctx, body) {
  const code = body.code;
  if (typeof body.pending_token !== 'string' || typeof code !== 'string') {
    throw new ApiError(400, 'invalid_request', 'pending_token and code are required.');
  }
  const pending = totp.getPendingLogin(body.pending_token);
  if (!pending) {
    throw new ApiError(401, 'invalid_pending', 'The login session has expired. Log in again.');
  }
  const user = await users.getUser(ctx.config, pending.username);
  if (!user) throw new ApiError(401, 'invalid_pending', 'The login session has expired. Log in again.');
  if (user.totp_enabled) {
    totp.consumePendingLogin(body.pending_token);
    throw new ApiError(400, 'invalid_request', 'Two-factor authentication is already enabled.');
  }
  const setup = totp.getPendingSetup(user.username);
  if (!setup) {
    throw new ApiError(400, 'invalid_request', 'No two-factor setup in progress. Start the setup again.');
  }
  if (!totp.totpAllowed(user.username)) {
    throw new ApiError(429, 'too_many_attempts', 'Too many failed codes. Try again later.');
  }
  if (!totp.verifyTotp(setup.secret, code)) {
    totp.recordTotpFailure(user.username);
    throw new ApiError(401, 'invalid_code', 'Invalid code.');
  }
  totp.clearPendingSetup(user.username);
  const backupCodes = await activateTwoFa(ctx.config, user.username, setup.secret, ctx.fingerprint);
  totp.consumePendingLogin(body.pending_token);
  const login = await completeLogin(ctx, user.username);
  return { ...login, backup_codes: backupCodes };
}

// handleTwoFaDisable(ctx, body): disable 2FA — needs the current
// password AND a valid code (TOTP or backup code). Both factors,
// because disabling 2FA removes a security control. Clears the
// secret and every backup code. Express revokes the user's other
// sessions afterwards (same as on enable).
async function handleTwoFaDisable(ctx, body) {
  const password = body.password;
  const code = body.code;
  if (typeof password !== 'string' || typeof code !== 'string') {
    throw new ApiError(400, 'invalid_request', 'password and code are required.');
  }
  const user = await users.getUser(ctx.config, ctx.identity.username);
  if (!user || !user.totp_enabled) {
    throw new ApiError(400, 'invalid_request', 'Two-factor authentication is not enabled.');
  }
  if (!users.verifyPassword(password, user.password_hash)) {
    throw new ApiError(401, 'invalid_credentials', 'Current password is wrong.');
  }
  if (!totp.totpAllowed(user.username)) {
    throw new ApiError(429, 'too_many_attempts', 'Too many failed codes. Try again later.');
  }
  const ok = await users.verifyUserCode(ctx.config, user, code);
  if (!ok) {
    totp.recordTotpFailure(user.username);
    throw new ApiError(401, 'invalid_code', 'Invalid code.');
  }
  await users.clearTotp(ctx.config, user.username);
  await audit(ctx.config, 'two-factor-disabled', user.username, '', ctx.fingerprint);
  return { disabled: true };
}

// handleTwoFaBackupCodes(ctx, body): regenerate the backup codes
// — needs a valid TOTP code (a backup code cannot mint new
// backup codes). The old codes die with the regenerate; the new
// ones are returned once.
async function handleTwoFaBackupCodes(ctx, body) {
  const code = body.code;
  if (typeof code !== 'string') {
    throw new ApiError(400, 'invalid_request', 'code is required.');
  }
  const user = await users.getUser(ctx.config, ctx.identity.username);
  if (!user || !user.totp_enabled) {
    throw new ApiError(400, 'invalid_request', 'Two-factor authentication is not enabled.');
  }
  if (!totp.totpAllowed(user.username)) {
    throw new ApiError(429, 'too_many_attempts', 'Too many failed codes. Try again later.');
  }
  const secret = user.totp_secret ? totp.decryptSecret(ctx.config, user.totp_secret) : null;
  if (!secret || !totp.verifyTotp(secret, code)) {
    totp.recordTotpFailure(user.username);
    throw new ApiError(401, 'invalid_code', 'Invalid code.');
  }
  const codes = totp.generateBackupCodes();
  await users.replaceBackupCodes(ctx.config, user.id, codes.hashes);
  await audit(ctx.config, 'two-factor-backup-codes', user.username, '', ctx.fingerprint);
  return { backup_codes: codes.plain };
}

// --- own account -----------------------------------------------------------
// Ownership is structural here, not a permission check on a
// username parameter: these routes only ever act on the identity
// user (ctx.identity.username). There is no way to address
// another user's account through them — a `user` role can read
// and change ONLY their own profile, e-mail and password.

async function publicProfile(config, user) {
  return {
    id: user.id, username: user.username, role: user.role,
    email: user.email || null, display_name: user.display_name || null,
    must_change_password: user.must_change_password,
    first_login_skipped: user.first_login_skipped,
    is_master: Boolean(user.is_master),
    created_at: user.created_at, last_login_at: user.last_login_at || null,
    // Two-factor authentication (0.2.13): whether the user has
    // 2FA enabled, whether the policy requires it for them, and
    // how many backup codes are left. The secret itself is never
    // exposed — only these three facts.
    twofa_enabled: Boolean(user.totp_enabled),
    twofa_required: totp.twofaRequiredForUser(config, user),
    twofa_backup_codes_left: await users.countBackupCodes(config, user.id),
    // Per-user preferences (0.2.16): '' = app default
    // (APP_LANGUAGE / APP_THEME); the frontend resolves the
    // effective language/theme from these + the app defaults.
    language: user.language || '',
    theme: user.theme || '',
  };
}

async function handleGetAccount(ctx) {
  const user = await users.getUser(ctx.config, ctx.identity.username);
  if (!user) throw new ApiError(404, 'not_found', 'Account not found.');
  return publicProfile(ctx.config, user);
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
  return { ...(await publicProfile(ctx.config, user)), permissions };
}

async function handleUpdateOwnProfile(ctx, body) {
  // Own preferences (0.2.16): display_name and/or language
  // and/or theme. At least one field must be present; the
  // agent validates every value against its allowlist and
  // writes users.db. Ownership is structural (identity user
  // only) — there is no way to write another user's prefs.
  const fields = {};
  if (body.display_name !== undefined) fields.display_name = body.display_name;
  if (body.language !== undefined) fields.language = body.language;
  if (body.theme !== undefined) fields.theme = body.theme;
  if (Object.keys(fields).length === 0) {
    throw new ApiError(400, 'invalid_request', 'display_name, language or theme is required.');
  }
  try {
    const result = await users.updateUserProfile(ctx.config, ctx.identity.username, fields, ctx.identity.username);
    const changed = Object.keys(fields).map((f) => `field=${f}`).join(' ');
    await audit(ctx.config, 'user-profile-change', ctx.identity.username, changed, ctx.fingerprint);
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
    // 0.2.17: the actor is the client (was '' with by= buried
    // in the detail); the detail is structured (stored as JSON).
    await audit(ctx.config, 'smtp-password-change', ctx.identity.username, { password_set: result.password_set }, ctx.fingerprint);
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
    // 0.2.17: the actor is the client (was '' with by= buried
    // in the detail); the changed keys are the detail object
    // itself (stored as JSON, rendered as pairs in the GUI).
    await audit(ctx.config, 'settings-change', ctx.identity.username, result.updated || {}, ctx.fingerprint);
    return result;
  } catch (e) {
    if (e instanceof settings.SettingsError) throw new ApiError(e.status, e.code, e.message);
    throw e;
  }
}

async function handleRestartServices(ctx) {
  const result = settings.scheduleRestart();
  // 0.2.17: the actor is the client (was '' with by= buried
  // in the detail); the detail is structured (stored as JSON).
  await audit(ctx.config, 'settings-restart-services', ctx.identity.username, { services: result.services.join(',') }, ctx.fingerprint);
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
    else if (route.handler === 'loginTwoFa') result = await handleLoginTwoFa(ctx, body);
    else if (route.handler === 'twoFaSetupStart') result = await handleTwoFaSetupStart(ctx, body);
    else if (route.handler === 'twoFaSetupConfirm') result = await handleTwoFaSetupConfirm(ctx, body);
    else if (route.handler === 'twoFaSetupStartPending') result = await handleTwoFaSetupStartPending(ctx, body);
    else if (route.handler === 'twoFaSetupConfirmPending') result = await handleTwoFaSetupConfirmPending(ctx, body);
    else if (route.handler === 'twoFaDisable') result = await handleTwoFaDisable(ctx, body);
    else if (route.handler === 'twoFaBackupCodes') result = await handleTwoFaBackupCodes(ctx, body);
    else if (route.handler === 'changePassword') result = await handleChangePassword(ctx, body);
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
    else if (route.stream) {
      // A streaming route owns its response: the handler writes
      // the SSE headers and ends the stream itself. Validation
      // errors thrown BEFORE the first write are still answered
      // as JSON by the catch below (headers not sent yet).
      await route.handler(ctx, body, match, query, req, res);
      return;
    }
    else result = await route.handler(ctx, body, match, query);
    return sendJson(res, 200, result);
  } catch (err) {
    // A streaming route may already have sent its SSE headers:
    // never try to answer with JSON then (Node throws on a
    // second writeHead) — just end the stream.
    if (res.headersSent) {
      try { res.end(); } catch (e) { /* already closed */ }
      return;
    }
    if (err instanceof ApiError) return sendError(res, err.status, err.code, err.message);
    // Never leak stack traces, tokens or key material in a 500.
    process.stderr.write(`${new Date().toISOString()} agent error: ${err && err.message ? err.message : 'unknown'}\n`);
    return sendError(res, 500, 'internal', 'Internal error.');
  }
}

module.exports = { handle, sendJson, sendError };
