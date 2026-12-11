// src/lib/pagination.ts - pure pagination math for the generic
// Pagination component (0.2.17). Every long table in the GUI
// paginates with the same per-page options (25/50/100, Audit
// pattern) — the numbers live here once, not per page.
//
// Pure and node-testable (see tests/table-helpers-check.js).

// The per-page options every paginated table offers.
export const PER_PAGE_OPTIONS = [25, 50, 100] as const;

// The default per-page count for client-side tables (Audit
// keeps its own server-side default of 50).
export const DEFAULT_PER_PAGE = 25;

// pageCountFor: how many pages `total` items need at `perPage`
// per page. At least 1, so "Seite 1 von 1" renders even for an
// empty table instead of "Seite 1 von 0".
export function pageCountFor(total: number, perPage: number): number {
  return Math.max(1, Math.ceil(Math.max(0, total) / Math.max(1, perPage)));
}

// clampPage: keep a 0-based page inside [0, pageCount-1].
// Used when the filter narrows (page 4 of 5 becomes page 4 of
// 2) or the per-page count grows.
export function clampPage(page: number, pageCount: number): number {
  return Math.max(0, Math.min(page, Math.max(1, pageCount) - 1));
}

// paginateItems: the slice of `items` shown on `page` (0-based)
// with `perPage` rows. An out-of-range page yields an empty
// slice, never an exception.
export function paginateItems<T>(items: T[], page: number, perPage: number): T[] {
  const start = Math.max(0, page) * Math.max(1, perPage);
  return items.slice(start, start + Math.max(1, perPage));
}
