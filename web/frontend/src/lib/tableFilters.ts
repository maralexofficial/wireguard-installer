// src/lib/tableFilters.ts - pure client-side filter matchers
// for the generic FilterBar (0.2.17). One matcher per table, all
// case-insensitive, all matching the empty query (no filter
// hides everything). The matchers take structural interfaces —
// never the api module — so they stay node-testable without
// DOM/fetch side effects (see tests/table-helpers-check.js).

// matchesQuery: true when `query` (trimmed, lower-cased) is a
// substring of ANY haystack, or when the query is empty.
export function matchesQuery(haystacks: (string | number | null | undefined)[], query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return haystacks.some((h) => h !== null && h !== undefined && String(h).toLowerCase().includes(q));
}

export interface FilterableClient {
  name: string;
  tunnel_ip: string;
  // Connection flag from the API (recent handshake).
  // Absent counts as offline/disconnected.
  connected?: boolean;
}

// matchClient (Clients list): name or tunnel IP.
export function matchClient(client: FilterableClient, query: string): boolean {
  return matchesQuery([client.name, client.tunnel_ip], query);
}

// matchClientStatus (Clients list): the connection-status
// SELECT — '' (all) matches everyone, 'connected' only
// clients with a recent handshake, 'offline' only the rest.
export function matchClientStatus(client: FilterableClient, status: string): boolean {
  if (status === "connected") return client.connected === true;
  if (status === "offline") return client.connected !== true;
  return true;
}

export interface FilterableUser {
  username: string;
  email: string;
  role: string;
  // Online flag (0.2.21): true with at least one active
  // (not expired, not revoked) GUI session — derived
  // Express-side, see web/server/lib/sessions.js
  // onlineUsernames. Absent counts as offline.
  online?: boolean;
}

// matchUser (Users list): username, e-mail or role.
export function matchUser(user: FilterableUser, query: string): boolean {
  return matchesQuery([user.username, user.email, user.role], query);
}

// matchUserStatus (Users list, 0.2.21): the online-status
// SELECT — '' (all) matches everyone, 'online' only users
// with an active session, 'offline' only users without one.
export function matchUserStatus(user: FilterableUser, status: string): boolean {
  if (status === "online") return user.online === true;
  if (status === "offline") return user.online !== true;
  return true;
}

// matchUserRole (Users list, 0.2.21): the role SELECT —
// '' (all roles) matches everyone, otherwise the exact role.
export function matchUserRole(user: FilterableUser, role: string): boolean {
  return !role || user.role === role;
}

// matchLogLine (Server Logs tab): the raw journal line — that
// covers the time, the source (host + unit) and the message in
// one go. Parsed log lines carry no level field, so there is
// nothing else to match on; the source SELECT (distinct
// parsed sources) is the second filter, not a matcher.
export function matchLogLine(line: string, query: string): boolean {
  return matchesQuery([line], query);
}

export interface FilterableSession {
  device: string;
  browser: string;
  os: string;
  ip?: string | null;
}

// matchSession (Sessions list): device, browser, OS or IP.
export function matchSession(session: FilterableSession, query: string): boolean {
  return matchesQuery([session.device, session.browser, session.os, session.ip], query);
}

export interface FilterableConnection {
  started_at: string;
  ended_at: string | null;
  duration_minutes: number;
}

// matchConnection (ClientDetail history): the connection's
// start/end timestamps (ISO, so "2026-12-10" finds that day)
// and its duration in minutes.
export function matchConnection(connection: FilterableConnection, query: string): boolean {
  return matchesQuery([connection.started_at, connection.ended_at, connection.duration_minutes], query);
}
