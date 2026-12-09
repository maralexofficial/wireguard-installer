import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { api, formatDateTime, ApiError, isValidEmail, type GuiUser } from "../lib/api";
import { STANDARD_ROLES } from "../lib/permissions";
import { useAuth } from "../lib/auth";
import { PageHeader } from "../components/Layout";
import { DataTable, EmptyRow } from "../components/DataTable";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { useToast } from "../components/Toast";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Field, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Spinner } from "../components/ui/spinner";
import { TableBody, TableCell, TableHeader, TableRow } from "../components/ui/table";

// The four standard roles. Custom roles (created with
// `wireguard user create-role`) are data in the roles table and can be
// assigned via the CLI; the GUI dropdown offers the standard
// roles only.
const ROLES = STANDARD_ROLES;

// UsersPage: full user management for manager and superadmin
// (users:read/create/update/delete/reset-password), the GUI
// alternative to `wireguard user ...` on the server. Both paths manage
// the same users.db. Every action goes through Express (which
// checks the permission first) to the agent (which re-checks
// authoritatively with the signed identity and audit-logs it).
// The browser never talks to the agent directly.
//
// The table stays a table on mobile (DataTable: horizontal scroll
// inside the container, per-column min-widths), like every other
// table in this GUI.
export function UsersPage() {
  const { t } = useTranslation("users");
  const { t: tc, i18n } = useTranslation("common");
  const { user } = useAuth();
  const toast = useToast();
  const [users, setUsers] = useState<GuiUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [newUsername, setNewUsername] = useState("");
  const [newRole, setNewRole] = useState("user");
  const [newPassword, setNewPassword] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [generated, setGenerated] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [addBusy, setAddBusy] = useState(false);

  const [editUser, setEditUser] = useState<GuiUser | null>(null);
  const [editRole, setEditRole] = useState("user");
  const [editEmail, setEditEmail] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [editBusy, setEditBusy] = useState(false);

  const [deleteName, setDeleteName] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const [resetName, setResetName] = useState<string | null>(null);
  const [resetBusy, setResetBusy] = useState(false);
  const [resetResult, setResetResult] = useState<{ username: string; token: string; expires_at: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setUsers((await api.listUsers()).users);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("loadingFailed"));
    }
  }, [t]);

  useEffect(() => {
    load();
  }, [load]);

  async function onAddUser(e: FormEvent) {
    e.preventDefault();
    setAddError(null);
    // E-mail is REQUIRED for every user (password resets are sent
    // by e-mail) — the backend rejects a missing or invalid one,
    // so validate here first instead of submitting blindly.
    if (!isValidEmail(newEmail.trim())) {
      setAddError(t("create.emailInvalid"));
      return;
    }
    setAddBusy(true);
    try {
      const created = await api.createUser(newUsername.trim(), newRole, newEmail.trim(), newPassword || undefined);
      setGenerated(created.generated_password);
      toast.success(t("create.created", { username: created.username }));
      setNewUsername("");
      setNewRole("user");
      setNewPassword("");
      setNewEmail("");
      await load();
    } catch (err) {
      setAddError(err instanceof ApiError ? err.message : t("create.failed"));
    } finally {
      setAddBusy(false);
    }
  }

  async function onEditRole(e: FormEvent) {
    e.preventDefault();
    if (!editUser) return;
    setEditError(null);
    // The e-mail can be changed to another valid address, never
    // cleared to empty — the backend rejects that.
    if (!isValidEmail(editEmail.trim())) {
      setEditError(t("edit.emailInvalid"));
      return;
    }
    setEditBusy(true);
    try {
      await api.updateUser(editUser.username, {
        role: editRole,
        email: editEmail.trim(),
      });
      toast.success(t("edit.updated", { username: editUser.username }));
      setEditUser(null);
      await load();
    } catch (err) {
      setEditError(err instanceof ApiError ? err.message : t("edit.failed"));
    } finally {
      setEditBusy(false);
    }
  }

  async function onDeleteUser() {
    if (!deleteName) return;
    setDeleteBusy(true);
    try {
      await api.deleteUser(deleteName);
      toast.success(t("deleteDialog.deleted", { username: deleteName }));
      setDeleteName(null);
      await load();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : t("deleteDialog.failed"));
    } finally {
      setDeleteBusy(false);
    }
  }

  async function onResetPassword() {
    if (!resetName) return;
    setResetBusy(true);
    try {
      const result = await api.issueResetToken(resetName);
      setResetName(null);
      setResetResult({ username: result.username, token: result.reset_token, expires_at: result.expires_at });
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : t("reset.failed"));
    } finally {
      setResetBusy(false);
    }
  }

  function roleOptions() {
    return ROLES.map((role) => (
      <option key={role} value={role}>
        {role} — {tc(`roleDescription.${role}`)}
      </option>
    ));
  }

  return (
    <div>
      <PageHeader
        title={t("title")}
        description={t("description")}
        actions={<Button onClick={() => setAddOpen(true)}>{t("addUser")}</Button>}
      />
      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Card>
        <CardHeader>
          <CardTitle>{t("title")}</CardTitle>
        </CardHeader>
        <CardContent className="p-0!">
          <DataTable labelledBy={t("title")}>
            <TableHeader>
              <TableRow className="border-b border-gray-200 dark:border-gray-800">
                <TableCell isHeader className="min-w-28 px-4 py-3 text-left font-medium text-gray-500">
                  {t("username")}
                </TableCell>
                <TableCell isHeader className="min-w-24 px-4 py-3 text-left font-medium text-gray-500">
                  {t("role")}
                </TableCell>
                <TableCell isHeader className="min-w-40 px-4 py-3 text-left font-medium text-gray-500">
                  {t("email")}
                </TableCell>
                <TableCell isHeader className="min-w-32 px-4 py-3 text-left font-medium text-gray-500">
                  {t("created")}
                </TableCell>
                <TableCell isHeader className="min-w-32 px-4 py-3 text-left font-medium text-gray-500">
                  {t("lastLogin")}
                </TableCell>
                <TableCell isHeader className="min-w-28 px-4 py-3 text-left font-medium text-gray-500">
                  {t("password")}
                </TableCell>
                <TableCell isHeader className="min-w-44 px-4 py-3 text-left font-medium text-gray-500">
                  {t("actions")}
                </TableCell>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!users && (
                <TableRow>
                  <TableCell colSpan={7} className="px-4 py-8 text-center text-sm text-gray-500">
                    <Spinner /> {tc("loading")}
                  </TableCell>
                </TableRow>
              )}
              {users && users.length === 0 && <EmptyRow colSpan={7}>{t("noUsers")}</EmptyRow>}
              {users?.map((u) => (
                <TableRow key={u.username} className="border-b border-gray-100 last:border-0 dark:border-gray-800">
                  <TableCell className="min-w-28 px-4 py-3 font-medium whitespace-nowrap">{u.username}</TableCell>
                  <TableCell className="min-w-24 px-4 py-3 whitespace-nowrap">{u.role}</TableCell>
                  <TableCell className="min-w-40 px-4 py-3 whitespace-nowrap">{u.email}</TableCell>
                  <TableCell className="min-w-32 px-4 py-3 whitespace-nowrap">
                    {formatDateTime(u.created_at, i18n.language)}
                  </TableCell>
                  <TableCell className="min-w-32 px-4 py-3 whitespace-nowrap">
                    {u.last_login_at ? formatDateTime(u.last_login_at, i18n.language) : tc("never")}
                  </TableCell>
                  <TableCell className="min-w-28 px-4 py-3 whitespace-nowrap">
                    {u.must_change_password ? (
                      <Badge variant="light" color="warning">
                        {t("mustChange")}
                      </Badge>
                    ) : (
                      <span className="text-sm text-gray-500">{t("passwordSet")}</span>
                    )}
                  </TableCell>
                  <TableCell className="min-w-44 px-4 py-3">
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={u.username === user?.username}
                        onClick={() => {
                          setEditUser(u);
                          setEditRole(u.role);
                          setEditEmail(u.email);
                          setEditError(null);
                        }}
                      >
                        {t("editRole")}
                      </Button>
                      <Button variant="outline" size="xs" onClick={() => setResetName(u.username)}>
                        {t("resetPassword")}
                      </Button>
                      <Button
                        variant="destructive"
                        size="xs"
                        disabled={u.username === user?.username}
                        onClick={() => setDeleteName(u.username)}
                      >
                        {t("delete")}
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </DataTable>
          <p className="p-4 text-xs text-gray-500 dark:text-gray-400">{t("note")}</p>
        </CardContent>
      </Card>

      <Dialog
        open={addOpen}
        onOpenChange={(open) => {
          setAddOpen(open);
          if (!open) setGenerated(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("create.title")}</DialogTitle>
            <DialogDescription>{t("create.description")}</DialogDescription>
          </DialogHeader>
          {addError && (
            <Alert variant="destructive">
              <AlertDescription>{addError}</AlertDescription>
            </Alert>
          )}
          {generated && (
            <Alert>
              <AlertDescription>
                {t("create.generatedTitle")} <code className="font-mono break-all">{generated}</code>
              </AlertDescription>
            </Alert>
          )}
          <form onSubmit={onAddUser} className="flex flex-col gap-4">
            <Field>
              <FieldLabel htmlFor="new-username">{t("create.username")}</FieldLabel>
              <Input id="new-username" value={newUsername} onChange={(e) => setNewUsername(e.target.value)} autoComplete="off" required />
            </Field>
            <Field>
              <FieldLabel htmlFor="new-role">{t("create.role")}</FieldLabel>
              <select
                id="new-role"
                value={newRole}
                onChange={(e) => setNewRole(e.target.value)}
                className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-700 dark:bg-gray-900 dark:text-white"
              >
                {roleOptions()}
              </select>
            </Field>
            <Field>
              <FieldLabel htmlFor="new-email">{t("create.email")}</FieldLabel>
              <Input
                id="new-email"
                type="email"
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                autoComplete="off"
                required
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="new-password">{t("create.password")}</FieldLabel>
              <Input
                id="new-password"
                type="password"
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
              />
            </Field>
            <DialogFooter>
              <Button variant="outline" type="button" onClick={() => setAddOpen(false)}>
                {tc("close")}
              </Button>
              <Button type="submit" disabled={addBusy}>
                {addBusy ? t("create.submitting") : t("create.submit")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={editUser !== null}
        onOpenChange={(open) => {
          if (!open) setEditUser(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("edit.title", { username: editUser?.username ?? "" })}</DialogTitle>
            <DialogDescription>{t("edit.description")}</DialogDescription>
          </DialogHeader>
          {editError && (
            <Alert variant="destructive">
              <AlertDescription>{editError}</AlertDescription>
            </Alert>
          )}
          <form onSubmit={onEditRole} className="flex flex-col gap-4">
            <Field>
              <FieldLabel htmlFor="edit-role">{t("edit.role")}</FieldLabel>
              <select
                id="edit-role"
                value={editRole}
                onChange={(e) => setEditRole(e.target.value)}
                className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-700 dark:bg-gray-900 dark:text-white"
              >
                {roleOptions()}
              </select>
            </Field>
            <Field>
              <FieldLabel htmlFor="edit-email">{t("edit.email")}</FieldLabel>
              <Input
                id="edit-email"
                type="email"
                value={editEmail}
                onChange={(e) => setEditEmail(e.target.value)}
                autoComplete="off"
                required
              />
            </Field>
            <DialogFooter>
              <Button variant="outline" type="button" onClick={() => setEditUser(null)}>
                {tc("cancel")}
              </Button>
              <Button type="submit" disabled={editBusy}>
                {editBusy ? t("edit.submitting") : t("edit.submit")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleteName !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteName(null);
        }}
        title={t("deleteDialog.title", { username: deleteName ?? "" })}
        description={t("deleteDialog.description")}
        confirmLabel={t("deleteDialog.confirm")}
        busy={deleteBusy}
        onConfirm={onDeleteUser}
      />

      <ConfirmDialog
        open={resetName !== null}
        onOpenChange={(open) => {
          if (!open) setResetName(null);
        }}
        title={t("reset.title", { username: resetName ?? "" })}
        description={t("reset.description")}
        confirmLabel={t("reset.confirm")}
        busy={resetBusy}
        onConfirm={onResetPassword}
      />

      <Dialog open={resetResult !== null} onOpenChange={(open) => { if (!open) setResetResult(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("reset.issuedTitle", { username: resetResult?.username ?? "" })}</DialogTitle>
            <DialogDescription>{t("reset.expires", { date: resetResult ? formatDateTime(resetResult.expires_at, i18n.language) : "" })}</DialogDescription>
          </DialogHeader>
          <Alert>
            <AlertDescription>
              <code className="font-mono break-all">{resetResult?.token}</code>
            </AlertDescription>
          </Alert>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                if (!resetResult) return;
                navigator.clipboard
                  .writeText(resetResult.token)
                  .then(() => toast.success(tc("copied")))
                  .catch(() => toast.error(tc("copyFailed")));
              }}
            >
              {t("reset.copyToken")}
            </Button>
            <Button onClick={() => setResetResult(null)}>{tc("close")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
