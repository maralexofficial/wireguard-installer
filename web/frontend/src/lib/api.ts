// src/lib/api.ts - typed client for the Express backend API.
// The browser talks ONLY to Express (/api). It never talks to the
// privileged agent directly and never sees the agent token.
import type { TFunction } from "i18next";

export interface UserInfo {
  user_id: number;
  username: string;
  role: string;
  email: string;
  must_change_password: boolean;
  // Two-factor authentication (0.2.13): present on the login
  // responses (the /me response carries the session payload,
  // which has no 2FA state — the Security page reads /api/account
  // instead). Optional because older sessions lack them.
  twofa_enabled?: boolean;
  twofa_required?: boolean;
}

// LoginResult: a password-only login returns the UserInfo; when
// 2FA is enabled or required, the agent answers with a pending
// token instead (200, no session yet) — the frontend completes
// the login with the code (login/2fa) or the forced setup
// (setup/confirm-pending). See docs/AGENT.md for the contract.
export type LoginResult =
  | UserInfo
  | { twofa_required: true; twofa_setup_required?: false; pending_token: string; username: string }
  | { twofa_setup_required: true; twofa_required?: false; pending_token: string; username: string };

export interface TwoFactorSetupStart {
  otpauth_url: string;
  secret: string;
}

export interface TwoFactorBackupCodes {
  backup_codes: string[];
}

export interface Client {
  name: string;
  tunnel_ip: string;
  public_key: string;
  type?: string;
  endpoint: string | null;
  latest_handshake: string | null;
  transfer_rx: number | null;
  transfer_tx: number | null;
  connected: boolean;
}

export interface ServerShow {
  interface: string;
  server_ip: string;
  network: string;
  listen_port: number;
  endpoint: string;
  client_dns: string;
  ip_forwarding: string;
  gui_enabled: string;
  base_path: string;
  config: string;
  managed_clients: number;
  state: string;
  // Added by the agent (0.2.8), not by the CLI: the agent's own
  // bind address and its version, shown on the Server page.
  agent_bind: string;
  agent_version: string;
}

export interface GuiUser {
  username: string;
  role: string;
  must_change_password: boolean;
  created_at: string;
  last_login_at: string | null;
  email: string;
  display_name: string | null;
  is_master?: boolean;
  // Online flag (0.2.21): at least one active (not expired,
  // not revoked) GUI session. Derived Express-side from the
  // session registry and added to the users list response;
  // only the boolean, no session details.
  online?: boolean;
}

export interface Account {
  id: number;
  username: string;
  role: string;
  email: string;
  display_name: string | null;
  must_change_password: boolean;
  is_master?: boolean;
  created_at: string;
  last_login_at: string | null;
  // Two-factor authentication (0.2.13, from the agent).
  twofa_enabled: boolean;
  twofa_required: boolean;
  twofa_backup_codes_left: number;
  // Per-user preferences (0.2.16, from the agent): '' means
  // "use the app default" (APP_LANGUAGE / APP_THEME).
  language: string;
  theme: string;
}

export interface GuiSession {
  id: string;
  username: string;
  device: string;
  browser: string;
  os: string;
  ip: string | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  current: boolean;
}

// Audit log entry (0.2.16): one row of audit.db's audit_log
// table. `client` is shown as-is (peer name, username, or
// empty); it never contains token material — the token
// fingerprint only ever goes to the agent's stderr line, never
// into the database (see agent/lib/audit.js).
export interface AuditEntry {
  id: number;
  action: string;
  client: string;
  detail: string;
  created_at: string | null;
}

export interface AuditList {
  entries: AuditEntry[];
  total: number;
  actions: string[];
}

export interface DashboardSummary {
  server: {
    interface: string;
    state: string;
    endpoint: string;
    network: string;
    server_ip: string;
    listen_port: number;
  };
  clients_total: number;
  clients_connected: number;
  recent_clients: {
    name: string;
    tunnel_ip: string;
    connected: boolean;
    latest_handshake: string | null;
  }[];
  doctor: { ok: boolean; issues: string[] };
}

export interface HistorySample {
  sampled_at: string;
  handshake_at: string | null;
  transfer_rx: number;
  transfer_tx: number;
}

export interface HistoryStats {
  sessions: number;
  connected_minutes: number;
  last_connections: { started_at: string; ended_at: string | null; duration_minutes: number }[];
}

export interface ClientHistory {
  name: string;
  public_key: string;
  days: number;
  samples: HistorySample[];
  stats: HistoryStats;
  traffic: { sampled_at: string; rx_bytes: number; tx_bytes: number }[];
}

