import { useCallback } from "react";
import { useSearchParams } from "react-router";

// usePersistentTab: the active tab lives in the URL (?tab=<id>),
// so a reload keeps the tab, the URL is shareable, and deep links
// (e.g. the dashboard security alert linking to
// /account?tab=email) keep working. The tab id is validated
// against the VISIBLE tab ids on every render: an unknown id, or
// an id of a tab the user cannot see (permission-gated), falls
// back to the default tab — never a blank page. The default tab
// is stored as a bare URL (no ?tab=), every other tab as
// ?tab=<id>; updates use replace, so switching tabs does not fill
// the browser history. Used by every tabbed page (Settings,
// Account, Security, Server, ClientDetail) — 0.2.15, Alex 2026-12-11: before
// this, two pages only read ?tab= once on mount and none of them
// wrote it back, so a reload always reset to the first tab.
export function usePersistentTab<T extends string>(
  visibleIds: readonly T[],
  defaultId: T,
): [T, (id: T) => void] {
  const [searchParams, setSearchParams] = useSearchParams();
  const param = searchParams.get("tab");
  const activeTab = (visibleIds as readonly string[]).includes(param ?? "")
    ? (param as T)
    : defaultId;
  const setTab = useCallback(
    (id: T) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (id === defaultId) next.delete("tab");
          else next.set("tab", id);
          return next;
        },
        { replace: true },
      );
    },
    [defaultId, setSearchParams],
  );
  return [activeTab, setTab];
}
