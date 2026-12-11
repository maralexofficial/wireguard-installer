import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { api, formatDateTime, ApiError, type AuditEntry } from "../lib/api";
import {
  combineDateTime,
  countActiveAuditFilters,
  defaultAuditWindow,
  resolveDateForTime,
  resolveTimeForDate,
} from "../lib/auditFilters";
import { displayAuditActor, parseAuditDetail } from "../lib/auditDetails";
import { usePagination } from "../lib/usePagination";
import { PageHeader } from "../components/Layout";
import { DataTable, EmptyRow } from "../components/DataTable";
import { FilterBar, FilterSelect } from "../components/FilterBar";
import { PaginationControls } from "../components/Pagination";
import { ActionButton } from "../components/ActionButton";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Field, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Spinner } from "../components/ui/spinner";
import { TableBody, TableCell, TableHeader, TableRow } from "../components/ui/table";
import { EyeIcon } from "../icons";
import { useToast } from "../components/Toast";

// AuditPage (0.2.16, reworked 0.2.17): the GUI viewer for the
// audit log. The data has existed since the beginning
// (agent/lib/audit.js writes every mutating action to
// audit.db), only the reader was missing. Superadmin only
// (audit:read) — the sidebar never links here for other roles,
// and Express + the agent enforce the same permission
// server-side.
//
// The table is a real table (mobile-first, horizontally
// scrollable container — never cards). Columns: Zeit | Akteur
// | Aktion | (row action). `client` is shown as "system" when
// empty (0.2.17); it never contains token material — the token
// fingerprint only ever goes to the agent's stderr line, never
// into the database. There is NO Details column anymore: one
// action button per row opens a modal with the details as a
// clean key/value list (parsed JSON for new rows, best-effort
// key=value parsing for legacy string rows, raw fallback).
//
// Filters (0.2.17, Alex 2026-12-11): the generic FilterBar —
// collapsed behind a "Filter" disclosure (with an active-count
// badge) on small screens, always open side-by-side on desktop.
// From/To are FOUR native inputs (date + time per side), not
// one combined date+time input: on Android the combined wheel
// ("Datum und Uhrzeit festlegen") is one control, while separate inputs
// open the native calendar / clock pickers. Default window is
// the last 12 hours (From = now-12h, To = now, pre-filled):
// editing only a time keeps today's date, editing only a date
// keeps the 12-hour span (see lib/auditFilters.ts).
// Pagination is the generic PaginationControls (server-side,
// per-page 25/50/100, default 50 — Audit keeps its own
// default, the client-side tables use 25).
export function AuditPage() {
  const { t, i18n } = useTranslation("audit");
  const { t: tc } = useTranslation("common");
  const toast = useToast();
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [actions, setActions] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // The window the page loaded with, captured once: the
  // active-filter badge compares against THESE values, so a
  // window the user never touched counts as inactive even as
  // time passes. The drafts start from the same window.
  const [initialWindow] = useState(() => defaultAuditWindow(new Date()));
  const capturedDefaults = useMemo(
    () => ({
      from: combineDateTime(initialWindow.fromDate, initialWindow.fromTime, "from"),
      to: combineDateTime(initialWindow.toDate, initialWindow.toTime, "to"),
    }),
    [initialWindow],
  );

  // Applied filters (what the API request uses).
  const [action, setAction] = useState("");
  const [search, setSearch] = useState("");
  const [from, setFrom] = useState(capturedDefaults.from ?? "");
  const [to, setTo] = useState(capturedDefaults.to ?? "");
  const pagination = usePagination(total, 50);
  const { page, perPage } = pagination;

  // Draft filters (what the four inputs + selects show). They
  // only become applied on Apply — typing never fires a
  // request per keystroke.
  const [draftAction, setDraftAction] = useState("");
  const [draftSearch, setDraftSearch] = useState("");
  const [fromDate, setFromDate] = useState(initialWindow.fromDate);
  const [fromTime, setFromTime] = useState(initialWindow.fromTime);
  const [toDate, setToDate] = useState(initialWindow.toDate);
  const [toTime, setToTime] = useState(initialWindow.toTime);

  const [filtersOpen, setFiltersOpen] = useState(false);
  const [detailsEntry, setDetailsEntry] = useState<AuditEntry | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.auditList({
        limit: perPage,
        offset: page * perPage,
        action: action || undefined,
        search: search.trim() || undefined,
        from: from || undefined,
        to: to || undefined,
      });
      setEntries(data.entries);
      setTotal(data.total);
      setActions(data.actions);
    } catch (e) {
      const message = e instanceof ApiError ? e.message : t("loadingFailed");
      setError(message);
      toast.error(message);
    } finally {
      setLoading(false);
    }
  }, [action, search, from, to, page, perPage, t, toast]);

  useEffect(() => {
    load();
  }, [load]);

  // Time-only edit keeps today's date; date-only edit keeps
  // the 12-hour span (see lib/auditFilters.ts).
  function onFromDateChange(value: string) {
    setFromDate(value);
    if (!fromTime) setFromTime(resolveTimeForDate("from", toDate, toTime));
  }
  function onFromTimeChange(value: string) {
    setFromTime(value);
    if (!fromDate) setFromDate(resolveDateForTime(""));
  }
  function onToDateChange(value: string) {
    setToDate(value);
    if (!toTime) setToTime(resolveTimeForDate("to", fromDate, fromTime));
  }
  function onToTimeChange(value: string) {
    setToTime(value);
    if (!toDate) setToDate(resolveDateForTime(""));
  }

  function onFilterSubmit(e: FormEvent) {
    e.preventDefault();
    setAction(draftAction);
    setSearch(draftSearch);
    setFrom(combineDateTime(fromDate, fromTime, "from") ?? "");
    setTo(combineDateTime(toDate, toTime, "to") ?? "");
    pagination.resetPage();
    setFiltersOpen(false);
  }

  function onReset() {
    const fresh = defaultAuditWindow(new Date());
    setDraftAction("");
    setDraftSearch("");
    setFromDate(fresh.fromDate);
    setFromTime(fresh.fromTime);
    setToDate(fresh.toDate);
    setToTime(fresh.toTime);
    setAction("");
    setSearch("");
    setFrom(combineDateTime(fresh.fromDate, fresh.fromTime, "from") ?? "");
    setTo(combineDateTime(fresh.toDate, fresh.toTime, "to") ?? "");
    pagination.resetPage();
  }

  const activeCount = countActiveAuditFilters(
    draftAction,
    draftSearch,
    combineDateTime(fromDate, fromTime, "from"),
    combineDateTime(toDate, toTime, "to"),
    capturedDefaults.from,
    capturedDefaults.to,
  );

  const parsedDetails = useMemo(
    () => (detailsEntry ? parseAuditDetail(detailsEntry.detail) : null),
    [detailsEntry],
  );

  return (
    <div>
      <PageHeader title={t("title")} description={t("description")} />
      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <DataTable
        labelledBy={t("title")}
        filters={
          <FilterBar
            toggleLabel={t("filtersToggle")}
            activeCount={activeCount}
            open={filtersOpen}
            onToggle={() => setFiltersOpen(!filtersOpen)}
            onSubmit={onFilterSubmit}
          >
            <FilterSelect
              id="audit-action"
              label={t("filterAction")}
              value={draftAction}
              onValueChange={setDraftAction}
              options={[{ value: "", label: t("filterActionAll") }, ...actions.map((a) => ({ value: a, label: a }))]}
            />
            <Field className="sm:w-64">
              <FieldLabel htmlFor="audit-search">{t("filterSearch")}</FieldLabel>
              <Input
                id="audit-search"
                value={draftSearch}
                onChange={(e) => setDraftSearch(e.target.value)}
                placeholder={t("filterSearchPlaceholder")}
                autoComplete="off"
              />
            </Field>
            <Field className="sm:w-56">
              <FieldLabel htmlFor="audit-from-date">{t("filterFromDate")}</FieldLabel>
              <div className="flex gap-2">
                <Input
                  id="audit-from-date"
                  type="date"
                  value={fromDate}
                  onChange={(e) => onFromDateChange(e.target.value)}
                  className="min-w-0 flex-1"
                />
                <Input
                  id="audit-from-time"
                  type="time"
                  value={fromTime}
                  onChange={(e) => onFromTimeChange(e.target.value)}
                  className="w-28 shrink-0"
                  aria-label={t("filterFromTime")}
                />
              </div>
            </Field>
            <Field className="sm:w-56">
              <FieldLabel htmlFor="audit-to-date">{t("filterToDate")}</FieldLabel>
              <div className="flex gap-2">
                <Input
                  id="audit-to-date"
                  type="date"
                  value={toDate}
                  onChange={(e) => onToDateChange(e.target.value)}
                  className="min-w-0 flex-1"
                />
                <Input
                  id="audit-to-time"
                  type="time"
                  value={toTime}
                  onChange={(e) => onToTimeChange(e.target.value)}
                  className="w-28 shrink-0"
                  aria-label={t("filterToTime")}
                />
              </div>
            </Field>
            <div className="flex gap-2">
              <Button type="submit" disabled={loading}>
                {t("applyFilters")}
              </Button>
              <Button type="button" variant="outline" disabled={loading} onClick={onReset}>
                {t("resetFilters")}
              </Button>
            </div>
          </FilterBar>
        }
        pagination={
          <PaginationControls
            page={page}
            pageCount={pagination.pageCount}
            total={total}
            perPage={perPage}
            onPageChange={pagination.setPage}
            onPerPageChange={pagination.setPerPage}
            idPrefix="audit"
            disabled={loading}
          />
        }
      >
        <TableHeader>
          <TableRow className="border-b border-gray-200 dark:border-gray-800">
            <TableCell isHeader className="min-w-36 px-4 py-3 text-left font-medium text-gray-500">
              {t("time")}
            </TableCell>
            <TableCell isHeader className="min-w-32 px-4 py-3 text-left font-medium text-gray-500">
              {t("actor")}
            </TableCell>
            <TableCell isHeader className="min-w-44 px-4 py-3 text-left font-medium text-gray-500">
              {t("action")}
            </TableCell>
            <TableCell isHeader className="min-w-28 px-4 py-3 text-left font-medium text-gray-500">
              {tc("actions")}
            </TableCell>
          </TableRow>
        </TableHeader>
        <TableBody>
          {loading ? (
            <TableRow>
              <TableCell colSpan={4} className="px-4 py-8 text-center text-sm text-gray-500">
                <Spinner size="md" label={tc("loadingAudit")} />
              </TableCell>
            </TableRow>
          ) : entries.length === 0 ? (
            <EmptyRow colSpan={4}>{t("noEntries")}</EmptyRow>
          ) : (
            entries.map((entry) => (
              <TableRow key={entry.id} className="border-b border-gray-100 dark:border-gray-800">
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {entry.created_at ? formatDateTime(entry.created_at, i18n.language) : "—"}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                  {displayAuditActor(entry.client)}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                  {entry.action}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top">
                  <ActionButton icon={EyeIcon} label={t("details")} onClick={() => setDetailsEntry(entry)} />
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </DataTable>

      <Dialog
        open={detailsEntry !== null}
        onOpenChange={(open) => {
          if (!open) setDetailsEntry(null);
        }}
      >
        <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("detailsTitle")}</DialogTitle>
            <DialogDescription>
              {detailsEntry?.created_at ? formatDateTime(detailsEntry.created_at, i18n.language) : "—"}
            </DialogDescription>
          </DialogHeader>
          {detailsEntry && (
            <dl className="flex flex-col gap-3">
              <div className="flex flex-col gap-1 border-b border-gray-100 pb-3 dark:border-gray-800 sm:flex-row sm:gap-4">
                <dt className="w-24 shrink-0 text-sm text-gray-500 dark:text-gray-400">{t("actor")}</dt>
                <dd className="min-w-0 flex-1 text-sm break-words text-gray-900 dark:text-white">
                  {displayAuditActor(detailsEntry.client)}
                </dd>
              </div>
              <div className="flex flex-col gap-1 border-b border-gray-100 pb-3 dark:border-gray-800 sm:flex-row sm:gap-4">
                <dt className="w-24 shrink-0 text-sm text-gray-500 dark:text-gray-400">{t("action")}</dt>
                <dd className="min-w-0 flex-1 text-sm break-words text-gray-900 dark:text-white">
                  {detailsEntry.action}
                </dd>
              </div>
              {parsedDetails && parsedDetails.pairs.length > 0 && (
                <div className="flex flex-col gap-2">
                  {parsedDetails.pairs.map((pair) => (
                    <div key={pair.key} className="flex flex-col gap-1 sm:flex-row sm:gap-4">
                      <dt className="w-24 shrink-0 font-mono text-sm break-words text-gray-500 dark:text-gray-400">
                        {pair.key}
                      </dt>
                      <dd className="min-w-0 flex-1 text-sm break-words text-gray-900 dark:text-white">
                        {pair.value}
                      </dd>
                    </div>
                  ))}
                </div>
              )}
              {parsedDetails && parsedDetails.raw !== null && (
                <div className="flex flex-col gap-1">
                  <dt className="text-sm text-gray-500 dark:text-gray-400">{t("detailsRaw")}</dt>
                  <dd className="text-sm break-words text-gray-900 dark:text-white">{parsedDetails.raw}</dd>
                </div>
              )}
              {parsedDetails && parsedDetails.pairs.length === 0 && parsedDetails.raw === null && (
                <p className="text-sm text-gray-500 dark:text-gray-400">{t("detailsEmpty")}</p>
              )}
            </dl>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
