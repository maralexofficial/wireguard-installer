'use strict';
// agent/lib/permissions.js - roles and permissions.
//
// THE AGENT CHECKS PERMISSIONS, NEVER ROLES (Alex's decision,
// 2026-12-09). Roles are only bundles of permissions: a role is a
// name in the `roles` table plus rows in `role_permissions`. The
// agent resolves, on EVERY request, fresh from users.db:
// user -> role -> permissions (see lib/users.js userPermissions).
// A role change — or a brand-new role added as data — never needs
// an agent code change.
//
// The identity token carries only the user id (plus the username
// and a role claim for logging); the role/permissions inside the
// token are never trusted for enforcement — the database decides.
//
// Superadmin is NOT a code special-case: it is the role holding
// the wildcard permission `*`, and hasPermission() is
// `has '*' OR has the concrete permission`. A permission invented
// tomorrow is automatically included for superadmin, and for no
// one else.
//
// Canonical permission list (28) — the same list is documented in
// docs/SECURITY.md; do not invent synonyms. (Note: the old comment
// said 28 before audit:read existed — the list actually had 27;
// audit:read makes it 28.)
//   auth:login, dashboard:read, account:read, profile:update,
//   email:update, password:update, two-factor:update,
//   users:read, users:create, users:update, users:delete,
//   users:reset-password,
//   clients:read, clients:create, clients:delete, clients:export,
//   server:read, server:start, server:stop, server:restart,
//   server:logs, server:sync, server:doctor,
//   settings:read, settings:write,
//   sessions:read, sessions:revoke,
//   audit:read
//
// Sessions (0.2.10): a GUI login is a session — who is logged in
// from where (device, IP). `sessions:read` lists sessions,
// `sessions:revoke` logs one out. Every role holds both, but the
// SCOPE is structural, like profile:update: a `user` may only see
// and revoke their OWN sessions (their own account); anyone
// else's sessions need `users:read` on top (manager, superadmin).
// The agent route declares the sessions permission; the handler
// enforces the scope. See docs/ARCHITECTURE.md.
//
// Two-factor authentication (0.2.13): `two-factor:update`
// guards the own-account 2FA setup/disable/backup-codes routes.
// Every role holds it (like password:update) — the scope is
// structural (own account only), never another user's.
//
// Audit (0.2.16): `audit:read` guards the audit-log viewer (GET
// /api/v1/audit). The audit data itself (audit.db, audit_log
// table) has existed since the beginning — only the reader was
// missing. Superadmin only: the log records every mutating action
// by every user, including user management, so no lesser role
// gets it. It is listed explicitly in the superadmin row below
// even though `*` already covers it, so the permission shows up
// in the seeded role_permissions rows and in role listings. The
// live console (SSE tail of the service journals) reuses
// `server:logs` instead — it shows the same journals the Server
// page Logs tab already shows, so no new permission was needed.
// Standard roles (the only four seeded by default):
//   user       - log in, see the dashboard (read-only status view),
//                manage ONLY their own account (profile, e-mail,
//                password, two-factor authentication, own sessions).
//                Nothing else.
//   manager    - everything `user` has, PLUS users:* (manage ALL
//                users) AND clients:* (manage WireGuard peers).
//                No server, no settings.
//   developer  - everything `user` has, PLUS server:* — ONLY the
//                server (status, start/stop/restart, logs, sync,
//                doctor). No clients, no users, no settings.
//   superadmin - `*`: everything, including clients, users,
//                server and settings.
//
// Consequence, by design: clients:* is held by manager and
// superadmin only. A WireGuard peer is NOT a user: peers live in
// the clients table (or files), users live in users.db. Creating
// a peer never creates a login, and a user is never a peer.
const PERMISSIONS = [
  'auth:login', 'dashboard:read', 'account:read', 'profile:update',
  'email:update', 'password:update', 'two-factor:update',
  'users:read', 'users:create', 'users:update', 'users:delete',
  'users:reset-password',
  'clients:read', 'clients:create', 'clients:delete', 'clients:export',
  'server:read', 'server:start', 'server:stop', 'server:restart',
  'server:logs', 'server:sync', 'server:doctor',
  'settings:read', 'settings:write',
  'sessions:read', 'sessions:revoke',
  'audit:read',
];

const USER_PERMISSIONS = [
  'auth:login', 'dashboard:read', 'account:read', 'profile:update',
  'email:update', 'password:update', 'two-factor:update',
  'sessions:read', 'sessions:revoke',
];

const ROLE_PERMISSIONS = {
  user: [...USER_PERMISSIONS],
  manager: [
    ...USER_PERMISSIONS,
    'users:read', 'users:create', 'users:update', 'users:delete',
    'users:reset-password',
    'clients:read', 'clients:create', 'clients:delete', 'clients:export',
  ],
  developer: [
    ...USER_PERMISSIONS,
    'server:read', 'server:start', 'server:stop', 'server:restart',
    'server:logs', 'server:sync', 'server:doctor',
  ],
  superadmin: ['*', 'audit:read'],
};

const ROLES = Object.keys(ROLE_PERMISSIONS);

// Role descriptions for the CLI/GUI (seeded into the roles table).
const ROLE_DESCRIPTIONS = {
  user: 'Log in, see the dashboard, manage only their own account.',
  manager: 'Manage all users and all WireGuard clients.',
  developer: 'Manage the server only (start/stop/restart, logs, sync, doctor).',
  superadmin: 'Everything (wildcard permission *).',
};

function rolePermissions(role) {
  return ROLE_PERMISSIONS[role] || [];
}

// hasPermission(permissions, permission): the single place where a
// permission decision is made. Callers pass the permissions that
// were read from the users database for the identity user — never
// permissions asserted by the caller itself. The wildcard `*`
// grants every permission, including ones invented later. An
// Express frontend MAY pre-check the same matrix for UX (an early
// 403), but that check is never trusted here: the agent re-checks
// authoritatively with the signed user identity (the HMAC-verified
// identity token, then the user + permissions re-loaded from
// users.db). A boolean "allowed" flag from a caller is never
// accepted — it is forgeable and proves no identity.
function hasPermission(permissions, permission) {
  if (!Array.isArray(permissions)) return false;
  return permissions.includes('*') || permissions.includes(permission);
}

module.exports = {
  PERMISSIONS, USER_PERMISSIONS, ROLE_PERMISSIONS, ROLES,
  ROLE_DESCRIPTIONS, rolePermissions, hasPermission,
};