export interface SettingsUpdateResult {
  updated: Record<string, string>;
  restart_required: { gui: boolean; agent: boolean; interface: boolean };
  applied: string[];
  apply_failed: string[];
}

export type TranslateFn = TFunction<"common", undefined>;

export interface Settings {
  settings: Record<string, string>;
  // SMTP status from the agent (GET /api/settings): the password
  // itself never leaves the agent — only password_set.
  smtp: {
    configured: boolean;
    password_set: boolean;
    host: string;
    port: number;
    user: string;
    from: string;
    secure: "none" | "starttls" | "tls";
  };
  agent: { reachable: boolean; version: string | null };
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // A non-JSON response is a server error, not a success.
  }
  if (!res.ok) {
    const body = (data || {}) as { error?: string; message?: string };
    throw new ApiError(res.status, body.error || "request_failed", body.message || `Request failed (${res.status}).`);
  }
  return data as T;
}

export const api = {
  login: (username: string, password: string) =>
    request<LoginResult>("/api/auth/login", { method: "POST", body: JSON.stringify({ username, password }) }),
  // Second login step (0.2.13): the TOTP code (or a backup code)
  // for the pending login. Returns the full UserInfo on success.
  login2fa: (pending_token: string, code: string) =>
    request<UserInfo>("/api/auth/login/2fa", { method: "POST", body: JSON.stringify({ pending_token, code }) }),
  // Two-factor setup (0.2.13). The session pair is for the
  // logged-in user (Security page); the pending pair is the
  // forced setup at login (no session yet). confirm-pending
  // completes the login and returns the UserInfo + backup codes.
  // The session start takes the current password (0.2.14, step
  // 1 of the stepped modal) — the agent verifies it before any
  // secret is generated.
  twofaSetupStart: (password: string) =>
    request<TwoFactorSetupStart>("/api/auth/2fa/setup/start", { method: "POST", body: JSON.stringify({ password }) }),
  twofaSetupConfirm: (code: string) =>
    request<{ enabled: boolean } & TwoFactorBackupCodes>("/api/auth/2fa/setup/confirm", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),
  twofaSetupStartPending: (pending_token: string) =>
    request<TwoFactorSetupStart>("/api/auth/2fa/setup/start-pending", {
      method: "POST",
      body: JSON.stringify({ pending_token }),
    }),
  twofaSetupConfirmPending: (pending_token: string, code: string) =>
    request<UserInfo & TwoFactorBackupCodes>("/api/auth/2fa/setup/confirm-pending", {
      method: "POST",
      body: JSON.stringify({ pending_token, code }),
    }),
  twofaDisable: (password: string, code: string) =>
    request<{ disabled: boolean }>("/api/auth/2fa/disable", {
      method: "POST",
      body: JSON.stringify({ password, code }),
    }),
  twofaRegenerateBackupCodes: (code: string) =>
    request<TwoFactorBackupCodes>("/api/auth/2fa/backup-codes", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),
  logout: () => request<{ logged_out: boolean }>("/api/auth/logout", { method: "POST" }),
  me: () => request<UserInfo>("/api/auth/me"),
  changePassword: (current_password: string, new_password: string) =>
    request<{ password_changed: boolean }>("/api/auth/change-password", {
      method: "POST",
      body: JSON.stringify({ current_password, new_password }),
    }),
  forgotPassword: (username: string, reset_token: string, new_password: string) =>
    request<{ password_reset: boolean }>("/api/auth/forgot-password", {
      method: "POST",
      body: JSON.stringify({ username, reset_token, new_password }),
    }),
  // Forgot password BY E-MAIL: the server always answers the same
  // generic response, whether the address exists or not — the UI
  // must never reveal whether an address is registered.
  forgotPasswordRequest: (email: string) =>
    request<{ request_received: boolean; smtp_configured: boolean }>("/api/auth/forgot-password-request", {
      method: "POST",
      body: JSON.stringify({ email }),
    }),
  smtpConfigured: () => request<{ smtp_configured: boolean }>("/api/auth/smtp-configured"),
  account: () => request<Account>("/api/account"),
  updateProfile: (display_name: string | null) =>
    request<{ username: string; email: string; display_name: string | null; language: string; theme: string }>(
      "/api/account/profile",
      {
        method: "PATCH",
        body: JSON.stringify({ display_name }),
      },
    ),
  // Save the own language/theme preferences (0.2.16): PATCH
  // /api/account/profile with only the prefs fields — the
  // backend leaves every field alone that is not sent, so a
  // prefs save never clears the display name. Values are ''
  // ("App-Sprache" / "App-Theme" = app default) or one of the
  // allowlisted values; the agent validates them.
  updatePreferences: (prefs: { language?: string; theme?: string }) =>
    request<{ username: string; email: string; display_name: string | null; language: string; theme: string }>(
      "/api/account/profile",
      {
        method: "PATCH",
        body: JSON.stringify(prefs),
      },
    ),
  updateEmail: (email: string) =>
    request<{ username: string; email: string; display_name: string | null }>("/api/account/email", {
      method: "PATCH",
      body: JSON.stringify({ email }),
    }),
  // Rename your own account (0.2.5). The backend re-issues the
  // session cookie with the new name; the caller should reload
  // the account afterwards like the other profile saves do.
  updateUsername: (username: string) =>
    request<{ username: string; email: string; display_name: string | null }>("/api/account/username", {
      method: "PATCH",
      body: JSON.stringify({ username }),
    }),

  dashboard: () => request<DashboardSummary>("/api/server/dashboard"),

  listClients: () => request<Client[]>("/api/clients"),
  createClient: (name?: string, publicKey?: string) =>
    request<{ name: string; tunnel_ip: string; device_held_key: boolean }>("/api/clients", {
      method: "POST",
      body: JSON.stringify({ name: name || undefined, publicKey: publicKey || undefined }),
    }),
  revokeClient: (name: string) =>
    request<{ revoked: string }>(`/api/clients/${encodeURIComponent(name)}?confirm=YES`, { method: "DELETE" }),
  exportClient: (name: string) =>
    request<{ name: string; profile: string }>(`/api/clients/${encodeURIComponent(name)}/export?confirm=YES`),
  // Connection history for one peer (0.2.7): samples, stats
  // and the per-interval traffic series, from the agent's
  // history.db. `days` is clamped to 1..90 by the backend.
  clientHistory: (name: string, days = 7) =>
    request<ClientHistory>(`/api/clients/${encodeURIComponent(name)}/history?days=${days}`),

  serverStatus: () => request<{ interface: string; status: string }>("/api/server/status"),
  serverShow: () => request<ServerShow>("/api/server/show"),
  serverAction: (action: "start" | "stop" | "restart") =>
    request<{ server: string; ok: boolean }>(`/api/server/${action}`, {
      method: "POST",
      body: JSON.stringify(action === "restart" ? { confirm: "YES" } : {}),
    }),
  serverLogs: (lines = 100) => request<{ interface: string; lines: string[] }>(`/api/server/logs?lines=${lines}`),
  // Live console (0.2.16): SSE tail of the service journals.
  // EventSource needs a plain URL (no custom headers — auth
  // rides on the session cookie, same origin), so this returns
  // the URL instead of fetching. `services` is gui, agent,
  // wg-quick or a comma list; `level` is a syslog level.
  serverLogsStreamUrl: (services: string, level: string, backlog = 100) =>
    `/api/server/logs/stream?services=${encodeURIComponent(services)}&level=${encodeURIComponent(level)}&backlog=${backlog}`,

  // Audit log (0.2.16): the agent's audit.db, paginated.
  // `actions` in the response is the distinct action list from
  // the table, so the filter dropdown offers exactly the actions
  // that exist. Dates are ISO strings; the backend normalises
  // the two stored created_at formats for comparison.
  auditList: (params: { limit?: number; offset?: number; action?: string; search?: string; from?: string; to?: string }) => {
    const q = new URLSearchParams();
    if (params.limit !== undefined) q.set("limit", String(params.limit));
    if (params.offset !== undefined) q.set("offset", String(params.offset));
    if (params.action) q.set("action", params.action);
    if (params.search) q.set("search", params.search);
    if (params.from) q.set("from", params.from);
    if (params.to) q.set("to", params.to);
    return request<AuditList>(`/api/audit?${q.toString()}`);
  },
  serverDoctor: () => request<{ ok: boolean; issues: string[] }>("/api/server/doctor"),
  serverSync: () => request<{ synced: boolean }>("/api/server/sync", { method: "POST" }),

  listUsers: () => request<{ users: GuiUser[] }>("/api/users"),
  // E-mail is REQUIRED for every user (the backend rejects a
  // missing or invalid address) — no user is created without one.
  createUser: (username: string, role: string, email: string, password?: string, display_name?: string) =>
    request<{ username: string; role: string; generated_password: string | null }>("/api/users", {
      method: "POST",
      body: JSON.stringify({ username, role, password: password || undefined, email, display_name: display_name || undefined }),
    }),
  // E-mail can be changed to another valid address, never cleared
  // to empty (the backend rejects that) — so `email` is a plain
  // string here, not `string | null`.
  updateUser: (username: string, fields: { role?: string; email?: string; display_name?: string | null }) =>
    request<{ username: string; role?: string; email?: string; display_name?: string | null }>(
      `/api/users/${encodeURIComponent(username)}`,
      { method: "PATCH", body: JSON.stringify(fields) },
    ),
  updateUserRole: (username: string, role: string) =>
    request<{ username: string; role: string }>(`/api/users/${encodeURIComponent(username)}`, {
      method: "PATCH",
      body: JSON.stringify({ role }),
    }),
  issueResetToken: (username: string) =>
    request<{ username: string; reset_token: string; expires_at: string }>(
      `/api/users/${encodeURIComponent(username)}/reset-token`,
      { method: "POST", body: JSON.stringify({}) },
    ),
  deleteUser: (username: string) =>
    request<{ deleted: string }>(`/api/users/${encodeURIComponent(username)}`, { method: "DELETE" }),

  // GUI sessions (0.2.10): which browsers are logged in, from
  // where. Own sessions via /api/account/sessions, anyone's via
  // /api/users/:username/sessions (manager/superadmin only).
  // Revoking returns whether it was the caller's CURRENT session
  // — then the frontend logs out locally (the cookie is already
  // dead) and shows the logout toast on /login.
  listOwnSessions: () => request<{ sessions: GuiSession[] }>("/api/account/sessions"),
  revokeOwnSession: (id: string) =>
    request<{ revoked: string; current: boolean }>(`/api/account/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listUserSessions: (username: string) =>
    request<{ sessions: GuiSession[] }>(`/api/users/${encodeURIComponent(username)}/sessions`),
  revokeUserSession: (username: string, id: string) =>
    request<{ revoked: string; current: boolean }>(
      `/api/users/${encodeURIComponent(username)}/sessions/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),

  settings: () => request<Settings>("/api/settings"),
  // Branding for the login page (no session yet): the app title
  // and logo URL, plus the app defaults for language + theme
  // (0.2.16: APP_LANGUAGE / APP_THEME — the login page renders
  // in the app default until someone logs in). Public endpoint
  // — no secrets, only display values, re-read from
  // installer.conf on every request.
  branding: () =>
    request<{ app_title: string; app_logo_url: string; app_language: string; app_theme: string; spinner_color: string }>("/api/branding"),
  updateSettings: (settings: Record<string, string>) =>
    request<SettingsUpdateResult>("/api/settings", { method: "POST", body: JSON.stringify({ settings }) }),
  // The SMTP password lives in <base>/smtp-password (mode 600),
  // never in installer.conf and never in a GET response: an empty
  // password clears the stored one.
  setSmtpPassword: (password: string) =>
    request<{ password_set: boolean }>("/api/settings/smtp-password", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),
  // Test e-mail: no `to` sends to the caller's own address.
  sendTestEmail: (to?: string) =>
    request<{ sent: boolean; to: string; message_id: string }>("/api/settings/test-email", {
      method: "POST",
      body: JSON.stringify({ to: to || undefined }),
    }),
  restartServices: () =>
    request<{ restart_scheduled: boolean; services: string[] }>("/api/settings/restart-services", {
      method: "POST",
      body: JSON.stringify({}),
    }),
};

