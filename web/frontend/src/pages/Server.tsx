import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { api, ApiError, type ServerShow } from "../lib/api";
import { matchLogLine } from "../lib/tableFilters";
import { paginateItems } from "../lib/pagination";
import { useFilter } from "../lib/useFilter";
import { usePagination } from "../lib/usePagination";
import { useAuth } from "../lib/auth";
import { can } from "../lib/permissions";
import { PageHeader } from "../components/Layout";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { LiveConsole } from "../components/LiveConsole";
import { Tabs } from "../components/Tabs";
import { usePersistentTab } from "../lib/usePersistentTab";
import { DataTable, EmptyRow } from "../components/DataTable";
import { FilterBar, FilterSearch, FilterSelect } from "../components/FilterBar";
import { PaginationControls } from "../components/Pagination";
import { parseLogLine } from "../lib/logparse";
import { TableBody, TableCell, TableHeader, TableRow } from "../components/ui/table";
import { useToast } from "../components/Toast";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";

export function ServerPage() {
  const { t } = useTranslation("server");
  const { t: tc } = useTranslation("common");
  const { user } = useAuth();
  const toast = useToast();
  const [show, setShow] = useState<ServerShow | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [doctor, setDoctor] = useState<{ ok: boolean; issues: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [restartOpen, setRestartOpen] = useState(false);
  const [logsFiltersOpen, setLogsFiltersOpen] = useState(false);
  const [logsSource, setLogsSource] = useState("");

  // Logs filter + pagination (0.2.17): the Logs tab opts in
  // to the generic FilterBar / PaginationControls — search over
  // the raw journal line (time, source, message) plus a source
  // SELECT over the distinct parsed sources, per-page
  // 25/50/100. Parsed log lines carry no level field, so a
  // level filter would filter nothing; the source SELECT is
  // the second filter instead. The Details tab stays plain
  // (fixed property list, no filter, no pagination).
  const logSources = useMemo(() => {
    const seen = new Set<string>();
    for (const line of logs) {
      const source = parseLogLine(line).source;
      if (source) seen.add(source);
    }
    return [...seen].sort();
  }, [logs]);
  const sourceFilteredLogs = useMemo(
    () => (logsSource ? logs.filter((line) => parseLogLine(line).source === logsSource) : logs),
    [logs, logsSource],
  );
  const {
    query: logsSearch,
    setQuery: setLogsSearch,
    filtered: filteredLogs,
  } = useFilter(sourceFilteredLogs, matchLogLine);
  const logsPagination = usePagination(filteredLogs.length);
  const pageLogs = paginateItems(filteredLogs, logsPagination.page, logsPagination.perPage);

  // A new search or source starts on page 0 — the old page
  // may not exist in the narrowed list at all.
  function onLogsSearchChange(value: string) {
    setLogsSearch(value);
    logsPagination.resetPage();
  }
  function onLogsSourceChange(value: string) {
    setLogsSource(value);
    logsPagination.resetPage();
  }

  const load = useCallback(async () => {
    try {
      const [s, l, d] = await Promise.all([api.serverShow(), api.serverLogs(100), api.serverDoctor()]);
      setShow(s);
      setLogs(l.lines);
      setDoctor(d);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("loadingFailed"));
    }
  }, [t]);

  useEffect(() => {
    load();
  }, [load]);

  async function action(kind: "start" | "stop" | "restart") {
    setBusy(kind);
    try {
      await api.serverAction(kind);
      toast.success(t(`actionDone.${kind}`));
      await load();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : t(`actionFailed.${kind}`));
    } finally {
      setBusy(null);
    }
  }

  async function sync() {
    setBusy("sync");
    try {
      await api.serverSync();
      toast.success(t("synced"));
      await load();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : t("syncFailed"));
    } finally {
      setBusy(null);
    }
  }

  const canRestart = can(user?.role, "server:restart");
  const canSync = can(user?.role, "server:sync");

  // Tabs: Details | Logs | Live-Konsole (0.2.6 / 0.2.16). The raw
  // `wg show` Status card is gone — it duplicated the Details
  // card and the per-peer handshake/transfer on the Clients
  // page. The server-show API endpoint still returns the data
  // (the CLI uses it); only the frontend stopped rendering the
  // card. The active tab lives in the URL (?tab=,
  // usePersistentTab), so a reload keeps it.
  const [tab, setTab] = usePersistentTab(
    ["details", "logs", "console"] as const,
    "details",
  );

  return (
    <div>
      <PageHeader
        title={t("title")}
        description={t("description")}
        actions={
          <>
            {canSync && (
              <Button variant="outline" disabled={busy !== null} onClick={sync}>
                {busy === "sync" ? t("syncing") : t("sync")}
              </Button>
            )}
            {canRestart && (
              <>
                <Button variant="outline" disabled={busy !== null} onClick={() => action("start")}>
                  {t("start")}
                </Button>
                <Button variant="outline" disabled={busy !== null} onClick={() => action("stop")}>
                  {t("stop")}
                </Button>
                <Button variant="destructive" disabled={busy !== null} onClick={() => setRestartOpen(true)}>
                  {t("restart")}
                </Button>
              </>
            )}
          </>
        }
      />
      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {doctor && !doctor.ok && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{doctor.issues.join(" ") || t("doctorIssues")}</AlertDescription>
        </Alert>
      )}
      <Tabs
        tabs={[
          { id: "details", label: t("details") },
          { id: "logs", label: t("logs") },
          { id: "console", label: t("consoleTab") },
        ]}
        active={tab}
        onChange={(id) => setTab(id as "details" | "logs" | "console")}
        label={t("title")}
      />
      {tab === "details" &&
        (!show ? (
          <div className="flex items-center gap-2 py-12 text-sm text-gray-500">
            <Spinner /> {tc("loading")}
          </div>
        ) : (
          // Details as a real table (0.2.9, Alex: "Muss eine echte
          // Tabelle sein!"): the definition-list card rendered the
          // Agent bind address row awkwardly on a phone (label,
          // value on its own line, then the long note below).
          // Same DataTable as the Logs tab — the table stays a
          // table on mobile inside a horizontally scrollable
          // container, values are whitespace-nowrap so the
          // endpoint never wraps letter by letter; only the
          // agent-bind note wraps normally as a second line in
          // the value cell (max-w-72 keeps the table from
          // growing wider than it has to).
          <DataTable labelledBy={t("details")}>
            <TableHeader>
              <TableRow className="border-b border-gray-200 dark:border-gray-800">
                <TableCell isHeader className="min-w-36 px-4 py-3 text-left font-medium text-gray-500">
                  {t("detailProperty")}
                </TableCell>
                <TableCell isHeader className="px-4 py-3 text-left font-medium text-gray-500">
                  {t("detailValue")}
                </TableCell>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow className="border-b border-gray-100 dark:border-gray-800">
                <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {t("interface")}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                  {show.interface}
                </TableCell>
              </TableRow>
              <TableRow className="border-b border-gray-100 dark:border-gray-800">
                <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {t("state")}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                  {show.state}
                </TableCell>
              </TableRow>
              <TableRow className="border-b border-gray-100 dark:border-gray-800">
                <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {t("serverIp")}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                  {show.server_ip}
                </TableCell>
              </TableRow>
              <TableRow className="border-b border-gray-100 dark:border-gray-800">
                <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {t("network")}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                  {show.network}
                </TableCell>
              </TableRow>
              <TableRow className="border-b border-gray-100 dark:border-gray-800">
                <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {t("listenPort")}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                  {show.listen_port}
                </TableCell>
              </TableRow>
              <TableRow className="border-b border-gray-100 dark:border-gray-800">
                <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {t("endpoint")}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                  {show.endpoint || "—"}
                </TableCell>
              </TableRow>
              <TableRow className="border-b border-gray-100 dark:border-gray-800">
                <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {t("clientDns")}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                  {show.client_dns}
                </TableCell>
              </TableRow>
              <TableRow className="border-b border-gray-100 dark:border-gray-800">
                <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {t("ipForwarding")}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                  {show.ip_forwarding}
                </TableCell>
              </TableRow>
              <TableRow className="border-b border-gray-100 dark:border-gray-800">
                <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {t("managedClients")}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                  {show.managed_clients}
                </TableCell>
              </TableRow>
              <TableRow className="border-b border-gray-100 dark:border-gray-800">
                <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {t("basePath")}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                  {show.base_path}
                </TableCell>
              </TableRow>
              {/* Agent rows (0.2.8, moved from the Settings
                  Overview tab): only the rows the Details card
                  did NOT already have. Interface, server IP,
                  network, listen port, endpoint and base path
                  already live here — they are NOT repeated.
                  The agent is reachable by definition when
                  this card rendered (server-show answered), so
                  the badge never needs an unreachable state. */}
              <TableRow className="border-b border-gray-100 dark:border-gray-800">
                <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {t("agentBind")}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top text-gray-900 dark:text-white">
                  <span className="whitespace-nowrap">{show.agent_bind}</span>
                  <p className="mt-1 max-w-72 text-xs whitespace-normal break-words text-gray-500 dark:text-gray-400">
                    {t("agentBindLocked")}
                  </p>
                </TableCell>
              </TableRow>
              <TableRow className="border-b border-gray-100 dark:border-gray-800">
                <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {t("guiEnabled")}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                  {show.gui_enabled}
                </TableCell>
              </TableRow>
              <TableRow className="border-b-0 dark:border-gray-800">
                <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {t("agentTitle")}
                </TableCell>
                <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                  <Badge variant="light" color="success">
                    {t("agentReachable")}
                    {show.agent_version ? ` (${show.agent_version})` : ""}
                  </Badge>
                </TableCell>
              </TableRow>
            </TableBody>
          </DataTable>
        ))}
      {tab === "logs" && (
        <>
          <div className="mb-4 flex justify-end">
            <Button variant="outline" size="sm" onClick={load}>
              {tc("refresh")}
            </Button>
          </div>
          <DataTable labelledBy={t("logs")}
            filters={
              <FilterBar
                toggleLabel={t("logsFilterToggle")}
                activeCount={(logsSearch.trim() ? 1 : 0) + (logsSource ? 1 : 0)}
                open={logsFiltersOpen}
                onToggle={() => setLogsFiltersOpen(!logsFiltersOpen)}
              >
                <FilterSearch
                  id="logs-search"
                  label={t("logsSearchLabel")}
                  placeholder={t("logsSearchPlaceholder")}
                  value={logsSearch}
                  onChange={onLogsSearchChange}
                />
                <FilterSelect
                  id="logs-source"
                  label={t("logsSourceLabel")}
                  value={logsSource}
                  onValueChange={onLogsSourceChange}
                  options={[
                    { value: "", label: t("logsSourceAll") },
                    ...logSources.map((s) => ({ value: s, label: s })),
                  ]}
                />
              </FilterBar>
            }
            pagination={
              <PaginationControls
                page={logsPagination.page}
                pageCount={logsPagination.pageCount}
                total={filteredLogs.length}
                perPage={logsPagination.perPage}
                onPageChange={logsPagination.setPage}
                onPerPageChange={logsPagination.setPerPage}
                idPrefix="logs"
              />
            }
          >
            <TableHeader>
              <TableRow className="border-b border-gray-200 dark:border-gray-800">
                <TableCell isHeader className="min-w-32 px-4 py-3 text-left font-medium text-gray-500">
                  {t("logTime")}
                </TableCell>
                <TableCell isHeader className="min-w-40 px-4 py-3 text-left font-medium text-gray-500">
                  {t("logSource")}
                </TableCell>
                <TableCell isHeader className="min-w-96 px-4 py-3 text-left font-medium text-gray-500">
                  {t("logMessage")}
                </TableCell>
              </TableRow>
            </TableHeader>
            <TableBody>
              {pageLogs.length === 0 ? (
                <EmptyRow colSpan={3}>{logs.length === 0 ? t("noLogs") : t("logsNoMatch")}</EmptyRow>
              ) : (
                pageLogs.map((line, i) => {
                  const parsed = parseLogLine(line);
                  return (
                    <TableRow key={i} className="border-b border-gray-100 dark:border-gray-800">
                      <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                        {parsed.time || "—"}
                      </TableCell>
                      <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                        {parsed.source || "—"}
                      </TableCell>
                      <TableCell className="min-w-96 px-4 py-2.5 align-top break-words text-gray-900 dark:text-white">
                        {parsed.message}
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </DataTable>
        </>
      )}
      {tab === "console" && <LiveConsole />}
      <ConfirmDialog
        open={restartOpen}
        onOpenChange={setRestartOpen}
        title={t("restartDialog.title")}
        description={t("restartDialog.description")}
        confirmLabel={t("restartDialog.confirm")}
        busy={busy === "restart"}
        onConfirm={async () => {
          setRestartOpen(false);
          await action("restart");
        }}
      />
    </div>
  );
}
