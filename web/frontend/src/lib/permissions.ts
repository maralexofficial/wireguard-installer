// src/lib/permissions.ts - the role matrix for the UI.
// This is a MIRROR of agent/lib/permissions.js, used only to hide
// or disable actions the current role may not do. It is NEVER
// enforcement: Express checks the same permission server-side and
// the agent re-checks authoritatively. If this mirror ever
// drifted, the worst case is a visible button that answers 403 —
// never an action that succeeds without permission.
//
// The agent checks PERMISSIONS, never roles: roles are only
// bundles. The wildcard "*" (superadmin) grants every permission,
// including ones invented later — can() handles it here too.
const USER_PERMISSIONS = [
  "auth:login",
  "dashboard:read",
  "account:read",
  "profile:update",
  "email:update",
  "password:update",
  "two-factor:update",
];

export const ROLE_PERMISSIONS: Record<string, string[]> = {
  user: [...USER_PERMISSIONS],
  manager: [
    ...USER_PERMISSIONS,
    "users:read",
    "users:create",
    "users:update",
    "users:delete",
    "users:reset-password",
    "clients:read",
    "clients:create",
    "clients:delete",
    "clients:export",
  ],
  developer: [
    ...USER_PERMISSIONS,
    "server:read",
    "server:start",
    "server:stop",
    "server:restart",
    "server:logs",
    "server:sync",
    "server:doctor",
  ],
  // superadmin holds `*` (everything, including permissions
  // invented later). `audit:read` (0.2.16) is listed explicitly
  // too, like in agent/lib/permissions.js, so the permission
  // shows up in role listings.
  superadmin: ["*", "audit:read"],
};

export const STANDARD_ROLES = ["user", "manager", "developer", "superadmin"] as const;

export function can(role: string | undefined, permission: string): boolean {
  if (!role) return false;
  const permissions = ROLE_PERMISSIONS[role] || [];
  return permissions.includes("*") || permissions.includes(permission);
}
