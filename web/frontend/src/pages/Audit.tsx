import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { api, formatDateTime, ApiError, type AuditEntry } from "../lib/api";
import { PageHeader } from "../components/Layout";
import { DataTable, EmptyRow } from "../components/DataTable";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Field, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select";
import { Spinner } from "../components/ui/spinner";
import { TableBody, TableCell, TableHeader, TableRow } from "../components/ui/table";
import { useToast } from "../components/Toast";

// AuditPage (0.2.16): the GUI viewer for the audit log. The
// data has existed since the beginning (agent/lib/audit.js
// writes every mutating action to audit.db), only the reader
// was missing. Superadmin only (audit:read) — the sidebar never
// links here for other roles, and Express + the agent enforce
// the same permission server-side.
//
// The table is a real table (mobile-first, horizontally
// scrollable container — never cards). Columns: Zeit | Akteur
// | Aktion | Details. `client` is shown as-is; it never
// contains token material — the token fingerprint only ever
// goes to the agent's stderr line, never into the database.
// Filters apply on submit (no request per keystroke); the
// action dropdown offers exactly the actions the backend
// reports from the table.
const PER_PAGE_OPTIONS = [25, 50, 100];

export function AuditPage() {
  const { t, i18n } = useTranslation("audit");
  const { t: tc } = useTranslation("common");
  const toast = useToast();
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [actions, setActions] = useState<string[]>([]);
  const [action, setAction] = useState("");
  const [search, setSearch] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(0);
  const [perPage, setPerPage] = useState(50);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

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

  function onFilterSubmit(e: FormEvent) {
    e.preventDefault();
    setPage(0);
    load();
  }

  function onReset() {
    setAction("");
    setSearch("");
    setFrom("");
    setTo("");
    setPage(0);
  }

  const pageCount = Math.max(1, Math.ceil(total / perPage));

  return (
    <div>
      <PageHeader title={t("title")} description={t("description")} />
      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <form onSubmit={onFilterSubmit} className="mb-4 flex flex-col gap-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
          <Field className="sm:w-56">
            <FieldLabel htmlFor="audit-action">{t("filterAction")}</FieldLabel>
            <Select value={action || "all"} onValueChange={(v) => setAction(v === "all" || v === null ? "" : v)}>
              <SelectTrigger id="audit-action">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t("filterActionAll")}</SelectItem>
                {actions.map((a) => (
                  <SelectItem key={a} value={a}>
                    {a}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field className="sm:w-64">
            <FieldLabel htmlFor="audit-search">{t("filterSearch")}</FieldLabel>
            <Input
              id="audit-search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("filterSearchPlaceholder")}
              autoComplete="off"
            />
          </Field>
          <Field className="sm:w-52">
            <FieldLabel htmlFor="audit-from">{t("filterFrom")}</FieldLabel>
            <Input id="audit-from" type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field className="sm:w-52">
            <FieldLabel htmlFor="audit-to">{t("filterTo")}</FieldLabel>
            <Input id="audit-to" type="datetime-local" value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
          <Field className="sm:w-28">
            <FieldLabel htmlFor="audit-per-page">{t("perPage")}</FieldLabel>
            <Select
              value={String(perPage)}
              onValueChange={(v) => {
                setPerPage(Number(v));
                setPage(0);
              }}
            >
              <SelectTrigger id="audit-per-page">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PER_PAGE_OPTIONS.map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    {n}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <div className="flex gap-2">
            <Button type="submit" disabled={loading}>
              {t("applyFilters")}
            </Button>
            <Button type="button" variant="outline" disabled={loading} onClick={onReset}>
              {t("resetFilters")}
            </Button>
          </div>
        </div>
      </form>
      {loading ? (
        <div className="flex items-center gap-2 py-12 text-sm text-gray-500">
          <Spinner /> {tc("loading")}
        </div>
      ) : (
        <>
          <DataTable labelledBy={t("title")}>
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
                <TableCell isHeader className="min-w-96 px-4 py-3 text-left font-medium text-gray-500">
                  {t("details")}
                </TableCell>
              </TableRow>
            </TableHeader>
            <TableBody>
              {entries.length === 0 ? (
                <EmptyRow colSpan={4}>{t("noEntries")}</EmptyRow>
              ) : (
                entries.map((entry) => (
                  <TableRow key={entry.id} className="border-b border-gray-100 dark:border-gray-800">
                    <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                      {entry.created_at ? formatDateTime(entry.created_at, i18n.language) : "—"}
                    </TableCell>
                    <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                      {entry.client || "—"}
                    </TableCell>
                    <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                      {entry.action}
                    </TableCell>
                    <TableCell className="min-w-96 px-4 py-2.5 align-top break-words text-gray-900 dark:text-white">
                      {entry.detail || "—"}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </DataTable>
          <div className="mt-4 flex flex-col items-start justify-between gap-2 sm:flex-row sm:items-center">
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {t("pageOf", { page: page + 1, pages: pageCount })} · {t("totalEntries", { count: total })}
            </p>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" disabled={page === 0 || loading} onClick={() => setPage(page - 1)}>
                {tc("back")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={page + 1 >= pageCount || loading}
                onClick={() => setPage(page + 1)}
              >
                {t("next")}
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
