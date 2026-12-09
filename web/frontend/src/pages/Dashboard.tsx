import { useEffect, useState } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { api, formatHandshake, type DashboardSummary } from "../lib/api";
import { useAuth } from "../lib/auth";
import { can } from "../lib/permissions";
import { PageHeader } from "../components/Layout";
import { StatCard } from "../components/StatCard";
import { DataTable } from "../components/DataTable";
import { Alert, AlertDescription } from "../components/ui/alert";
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

  if (!summary) {
    return (
      <div className="flex items-center gap-2 py-12 text-sm text-gray-500">
        <Spinner /> {tc("loading")}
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
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <StatCard title={t("clients")} value={clients_total} description={t("clientsConnected", { count: clients_connected })} />
        <StatCard
          title={t("serverState")}
          value={server.state}
          description={server.state === "up" ? t("serverUp") : t("serverDown")}
        />
        <StatCard title={t("network")} value={server.network} description={t("serverIp", { ip: server.server_ip })} />
        <StatCard title={t("storage")} value={server.storage_mode} description={t("listenPort", { port: server.listen_port })} />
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