// isValidEmail: the same rule the backend enforces (see
// web/server/lib/validate.js and agent/lib/validate.js) —
// non-empty, at most 254 chars, one @, a dot after it. Used for
// client-side validation only; the server checks again.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function isValidEmail(email: string): boolean {
  return typeof email === "string" && email.length <= 254 && EMAIL_RE.test(email);
}

// isValidUsername: the same rule the backend enforces for user
// creation and renames (agent/lib/users.js, web/server/lib/
// validate.js) — letters, digits, hyphen, underscore, 1-32
// chars. Client-side validation only; the server checks again.
const USERNAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;
export function isValidUsername(username: string): boolean {
  return typeof username === "string" && USERNAME_RE.test(username);
}

// formatBytes: human-readable transfer sizes for the client list.
export function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes === undefined) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

// formatHandshake: "2 min ago" / "never" for the client list.
// The translate function comes from the caller (useTranslation
// 'common') so the strings live in the locale files, not here.
export function formatHandshake(iso: string | null, t: TranslateFn): string {
  if (!iso) return t("never");
  const ms = Date.now() - Date.parse(iso);
  if (Number.isNaN(ms) || ms < 0) return "—";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return t("time.secondsAgo", { count: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("time.minutesAgo", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("time.hoursAgo", { count: hours });
  return t("time.daysAgo", { count: Math.floor(hours / 24) });
}

// formatDateTime: a timestamp in the user's language ("last login",
// "created"). Null renders as "—"; the caller maps null to the
// translated "never" where that reads better.
export function formatDateTime(iso: string | null, lang: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(lang);
}
