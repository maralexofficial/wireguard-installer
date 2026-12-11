// src/lib/useFilter.ts - the shared client-side filter state
// hook (0.2.17). The FilterBar and every filtered page build
// on it: one query string, one matcher, one memoised filtered
// list. The matcher is a module-level pure function (see
// lib/tableFilters.ts), so the filtered list only recomputes
// when the items or the query change.
import { useMemo, useState } from "react";

export interface FilterState<T> {
  query: string;
  setQuery: (query: string) => void;
  filtered: T[];
}

export function useFilter<T>(items: T[], matcher: (item: T, query: string) => boolean): FilterState<T> {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => items.filter((item) => matcher(item, query)), [items, matcher, query]);
  return { query, setQuery, filtered };
}
