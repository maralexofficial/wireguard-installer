// src/components/SessionList.tsx - one user's GUI sessions
// (0.2.10): which browsers are logged in as this user, from
// where, since when, last active — with a per-session logout.
// Shared by /users (expandable row, manager/superadmin) and
// /account (own sessions). A table, like every table in this
// GUI — it stays a table on mobile inside DataTable's
// horizontal scroll container.
//
// Filter + pagination (0.2.17) are the generic FilterBar /
// PaginationControls, same as Clients and Audit — search by
// device/browser/OS/IP, per-page 25/50/100. `idPrefix` keeps
// the search input + per-page select ids unique when several
// SessionLists share one page (every /users row has one).
//
// The backend sends device/browser/os as display strings. Brand
// and OS names (Windows, Chrome, macOS) are language-neutral;
// only the three "Unknown …" fallbacks are English, so they are
// mapped to the translated strings here — the backend stays
// free of i18n.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime, type GuiSession } from "../lib/api";
import { matchSession } from "../lib/tableFilters";
import { paginateItems } from "../lib/pagination";
import { useFilter } from "../lib/useFilter";
import { usePagination } from "../lib/usePagination";
import { DataTable, EmptyRow } from "./DataTable";
import { FilterBar, FilterSearch } from "./FilterBar";
import { PaginationControls } from "./Pagination";
import { ActionButton } from "./ActionButton";
import { Badge } from "./ui/badge";
import { Spinner } from "./ui/spinner";
import { TableBody, TableCell, TableHeader, TableRow } from "./ui/table";
import { LogOutIcon } from "../icons";

const headerCell = "min-w-28 px-4 py-3 text-left font-medium text-gray-500";
const bodyCell = "px-4 py-3 whitespace-nowrap";

export function SessionList({
  sessions,
  revokingId,
  onRevoke,
  idPrefix = "sessions",
}: {
  sessions: GuiSession[] | null;
  revokingId?: string | null;
  onRevoke: (session: GuiSession) => void;
  idPrefix?: string;
}) {
  const { t } = useTranslation("common");
  const { i18n } = useTranslation();
  const [filtersOpen, setFiltersOpen] = useState(false);

  const { query: search, setQuery: setSearch, filtered } = useFilter(sessions ?? [], matchSession);
  const pagination = usePagination(filtered.length);
  const pageSessions = paginateItems(filtered, pagination.page, pagination.perPage);

  // A new search starts on page 0 — the old page may not
  // exist in the narrowed list at all.
  function onSearchChange(value: string) {
    setSearch(value);
    pagination.resetPage();
  }

  function display(value: string, unknownKey: string): string {
    if (value === "Unknown device" || value === "Unknown browser" || value === "Unknown OS") {
      return t(`sessions.${unknownKey}`);
    }
    return value;
  }

  return (
    <DataTable
      labelledBy={t("sessions.title")}
      filters={
        <FilterBar
          toggleLabel={t("sessions.filterToggle")}
          activeCount={search.trim() ? 1 : 0}
          open={filtersOpen}
          onToggle={() => setFiltersOpen(!filtersOpen)}
        >
          <FilterSearch
            id={`${idPrefix}-search`}
            label={t("sessions.searchLabel")}
            placeholder={t("sessions.searchPlaceholder")}
            value={search}
            onChange={onSearchChange}
          />
        </FilterBar>
      }
      pagination={
        <PaginationControls
          page={pagination.page}
          pageCount={pagination.pageCount}
          total={filtered.length}
          perPage={pagination.perPage}
          onPageChange={pagination.setPage}
          onPerPageChange={pagination.setPerPage}
          idPrefix={idPrefix}
        />
      }
    >
      <TableHeader>
        <TableRow className="border-b border-gray-200 dark:border-gray-800">
          <TableCell isHeader className={headerCell}>{t("sessions.device")}</TableCell>
          <TableCell isHeader className={headerCell}>{t("sessions.ip")}</TableCell>
          <TableCell isHeader className={headerCell}>{t("sessions.since")}</TableCell>
          <TableCell isHeader className={headerCell}>{t("sessions.lastActive")}</TableCell>
          <TableCell isHeader className={headerCell}>{t("sessions.actions")}</TableCell>
        </TableRow>
      </TableHeader>
      <TableBody>
        {sessions === null && (
          <TableRow>
            <TableCell colSpan={5} className="px-4 py-8 text-center text-sm text-gray-500">
              <Spinner size="md" label={t("loadingSessions")} />
            </TableCell>
          </TableRow>
        )}
        {sessions !== null && sessions.length === 0 && <EmptyRow colSpan={5}>{t("sessions.none")}</EmptyRow>}
        {sessions !== null && sessions.length > 0 && pageSessions.length === 0 && (
          <EmptyRow colSpan={5}>{t("sessions.noMatch")}</EmptyRow>
        )}
        {pageSessions.map((s) => (
          <TableRow key={s.id} className="border-b border-gray-100 last:border-0 dark:border-gray-800">
            <TableCell className="min-w-40 px-4 py-3">
              <span className="font-medium">{display(s.device, "unknownDevice")}</span>
              {s.current && (
                <Badge variant="light" color="info" className="ml-2">
                  {t("sessions.current")}
                </Badge>
              )}
              <span className="block text-xs text-gray-500 dark:text-gray-400">
                {display(s.browser, "unknownBrowser")} · {display(s.os, "unknownOs")}
              </span>
            </TableCell>
            <TableCell className={bodyCell}>{s.ip ?? "—"}</TableCell>
            <TableCell className={bodyCell}>{formatDateTime(s.created_at, i18n.language)}</TableCell>
            <TableCell className={bodyCell}>{formatDateTime(s.last_seen_at, i18n.language)}</TableCell>
            <TableCell className="px-4 py-3">
              <ActionButton
                icon={LogOutIcon}
                label={t("sessions.revoke")}
                variant="outline"
                disabled={revokingId === s.id}
                onClick={() => onRevoke(s)}
              />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </DataTable>
  );
}
