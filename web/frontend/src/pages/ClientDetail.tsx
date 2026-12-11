import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { api, formatBytes, formatDateTime, formatHandshake, ApiError, type Client, type ClientHistory } from "../lib/api";
import { matchConnection } from "../lib/tableFilters";
import { useFilter } from "../lib/useFilter";
import { useAuth } from "../lib/auth";
import { can } from "../lib/permissions";
import { PageHeader } from "../components/Layout";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { DataTable } from "../components/DataTable";
import { FilterBar, FilterSearch } from "../components/FilterBar";
import { QrCode } from "../components/QrCode";
import { Tabs } from "../components/Tabs";
import { usePersistentTab } from "../lib/usePersistentTab";
import { StatCard } from "../components/StatCard";
import { TrafficChart } from "../components/TrafficChart";
import { useToast } from "../components/Toast";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { TableBody, TableCell, TableHeader, TableRow } from "../components/ui/table";
import { Spinner } from "../components/ui/spinner";

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 border-b border-gray-100 py-2.5 last:border-0 sm:flex-nowrap dark:border-gray-800">
      <dt className="w-36 shrink-0 text-sm font-medium text-gray-500 dark:text-gray-400">{label}</dt>
      <dd className="min-w-0 text-sm text-gray-900 dark:text-white">{children}</dd>
    </div>
  );
}

