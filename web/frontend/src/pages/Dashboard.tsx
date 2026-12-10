import { useEffect, useState } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { api, formatHandshake, type DashboardSummary } from "../lib/api";
import { SECURITY_ALERT_DISMISSED_KEY, securityReminder, useAuth } from "../lib/auth";
import { can } from "../lib/permissions";
import { XIcon } from "../icons";
import { PageHeader } from "../components/Layout";
import { StatCard } from "../components/StatCard";
import { DataTable } from "../components/DataTable";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { TableBody, TableCell, TableHeader, TableRow } from "../components/ui/table";
import { Spinner } from "../components/ui/spinner";

// DashboardPage: the read-only status view every role sees. It
// uses the dashboard summary endpoint (dashboard:read) — NOT the
// client/server detail routes, so a plain `user` sees it too.
// Clients and server details stay behind their own permissions.
export function DashboardPage() {
  const { t } = useTranslation("dashboard");
  const { t: tc } = useTranslation("common");
  const { user } = useAuth();
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api
      .dashboard()
      .then((s) => {
        if (alive) setSummary(s);
      })
      .catch((e: Error) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, []);

  // Security reminder (0.2.11, Alex 2026-12-10 — replaces the old
  // forced first-login change): while the initial password and/or
  // the placeholder e-mail are still active, a dismissible
  // warning sits at the top of the dashboard. Dismiss hides it
  // for this session only (keyed by username in sessionStorage,
  // cleared on logout); the next login shows it again until the
  // password and e-mail are fixed. It is built here (before the
  // loading return) so it shows even while the dashboard data
  // is still loading.
  const reminder = securityReminder(user);
  const [alertDismissed, setAlertDismissed] = useState(
    () => sessionStorage.getItem(SECURITY_ALERT_DISMISSED_KEY) === user?.username,
  );
  const dismissAlert = () => {
    if (user) sessionStorage.setItem(SECURITY_ALERT_DISMISSED_KEY, user.username);
    setAlertDismissed(true);
  };
  const securityAlert = reminder && !alertDismissed && (
    <Alert variant="warning" className="mb-4">
      <AlertTitle>{t("securityAlert.title")}</AlertTitle>
      <AlertDescription>
        {t(`securityAlert.${reminder}`)}{" "}
        {reminder !== "email" && (
          <Link to="/security?tab=password" className="font-medium">
            {t("securityAlert.changePassword")}
          </Link>
        )}
        {reminder === "both" && " · "}
        {reminder !== "password" && (
          <Link to="/account?tab=email" className="font-medium">
            {t("securityAlert.changeEmail")}
          </Link>
        )}
      </AlertDescription>
      <AlertAction>
        <button type="button" onClick={dismissAlert} aria-label={t("securityAlert.dismiss")} title={t("securityAlert.dismiss")} className="rounded p-1 text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-100">
          <XIcon className="size-4" />
        </button>
      </AlertAction>
    </Alert>
  );
  if (!summary) {
    return (
      <div>
        {securityAlert}
        <div className="flex items-center gap-2 py-12 text-sm text-gray-500">
          <Spinner /> {tc("loading")}
        </div>
      </div>
    );
  }

  const { server, clients_total, clients_connected, recent_clients, doctor } = summary;
  const canReadClients = can(user?.role, "clients:read");
  return (
    <div>
      <PageHeader
        title={t("title")}
        description={t(server.endpoint ? "description" : "descriptionNoEndpoint", {
          interface: server.interface,
          endpoint: server.endpoint || "",
        })}
      />
      {securityAlert}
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
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-3">
        <StatCard title={t("clients")} value={clients_total} description={t("clientsConnected", { count: clients_connected })} />
        <StatCard
          title={t("serverState")}
          value={server.state}
          description={server.state === "up" ? t("serverUp") : t("serverDown")}
        />
        <StatCard title={t("network")} value={server.network} description={t("serverIp", { ip: server.server_ip })} />
      </div>

      <Card className="mt-4 sm:mt-6">
        <CardHeader>
          <CardTitle>{t("clientsTitle")}</CardTitle>
        </CardHeader>
        <CardContent className="p-0!">
          <DataTable labelledBy={t("clientsTitle")}>
            <TableHeader>
              <TableRow className="border-b border-gray-200 dark:border-gray-800">
                <TableCell isHeader className="min-w-28 px-4 py-3 text-left font-medium text-gray-500">
                  {t("name")}
                </TableCell>
                <TableCell isHeader className="min-w-28 px-4 py-3 text-left font-medium text-gray-500">
                  {t("tunnelIp")}
                </TableCell>
                <TableCell isHeader className="min-w-24 px-4 py-3 text-left font-medium text-gray-500">
                  {t("status")}
                </TableCell>
                <TableCell isHeader className="min-w-32 px-4 py-3 text-left font-medium text-gray-500">
                  {t("lastHandshake")}
                </TableCell>
              </TableRow>
            </TableHeader>
            <TableBody>
              {recent_clients.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4} className="px-4 py-8 text-center text-sm text-gray-500">
                    {t("noClients")}{" "}
                    {can(user?.role, "clients:create") && (
                      <Link to="/clients" className="text-brand-500 hover:underline">
                        {t("addOne")}
                      </Link>
                    )}
                  </TableCell>
                </TableRow>
              )}
              {recent_clients.map((client) => (
                <TableRow key={client.name} className="border-b border-gray-100 last:border-0 dark:border-gray-800">
                  <TableCell className="min-w-28 px-4 py-3 font-medium whitespace-nowrap">
                    {canReadClients ? (
                      <Link to={`/clients/${encodeURIComponent(client.name)}`} className="text-brand-500 hover:underline">
                        {client.name}
                      </Link>
                    ) : (
                      client.name
                    )}
                  </TableCell>
                  <TableCell className="min-w-28 px-4 py-3 whitespace-nowrap">{client.tunnel_ip}</TableCell>
                  <TableCell className="min-w-24 px-4 py-3">
                    <Badge variant="light" color={client.connected ? "success" : "gray"}>
                      {client.connected ? t("connected") : t("offline")}
                    </Badge>
                  </TableCell>
                  <TableCell className="min-w-32 px-4 py-3 whitespace-nowrap text-gray-500">
                    {formatHandshake(client.latest_handshake, tc)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </DataTable>
          {clients_total > 8 && canReadClients && (
            <div className="flex justify-end p-4">
              <Link to="/clients">
                <Button variant="outline" size="sm">
                  {t("showAll", { count: clients_total })}
                </Button>
              </Link>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
