// sidebarState: the desktop sidebar collapse preference
// (0.2.19, Alex 2026-12-11: the TailAdmin sidebar collapses
// on the PC to an icon-only rail). This is a DEVICE / view
// preference, not an account setting — unlike language and
// theme (0.2.16, stored server-side in users.db) it lives in
// localStorage, the way the template keeps its layout state:
// the same user on a second machine starts expanded there.
// Only the boolean is stored; a missing or unreadable value
// (private mode, storage disabled) means expanded, the
// template default.

export const SIDEBAR_COLLAPSED_KEY = "wg-sidebar-collapsed";

// Minimal storage shape so the helpers are testable without a
// browser (tests/sidebar-state-check.js injects a fake).
export type SidebarStorage = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): SidebarStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadSidebarCollapsed(storage: SidebarStorage | null = defaultStorage()): boolean {
  try {
    return storage?.getItem(SIDEBAR_COLLAPSED_KEY) === "true";
  } catch {
    return false;
  }
}

export function saveSidebarCollapsed(
  collapsed: boolean,
  storage: SidebarStorage | null = defaultStorage(),
): void {
  try {
    storage?.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? "true" : "false");
  } catch {
    // Storage unavailable (private mode): the state still
    // applies for this page load, it just does not persist.
  }
}