export function ClientDetailPage() {
  const { t } = useTranslation("clients");
  const { t: tc } = useTranslation("common");
  const { i18n } = useTranslation();
  const { name } = useParams<{ name: string }>();
  const { user } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [client, setClient] = useState<Client | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [profile, setProfile] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [revokeBusy, setRevokeBusy] = useState(false);
  // Connection history (0.2.7): samples, stats and traffic
  // from the agent's history.db. Recorded every 5 minutes
  // while the agent runs; a fresh install has no data yet.
  const [history, setHistory] = useState<ClientHistory | null>(null);
  const [historyDays, setHistoryDays] = useState(7);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [historyFiltersOpen, setHistoryFiltersOpen] = useState(false);
  // Tabs (0.2.21, Alex 2026-12-11: "Clients brauchen die
  // tabs"): Details (details table + client profile/QR) |
  // History (range selector, stats, traffic, last connections
  // with its filter) — the shared Tabs component with ?tab=
  // persistence, stacked full-width pills on mobile like
  // everywhere. Back/Revoke stay header actions; no content
  // or behaviour changes beyond the tab presentation.
  const [tab, setTab] = usePersistentTab(["details", "history"] as const, "details");

  // Last-connections filter (0.2.17): the standalone
  // FilterBar reused WITHOUT a table — the history list is a
  // definition list, not a table, and stays capped at 5 rows, so there is
  // no pagination here. Search matches start/end date and
  // duration (see lib/tableFilters.ts matchConnection).
  const {
    query: historySearch,
    setQuery: setHistorySearch,
    filtered: filteredConnections,
  } = useFilter(history?.stats.last_connections ?? [], matchConnection);

  const load = useCallback(async () => {
    if (!name) return;
    try {
      const clients = await api.listClients();
      const found = clients.find((c) => c.name === name);
      if (!found) setNotFound(true);
      else setClient(found);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("detail.loadingFailed"));
    }
  }, [name, toast, t]);

  useEffect(() => {
    load();
  }, [load]);

  const loadHistory = useCallback(async () => {
    if (!name) return;
    setHistoryLoading(true);
    setHistoryFailed(false);
    try {
      setHistory(await api.clientHistory(name, historyDays));
    } catch (e) {
      setHistoryFailed(true);
      toast.error(e instanceof Error ? e.message : t("detail.historyFailed"));
    } finally {
      setHistoryLoading(false);
    }
  }, [name, historyDays, toast, t]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  // formatMinutes: "25 Min." / "3 Std. 25 Min." for the total
  // connected time. The strings live in the locale files.
  function formatMinutes(minutes: number): string {
    if (minutes < 60) return t("detail.historyMinutes", { count: minutes });
    const hours = Math.floor(minutes / 60);
    return t("detail.historyHoursMinutes", { hours, minutes: minutes % 60 });
  }

  async function onExport() {
    if (!name) return;
    setExportBusy(true);
    try {
      const data = await api.exportClient(name);
      setProfile(data.profile);
      setExportOpen(false);
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : t("detail.exportFailed"));
    } finally {
      setExportBusy(false);
    }
  }

  async function onRevoke() {
    if (!name) return;
    setRevokeBusy(true);
    try {
      await api.revokeClient(name);
      toast.success(t("detail.revoked", { name }));
      navigate("/clients");
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : t("detail.revokeFailed"));
    } finally {
      setRevokeBusy(false);
    }
  }

  function downloadProfile() {
    if (!profile || !name) return;
    const blob = new Blob([profile], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${name}.conf`;
    a.click();
    URL.revokeObjectURL(url);
  }

  if (notFound) {
    return (
      <div>
        <PageHeader title={t("detail.notFoundTitle")} description={t("detail.notFoundDescription", { name: name ?? "" })} />
        <Link to="/clients">
          <Button variant="outline">{tc("back")}</Button>
        </Link>
      </div>
    );
  }
  if (!client) {
    return (
      <Spinner size="lg" label={tc("loadingClient")} />
    );
  }

  const canDelete = can(user?.role, "clients:delete");
  return (
    <div>
      <PageHeader
        title={client.name}
        description={t("detail.description")}
        actions={
          <>
            <Button variant="outline" onClick={() => navigate("/clients")}>
              {tc("back")}
            </Button>
            {canDelete && (
              <Button variant="destructive" onClick={() => setRevokeOpen(true)}>
                {t("revoke")}
              </Button>
            )}
          </>
        }
      />
      <Tabs
        tabs={[
          { id: "details", label: t("detail.detailsTitle") },
          { id: "history", label: t("detail.historyTitle") },
        ]}
        active={tab}
        onChange={(id) => setTab(id as "details" | "history")}
        label={client.name}
      />
      {tab === "details" && (
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Details as a real table (0.2.9, same change as Server
            Details): the definition-list card rendered long
            values awkwardly on a phone. Same DataTable as the
            Logs table — the table stays a table inside a
            horizontally scrollable container, values are
            whitespace-nowrap so the endpoint never wraps letter
            by letter. Exception: the public key is one long
            token, so its cell keeps break-all wrapping instead
            of nowrap — otherwise the table would be ~600px
            wide on a phone for a single value. The DetailRow
            component below is NOT dead code: the history
            card's last-connections list still uses it. */}
        <DataTable labelledBy={t("detail.detailsTitle")} title={t("detail.detailsTitle")}>
          <TableHeader>
            <TableRow className="border-b border-gray-200 dark:border-gray-800">
              <TableCell isHeader className="min-w-36 px-4 py-3 text-left font-medium text-gray-500">
                {t("detail.tableProperty")}
              </TableCell>
              <TableCell isHeader className="px-4 py-3 text-left font-medium text-gray-500">
                {t("detail.tableValue")}
              </TableCell>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow className="border-b border-gray-100 dark:border-gray-800">
              <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                {t("detail.tunnelIp")}
              </TableCell>
              <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                {client.tunnel_ip}
              </TableCell>
            </TableRow>
            <TableRow className="border-b border-gray-100 dark:border-gray-800">
              <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                {t("detail.status")}
              </TableCell>
              <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                <Badge variant="light" color={client.connected ? "success" : "gray"}>
                  {client.connected ? t("detail.connected") : t("detail.offline")}
                </Badge>
              </TableCell>
            </TableRow>
            <TableRow className="border-b border-gray-100 dark:border-gray-800">
              <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                {t("detail.lastHandshake")}
              </TableCell>
              <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                {formatHandshake(client.latest_handshake, tc)}
              </TableCell>
            </TableRow>
            <TableRow className="border-b border-gray-100 dark:border-gray-800">
              <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                {t("detail.received")}
              </TableCell>
              <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                {formatBytes(client.transfer_rx)}
              </TableCell>
            </TableRow>
            <TableRow className="border-b border-gray-100 dark:border-gray-800">
              <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                {t("detail.sent")}
              </TableCell>
              <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                {formatBytes(client.transfer_tx)}
              </TableCell>
            </TableRow>
            <TableRow className="border-b border-gray-100 dark:border-gray-800">
              <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                {t("detail.endpoint")}
              </TableCell>
              <TableCell className="px-4 py-2.5 align-top whitespace-nowrap text-gray-900 dark:text-white">
                {client.endpoint || "—"}
              </TableCell>
            </TableRow>
            <TableRow className="border-b-0 dark:border-gray-800">
              <TableCell className="min-w-36 px-4 py-2.5 align-top whitespace-nowrap text-gray-500 dark:text-gray-400">
                {t("detail.publicKey")}
              </TableCell>
              <TableCell className="px-4 py-2.5 align-top text-gray-900 dark:text-white">
                <span className="font-mono text-xs break-all">{client.public_key}</span>
              </TableCell>
            </TableRow>
          </TableBody>
        </DataTable>
        <Card>
          <CardHeader>
            <CardTitle>{t("detail.profileTitle")}</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="mb-3 text-sm text-gray-500 dark:text-gray-400">{t("detail.profileDescription")}</p>
            {!profile ? (
              <Button onClick={() => setExportOpen(true)}>{t("detail.showProfile")}</Button>
            ) : (
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={downloadProfile}>
                    {t("detail.download", { name: client.name })}
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => {
                      navigator.clipboard.writeText(profile).catch(() => toast.error(tc("copyFailed")));
                      toast.success(tc("copied"));
                    }}
                  >
                    {t("detail.copyProfile")}
                  </Button>
                </div>
                <pre className="overflow-x-auto rounded-lg bg-gray-100 p-3 text-xs leading-relaxed whitespace-pre dark:bg-gray-900">
                  {profile}
                </pre>
                <div>
                  <p className="mb-2 text-sm font-medium text-gray-700 dark:text-gray-300">{t("detail.scanWith")}</p>
                  <QrCode value={profile} />
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
      )}

      {/* Connection history (0.2.7): sessions, total connected
          time, last connections and a traffic graph — its own
          tab since 0.2.21, same card style. */}
      {tab === "history" && (
      <Card>
        <CardHeader>
          <CardTitle>{t("detail.historyTitle")}</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-3 text-sm text-gray-500 dark:text-gray-400">
            {t("detail.historyDescription", { days: historyDays })}
          </p>
          <div className="mb-4 flex gap-2" role="group" aria-label={t("detail.historyTitle")}>
            {[7, 30, 90].map((days) => (
              <Button
                key={days}
                variant={days === historyDays ? "default" : "outline"}
                size="sm"
                aria-pressed={days === historyDays}
                onClick={() => setHistoryDays(days)}
              >
                {t(`detail.historyDays${days}` as "detail.historyDays7" | "detail.historyDays30" | "detail.historyDays90")}
              </Button>
            ))}
          </div>
          {historyLoading && (
            <Spinner size="md" label={tc("loadingHistory")} />
          )}
          {!historyLoading && historyFailed && (
            <p className="py-2 text-sm text-red-600 dark:text-red-400">{t("detail.historyFailed")}</p>
          )}
          {!historyLoading && !historyFailed && history && history.samples.length === 0 && (
            <p className="py-2 text-sm text-gray-500 dark:text-gray-400">{t("detail.historyNoData")}</p>
          )}
          {!historyLoading && !historyFailed && history && history.samples.length > 0 && (
            <div className="flex flex-col gap-4">
              <div className="grid gap-4 sm:grid-cols-3">
                <StatCard title={t("detail.historySessions")} value={String(history.stats.sessions)} />
                <StatCard
                  title={t("detail.historyConnectedTime")}
                  value={formatMinutes(history.stats.connected_minutes)}
                />
                <StatCard
                  title={t("detail.historyTrafficTotal")}
                  value={formatBytes(
                    history.traffic.reduce((s, p) => s + p.rx_bytes + p.tx_bytes, 0),
                  )}
                />
              </div>
              <div>
                <p className="mb-2 text-sm font-medium text-gray-700 dark:text-gray-300">
                  {t("detail.historyTrafficTitle")}
                </p>
                <TrafficChart
                  points={history.traffic}
                  receivedLabel={t("detail.received")}
                  sentLabel={t("detail.sent")}
                />
              </div>
              {history.stats.last_connections.length > 0 && (
                <div>
                  <p className="mb-2 text-sm font-medium text-gray-700 dark:text-gray-300">
                    {t("detail.historyLastConnections")}
                  </p>
                  <div className="mb-3">
                    <FilterBar
                      toggleLabel={t("detail.historyFilterToggle")}
                      activeCount={historySearch.trim() ? 1 : 0}
                      open={historyFiltersOpen}
                      onToggle={() => setHistoryFiltersOpen(!historyFiltersOpen)}
                    >
                      <FilterSearch
                        id="history-search"
                        label={t("detail.historySearchLabel")}
                        placeholder={t("detail.historySearchPlaceholder")}
                        value={historySearch}
                        onChange={setHistorySearch}
                      />
                    </FilterBar>
                  </div>
                  {filteredConnections.length === 0 ? (
                    <p className="py-2 text-sm text-gray-500 dark:text-gray-400">{t("detail.historyNoMatch")}</p>
                  ) : (
                    <dl>
                      {filteredConnections.slice(0, 5).map((c) => (
                        <DetailRow key={c.started_at} label={formatDateTime(c.started_at, i18n.language)}>
                          {c.ended_at
                            ? `${formatDateTime(c.ended_at, i18n.language)} · ${formatMinutes(c.duration_minutes)}`
                            : `${t("detail.historyOngoing")} · ${formatMinutes(c.duration_minutes)}`}
                        </DetailRow>
                      ))}
                    </dl>
                  )}
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>
      )}

      <ConfirmDialog
        open={exportOpen}
        onOpenChange={setExportOpen}
        title={t("detail.exportTitle", { name: client.name })}
        description={t("detail.exportDescription")}
        confirmLabel={t("detail.exportConfirm")}
        busy={exportBusy}
        onConfirm={onExport}
      />
      <ConfirmDialog
        open={revokeOpen}
        onOpenChange={setRevokeOpen}
        title={t("detail.revokeTitle", { name: client.name })}
        description={t("detail.revokeDescription")}
        confirmLabel={t("detail.revokeConfirm")}
        busy={revokeBusy}
        onConfirm={onRevoke}
      />
    </div>
  );
}
