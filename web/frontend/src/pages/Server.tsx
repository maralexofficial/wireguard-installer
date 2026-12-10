import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { api, ApiError, type ServerShow } from "../lib/api";
import { useAuth } from "../lib/auth";
import { can } from "../lib/permissions";
import { PageHeader } from "../components/Layout";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Tabs } from "../components/Tabs";
import { DataTable, EmptyRow } from "../components/DataTable";
import { parseLogLine } from "../lib/logparse";
import { TableBody, TableCell, TableHeader, TableRow } from "../components/ui/table";
import { useToast } from "../components/Toast";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { Spinner } from "../components/ui/spinner";

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 border-b border-gray-100 py-2.5 last:border-0 sm:flex-nowrap dark:border-gray-800">
      <dt className="w-36 shrink-0 text-sm font-medium text-gray-500 dark:text-gray-400">{label}</dt>
      <dd className="min-w-0 text-sm break-words text-gray-900 dark:text-white">{children}</dd>
    </div>
  );
}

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

  // Tabs: Details | Logs (0.2.6). The raw `wg show` Status card
  // is gone — it duplicated the Details card and the per-peer
  // handshake/transfer on the Clients page. The server-show API
  // endpoint still returns the data (the CLI uses it); only the
  // frontend stopped rendering the card.
  const [tab, setTab] = useState<"details" | "logs">("details");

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
        ]}
        active={tab}
        onChange={(id) => setTab(id as "details" | "logs")}
        label={t("title")}
      />
      {tab === "details" &&
        (!show ? (
          <div className="flex items-center gap-2 py-12 text-sm text-gray-500">
            <Spinner /> {tc("loading")}
          </div>
        ) : (
          <Card>
            <CardHeader>
              <CardTitle>{t("details")}</CardTitle>
            </CardHeader>
            <CardContent>
              <dl>
                <DetailRow label={t("interface")}>{show.interface}</DetailRow>
                <DetailRow label={t("state")}>{show.state}</DetailRow>
                <DetailRow label={t("serverIp")}>{show.server_ip}</DetailRow>
                <DetailRow label={t("network")}>{show.network}</DetailRow>
                <DetailRow label={t("listenPort")}>{show.listen_port}</DetailRow>
                <DetailRow label={t("endpoint")}>{show.endpoint || "—"}</DetailRow>
                <DetailRow label={t("clientDns")}>{show.client_dns}</DetailRow>
                <DetailRow label={t("ipForwarding")}>{show.ip_forwarding}</DetailRow>
                <DetailRow label={t("managedClients")}>{show.managed_clients}</DetailRow>
                <DetailRow label={t("basePath")}>{show.base_path}</DetailRow>
                {/* Agent rows (0.2.8, moved from the Settings
                    Overview tab): only the rows the Details card
                    did NOT already have. Interface, server IP,
                    network, listen port, endpoint and base path
                    already live here — they are NOT repeated.
                    The agent is reachable by definition when
                    this card rendered (server-show answered), so
                    the badge never needs an unreachable state. */}
                <DetailRow label={t("agentBind")}>
                  {show.agent_bind}
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("agentBindLocked")}</p>
                </DetailRow>
                <DetailRow label={t("guiEnabled")}>{show.gui_enabled}</DetailRow>
                <DetailRow label={t("agentTitle")}>
                  <Badge variant="light" color="success">
                    {t("agentReachable")}
                    {show.agent_version ? ` (${show.agent_version})` : ""}
                  </Badge>
                </DetailRow>
              </dl>
            </CardContent>
          </Card>
        ))}
      {tab === "logs" && (
        <>
          <div className="mb-4 flex justify-end">
            <Button variant="outline" size="sm" onClick={load}>
              {tc("refresh")}
            </Button>
          </div>
          <DataTable labelledBy={t("logs")}>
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
              {logs.length === 0 ? (
                <EmptyRow colSpan={3}>{t("noLogs")}</EmptyRow>
              ) : (
                logs.map((line, i) => {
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
