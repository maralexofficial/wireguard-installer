import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { api, formatBytes, formatHandshake, ApiError, type Client } from "../lib/api";
import { useAuth } from "../lib/auth";
import { can } from "../lib/permissions";
import { PageHeader } from "../components/Layout";
import { DataTable, EmptyRow } from "../components/DataTable";
import { ActionButton } from "../components/ActionButton";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { useToast } from "../components/Toast";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { EyeIcon, TrashIcon } from "../icons";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Field, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Spinner } from "../components/ui/spinner";
import { TableBody, TableCell, TableHeader, TableRow } from "../components/ui/table";

const PAGE_SIZE = 10;

const headerCell = "min-w-28 px-4 py-3 text-left font-medium text-gray-500";
const bodyCell = "px-4 py-3 whitespace-nowrap";

export function ClientsPage() {
  const { t } = useTranslation("clients");
  const { t: tc } = useTranslation("common");
  const { user } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [clients, setClients] = useState<Client[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [addOpen, setAddOpen] = useState(false);
  const [addName, setAddName] = useState("");
  const [addKey, setAddKey] = useState("");
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [revokeName, setRevokeName] = useState<string | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setClients(await api.listClients());
    } catch (e) {
      setError(e instanceof Error ? e.message : t("loadingFailed"));
    }
  }, [t]);

  useEffect(() => {
    load();
  }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = clients || [];
    if (!q) return list;
    return list.filter((c) => c.name.toLowerCase().includes(q) || c.tunnel_ip.includes(q));
  }, [clients, search]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const pageClients = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const canCreate = can(user?.role, "clients:create");
  const canDelete = can(user?.role, "clients:delete");

  async function onAdd() {
    setAddError(null);
    setAddBusy(true);
    try {
      const created = await api.createClient(addName.trim() || undefined, addKey.trim() || undefined);
      toast.success(t("add.created", { name: created.name, ip: created.tunnel_ip }));
      setAddOpen(false);
      setAddName("");
      setAddKey("");
      await load();
      navigate(`/clients/${encodeURIComponent(created.name)}`);
    } catch (e) {
      setAddError(e instanceof ApiError ? e.message : t("add.failed"));
    } finally {
      setAddBusy(false);
    }
  }

  async function onRevoke() {
    if (!revokeName) return;
    setRevokeBusy(true);
    try {
      await api.revokeClient(revokeName);
      toast.success(t("revokeDialog.revoked", { name: revokeName }));
      setRevokeName(null);
      await load();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : t("revokeDialog.failed"));
    } finally {
      setRevokeBusy(false);
    }
  }

  return (
    <div>
      <PageHeader
        title={t("title")}
        description={t("description")}
        actions={
          canCreate ? (
            <Button onClick={() => setAddOpen(true)}>{t("addClient")}</Button>
          ) : undefined
        }
      />
      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Input
          type="search"
          placeholder={t("searchPlaceholder")}
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(0);
          }}
          className="w-full sm:max-w-xs"
          aria-label={t("searchLabel")}
        />
        <span className="text-sm text-gray-500 dark:text-gray-400">
          {t("countOf", { filtered: filtered.length, total: clients?.length ?? 0 })}
        </span>
      </div>

      {!clients ? (
        <div className="flex items-center gap-2 py-12 text-sm text-gray-500">
          <Spinner /> {tc("loading")}
        </div>
      ) : (
        <DataTable labelledBy={t("title")}>
          <TableHeader>
            <TableRow className="border-b border-gray-200 dark:border-gray-800">
              <TableCell isHeader className={headerCell}>{t("name")}</TableCell>
              <TableCell isHeader className={headerCell}>{t("tunnelIp")}</TableCell>
              <TableCell isHeader className={headerCell}>{t("status")}</TableCell>
              <TableCell isHeader className={headerCell}>{t("lastHandshake")}</TableCell>
              <TableCell isHeader className={headerCell}>{t("received")}</TableCell>
              <TableCell isHeader className={headerCell}>{t("sent")}</TableCell>
              <TableCell isHeader className="min-w-40 px-4 py-3 text-left font-medium text-gray-500">{t("actions")}</TableCell>
            </TableRow>
          </TableHeader>
          <TableBody>
            {pageClients.length === 0 && <EmptyRow colSpan={7}>{t("noMatch")}</EmptyRow>}
            {pageClients.map((client) => (
              <TableRow key={client.name} className="border-b border-gray-100 last:border-0 dark:border-gray-800">
                <TableCell className={`${bodyCell} font-medium`}>
                  <Link to={`/clients/${encodeURIComponent(client.name)}`} className="text-brand-500 hover:underline">
                    {client.name}
                  </Link>
                </TableCell>
                <TableCell className={bodyCell}>{client.tunnel_ip}</TableCell>
                <TableCell className="px-4 py-3">
                  <Badge variant="light" color={client.connected ? "success" : "gray"}>
                    {client.connected ? t("connected") : t("offline")}
                  </Badge>
                </TableCell>
                <TableCell className={bodyCell}>{formatHandshake(client.latest_handshake, tc)}</TableCell>
                <TableCell className={bodyCell}>{formatBytes(client.transfer_rx)}</TableCell>
                <TableCell className={bodyCell}>{formatBytes(client.transfer_tx)}</TableCell>
                <TableCell className="px-4 py-3">
                  <div className="flex gap-2">
                    <ActionButton
                      icon={EyeIcon}
                      label={t("details")}
                      onClick={() => navigate(`/clients/${encodeURIComponent(client.name)}`)}
                    />
                    {canDelete && (
                      <ActionButton
                        icon={TrashIcon}
                        label={t("revoke")}
                        variant="destructive"
                        onClick={() => setRevokeName(client.name)}
                      />
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </DataTable>
      )}

      {pages > 1 && (
        <div className="mt-3 flex items-center justify-between text-sm">
          <span className="text-gray-500 dark:text-gray-400">
            {t("pageOf", { page: page + 1, pages })}
          </span>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
              {t("previous")}
            </Button>
            <Button variant="outline" size="sm" disabled={page >= pages - 1} onClick={() => setPage((p) => p + 1)}>
              {t("next")}
            </Button>
          </div>
        </div>
      )}

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t("add.title")}</DialogTitle>
            <DialogDescription>{t("add.description")}</DialogDescription>
          </DialogHeader>
          {addError && (
            <Alert variant="destructive">
              <AlertDescription>{addError}</AlertDescription>
            </Alert>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="add-name">{t("add.name")}</FieldLabel>
              <Input id="add-name" value={addName} onChange={(e) => setAddName(e.target.value)} autoComplete="off" />
            </Field>
            <Field>
              <FieldLabel htmlFor="add-key">{t("add.publicKey")}</FieldLabel>
              <Input
                id="add-key"
                value={addKey}
                onChange={(e) => setAddKey(e.target.value)}
                autoComplete="off"
                placeholder={t("add.publicKeyPlaceholder")}
                className="break-all"
              />
            </Field>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAddOpen(false)}>
              {tc("cancel")}
            </Button>
            <Button disabled={addBusy} onClick={onAdd}>
              {addBusy ? t("add.submitting") : t("add.submit")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={revokeName !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeName(null);
        }}
        title={t("revokeDialog.title", { name: revokeName ?? "" })}
        description={t("revokeDialog.description")}
        confirmLabel={t("revokeDialog.confirm")}
        busy={revokeBusy}
        onConfirm={onRevoke}
      />
    </div>
  );
}
