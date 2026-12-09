import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { api, formatBytes, formatHandshake, ApiError, type Client } from "../lib/api";
import { useAuth } from "../lib/auth";
import { can } from "../lib/permissions";
import { PageHeader } from "../components/Layout";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { QrCode } from "../components/QrCode";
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
      <dd className="min-w-0 text-sm text-gray-900 dark:text-white">{children}</dd>
    </div>
  );
}

export function ClientDetailPage() {
  const { t } = useTranslation("clients");
  const { t: tc } = useTranslation("common");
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
      <div className="flex items-center gap-2 py-12 text-sm text-gray-500">
        <Spinner /> {tc("loading")}
      </div>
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
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>{t("detail.detailsTitle")}</CardTitle>
          </CardHeader>
          <CardContent>
            <dl>
              <DetailRow label={t("detail.tunnelIp")}>{client.tunnel_ip}</DetailRow>
              <DetailRow label={t("detail.status")}>
                <Badge variant="light" color={client.connected ? "success" : "gray"}>
                  {client.connected ? t("detail.connected") : t("detail.offline")}
                </Badge>
              </DetailRow>
              <DetailRow label={t("detail.lastHandshake")}>{formatHandshake(client.latest_handshake, tc)}</DetailRow>
              <DetailRow label={t("detail.received")}>{formatBytes(client.transfer_rx)}</DetailRow>
              <DetailRow label={t("detail.sent")}>{formatBytes(client.transfer_tx)}</DetailRow>
              <DetailRow label={t("detail.endpoint")}>{client.endpoint || "—"}</DetailRow>
              <DetailRow label={t("detail.publicKey")}>
                <span className="font-mono text-xs break-all">{client.public_key}</span>
              </DetailRow>
            </dl>
          </CardContent>
        </Card>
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
