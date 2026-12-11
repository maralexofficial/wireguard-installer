// src/lib/usePagination.ts - the shared pagination state hook
// (0.2.17). The Pagination component and every paginated page
// build on it, so page/perPage handling is identical
// everywhere: changing the per-page count resets to page 0,
// a page outside the range (after filtering) clamps into it.
import { useState } from "react";
import { DEFAULT_PER_PAGE, clampPage, pageCountFor } from "./pagination";

export interface PaginationState {
  page: number;
  pageCount: number;
  perPage: number;
  setPage: (page: number) => void;
  setPerPage: (perPage: number) => void;
  resetPage: () => void;
}

export function usePagination(totalItems: number, initialPerPage: number = DEFAULT_PER_PAGE): PaginationState {
  const [page, setPageState] = useState(0);
  const [perPage, setPerPageState] = useState(initialPerPage);
  const pageCount = pageCountFor(totalItems, perPage);
  const clampedPage = clampPage(page, pageCount);

  function setPage(next: number) {
    setPageState(clampPage(next, pageCount));
  }

  function setPerPage(next: number) {
    setPerPageState(next);
    setPageState(0);
  }

  function resetPage() {
    setPageState(0);
  }

  return { page: clampedPage, pageCount, perPage, setPage, setPerPage, resetPage };
}
