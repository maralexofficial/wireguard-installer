import { Fragment, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { api, formatDateTime, ApiError, isValidEmail, type GuiUser, type GuiSession } from "../lib/api";
import { matchUser, matchUserRole, matchUserStatus } from "../lib/tableFilters";
import { paginateItems } from "../lib/pagination";
import { useFilter } from "../lib/useFilter";
import { usePagination } from "../lib/usePagination";
import { STANDARD_ROLES } from "../lib/permissions";
import { useAuth } from "../lib/auth";
import { PageHeader } from "../components/Layout";
import { DataTable, EmptyRow } from "../components/DataTable";
import { FilterBar, FilterSearch, FilterSelect } from "../components/FilterBar";
import { PaginationControls } from "../components/Pagination";
import { ActionButton } from "../components/ActionButton";
import { SessionList } from "../components/SessionList";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { useToast } from "../components/Toast";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { ChevronDownIcon, KeyIcon, PencilIcon, TrashIcon } from "../icons";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Field, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select";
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
// table in this GUI. Filter + pagination (0.2.17) are the generic
// FilterBar / PaginationControls, same as Clients and Audit —
// search by username/e-mail/role, per-page 25/50/100. The page
// used to wrap the table in its own Card with a duplicate title;
// the PageHeader already carries title + description, so the
// Card is gone (0.2.17). The Add user button is a list action
// and sits in the DataTable action row below the FilterBar,
// left-aligned above the table (0.2.21) — not top-right in the
// header. Filters (0.2.21): search + online status (All /
// Online / Offline — online = at least one active, not expired
// and not revoked, GUI session; the boolean comes with the
// users list, derived Express-side) + role (All + the four
// standard roles), all in the generic FilterBar.
export function UsersPage() {
  const { t } = useTranslation("users");
  const { t: tc, i18n } = useTranslation("common");
  const { t: tAuth } = useTranslation("auth");
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [users, setUsers] = useState<GuiUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);

  const { query: search, setQuery: setSearch, filtered: searched } = useFilter(users ?? [], matchUser);
  const [statusFilter, setStatusFilter] = useState("");
  const [roleFilter, setRoleFilter] = useState("");
  const filtered = useMemo(
    () => searched.filter((u) => matchUserStatus(u, statusFilter) && matchUserRole(u, roleFilter)),
    [searched, statusFilter, roleFilter],
  );
  const pagination = usePagination(filtered.length);
  const pageUsers = paginateItems(filtered, pagination.page, pagination.perPage);

  // A new search/filter starts on page 0 — the old page may not
  // exist in the narrowed list at all.
  function onSearchChange(value: string) {
    setSearch(value);
    pagination.resetPage();
  }
  function onStatusChange(value: string) {
    setStatusFilter(value);
    pagination.resetPage();
  }
  function onRoleChange(value: string) {
    setRoleFilter(value);
    pagination.resetPage();
  }

  const [addOpen, setAddOpen] = useState(false);
  const [newUsername, setNewUsername] = useState("");
  const [newRole, setNewRole] = useState("user");
  const [newPassword, setNewPassword] = useState("");
  const [autoGenerate, setAutoGenerate] = useState(true);
  const [newEmail, setNewEmail] = useState("");
  // The generated password after creation, shown in its own dialog
  // (never as an inline alert inside the still-open form, where it
  // is easy to miss and lost on close). It is shown exactly once.
  const [generatedFor, setGeneratedFor] = useState<{ username: string; password: string } | null>(null);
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

  // Sessions (0.2.10): which browsers are logged in as a user.
  // One expanded row at a time; the list is fetched lazily when
  // the row opens, so the page does not load every user's
  // sessions up front.
  const [expandedUser, setExpandedUser] = useState<string | null>(null);
  const [userSessions, setUserSessions] = useState<Record<string, GuiSession[]>>({});
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [revokeSession, setRevokeSession] = useState<{ username: string; session: GuiSession } | null>(null);
  const [revokeSessionBusy, setRevokeSessionBusy] = useState(false);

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
    // The password is either generated (checkbox, default) or typed
    // in by hand. A hand-typed password must be present and at
    // least 8 characters; the backend enforces the same rule.
    if (newPassword && newPassword.length < 8) {
      setAddError(t("create.passwordTooShort"));
      return;
    }
    if (!autoGenerate && !newPassword) {
      setAddError(t("create.passwordRequired"));
      return;
    }
    setAddBusy(true);
    try {
      const created = await api.createUser(
        newUsername.trim(),
        newRole,
        newEmail.trim(),
        autoGenerate ? undefined : newPassword,
      );
      if (created.generated_password) {
        // A generated password is shown in its own dedicated dialog
        // with a copy button — never as a toast or an inline alert
        // in the form, where it is easy to miss and lost on close.
        setGeneratedFor({ username: created.username, password: created.generated_password });
        setAddOpen(false);
      } else {
        toast.success(t("create.created", { username: created.username }));
      }
      setNewUsername("");
      setNewRole("user");
      setNewPassword("");
      setAutoGenerate(true);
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

  async function onToggleSessions(username: string) {
    if (expandedUser === username) {
      setExpandedUser(null);
      return;
    }
    setExpandedUser(username);
    setSessionsLoading(true);
    try {
      const data = await api.listUserSessions(username);
      setUserSessions((prev) => ({ ...prev, [username]: data.sessions }));
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : t("sessions.failed"));
      setExpandedUser(null);
    } finally {
      setSessionsLoading(false);
    }
  }

  async function onRevokeSession() {
    if (!revokeSession) return;
    setRevokeSessionBusy(true);
    try {
      const result = await api.revokeUserSession(revokeSession.username, revokeSession.session.id);
      toast.success(t("sessions.revoked", { username: revokeSession.username }));
      setRevokeSession(null);
      setUserSessions((prev) => ({
        ...prev,
        [revokeSession.username]: (prev[revokeSession.username] ?? []).filter((s) => s.id !== revokeSession.session.id),
      }));
      // Revoking your OWN current session logs you out: the
      // cookie is already dead, so reload the page state by
      // going to /login — the logout toast shows there.
      if (result.current) {
        await logout();
        toast.success(tAuth("logout.success"));
        navigate("/login");
      }
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : t("sessions.revokeFailed"));
    } finally {
      setRevokeSessionBusy(false);
    }
  }

  // roleLabel: the trigger text for a role ("user — Dashboard +
  // eigenes Konto"). The trigger must show this label, never the
  // raw role code: a bare SelectValue falls back to the raw
  // value when the popup is closed (Base UI only registers the
  // items' labels while the popup is mounted) — the same defect
  // the language switcher had.
  function roleLabel(role: string | null | undefined): string {
    if (!role) return "";
    return `${role} — ${tc(`roleDescription.${role}`)}`;
  }

  function roleItems() {
    return ROLES.map((role) => (
      <SelectItem key={role} value={role}>
        {roleLabel(role)}
      </SelectItem>
    ));
  }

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
        actions={<Button onClick={() => setAddOpen(true)}>{t("addUser")}</Button>}
        filters={
          <FilterBar
            toggleLabel={t("filtersToggle")}
            activeCount={(search.trim() ? 1 : 0) + (statusFilter ? 1 : 0) + (roleFilter ? 1 : 0)}
            open={filtersOpen}
            onToggle={() => setFiltersOpen(!filtersOpen)}
          >
            <FilterSearch
              id="users-search"
              label={t("searchLabel")}
              placeholder={t("searchPlaceholder")}
              value={search}
              onChange={onSearchChange}
            />
            <FilterSelect
              id="users-status"
              label={t("statusLabel")}
              value={statusFilter}
              onValueChange={onStatusChange}
              options={[
                { value: "", label: t("statusAll") },
                { value: "online", label: t("statusOnline") },
                { value: "offline", label: t("statusOffline") },
              ]}
            />
            <FilterSelect
              id="users-role"
              label={t("role")}
              value={roleFilter}
              onValueChange={onRoleChange}
              options={[
                { value: "", label: t("roleAll") },
                ...ROLES.map((role) => ({ value: role, label: role })),
              ]}
            />
          </FilterBar>
        }
        pagination={
          <PaginationControls
            page={pagination.page}
            pageCount={pagination.pageCount}
            total={filtered.length}
            perPage={pagination.perPage}
            onPageChange={pagination.setPage}
            onPerPageChange={pagination.setPerPage}
            idPrefix="users"
          />
        }
      >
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
                    <Spinner size="md" label={tc("loadingUsers")} />
                  </TableCell>
                </TableRow>
              )}
              {users && users.length === 0 && <EmptyRow colSpan={7}>{t("noUsers")}</EmptyRow>}
              {users && users.length > 0 && pageUsers.length === 0 && (
                <EmptyRow colSpan={7}>{t("noMatch")}</EmptyRow>
              )}
              {pageUsers.map((u) => (
                <Fragment key={u.username}>
                  <TableRow className="border-b border-gray-100 last:border-0 dark:border-gray-800">
                    <TableCell className="min-w-28 px-4 py-3 font-medium whitespace-nowrap">
                      {u.username}
                      {u.is_master ? (
                        <Badge variant="light" color="info" className="ml-2">
                          {t("master")}
                        </Badge>
                      ) : null}
                    </TableCell>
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
                        <ActionButton
                          icon={PencilIcon}
                          label={t("editRole")}
                          disabled={u.username === user?.username || u.is_master}
                          title={u.is_master ? t("masterLocked") : undefined}
                          onClick={() => {
                            setEditUser(u);
                            setEditRole(u.role);
                            setEditEmail(u.email);
                            setEditError(null);
                          }}
                        />
                        <ActionButton
                          icon={KeyIcon}
                          label={t("resetPassword")}
                          onClick={() => setResetName(u.username)}
                        />
                        <ActionButton
                          icon={TrashIcon}
                          label={t("delete")}
                          variant="destructive"
                          disabled={u.username === user?.username || u.is_master}
                          title={u.is_master ? t("masterLocked") : undefined}
                          onClick={() => setDeleteName(u.username)}
                        />
                        <ActionButton
                          icon={ChevronDownIcon}
                          label={t("sessions.toggle")}
                          iconClassName={expandedUser === u.username ? "rotate-180 transition-transform" : "transition-transform"}
                          onClick={() => void onToggleSessions(u.username)}
                        />
                      </div>
                    </TableCell>
                  </TableRow>
                  {expandedUser === u.username && (
                    <TableRow className="border-b border-gray-100 bg-gray-50 last:border-0 dark:border-gray-800 dark:bg-gray-800/50">
                      <TableCell colSpan={7} className="px-4 py-3">
                        <SessionList
                          idPrefix={`sessions-${u.username}`}
                          sessions={sessionsLoading ? null : (userSessions[u.username] ?? [])}
                          revokingId={revokeSessionBusy ? (revokeSession?.session.id ?? null) : null}
                          onRevoke={(session) => setRevokeSession({ username: u.username, session })}
                        />
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              ))}
            </TableBody>
          </DataTable>
          <p className="mt-4 text-xs text-gray-500 dark:text-gray-400">{t("note")}</p>

      <Dialog
        open={addOpen}
        onOpenChange={(open) => {
          setAddOpen(open);
        }}
      >
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t("create.title")}</DialogTitle>
            <DialogDescription>{t("create.description")}</DialogDescription>
          </DialogHeader>
          {addError && (
            <Alert variant="destructive">
              <AlertDescription>{addError}</AlertDescription>
            </Alert>
          )}
          <form onSubmit={onAddUser} className="flex flex-col gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="new-username">{t("create.username")}</FieldLabel>
              <Input id="new-username" value={newUsername} onChange={(e) => setNewUsername(e.target.value)} autoComplete="off" required />
            </Field>
            <Field>
              <FieldLabel htmlFor="new-role">{t("create.role")}</FieldLabel>
              <Select value={newRole} onValueChange={(v) => setNewRole(v ?? "user")}>
                <SelectTrigger id="new-role">
                  <SelectValue>{(value: string | null) => roleLabel(value ?? newRole)}</SelectValue>
                </SelectTrigger>
                <SelectContent>{roleItems()}</SelectContent>
              </Select>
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
                disabled={autoGenerate}
                placeholder={autoGenerate ? t("create.passwordGeneratedPlaceholder") : undefined}
              />
            </Field>
            </div>
            <label className="flex cursor-pointer items-start gap-2 text-sm text-gray-700 dark:text-gray-300">
              <input
                type="checkbox"
                checked={autoGenerate}
                onChange={(e) => setAutoGenerate(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-gray-300 accent-brand-500"
              />
              <span>{t("create.autoGenerate")}</span>
            </label>
            <p className="-mt-2 text-xs text-gray-500 dark:text-gray-400">{t("create.autoGenerateNote")}</p>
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
        open={generatedFor !== null}
        onOpenChange={(open) => {
          if (!open) setGeneratedFor(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("create.generatedTitle", { username: generatedFor?.username ?? "" })}</DialogTitle>
            <DialogDescription>{t("create.generatedDescription")}</DialogDescription>
          </DialogHeader>
          {/* The password + warning are their own section below a
              divider, TailAdmin-style: the one-time password is
              the content of this dialog, not just another row. */}
          <div className="border-t border-gray-200 pt-4 dark:border-gray-800">
            <Alert>
              <AlertDescription>
                <code className="font-mono break-all">{generatedFor?.password}</code>
              </AlertDescription>
            </Alert>
            <p className="mt-3 text-sm font-medium text-amber-600 dark:text-amber-400">{t("create.generatedWarning")}</p>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              type="button"
              onClick={() => {
                if (!generatedFor) return;
                navigator.clipboard
                  .writeText(generatedFor.password)
                  .then(() => toast.success(tc("copied")))
                  .catch(() => toast.error(tc("copyFailed")));
              }}
            >
              {t("create.generatedCopy")}
            </Button>
            <Button type="button" onClick={() => setGeneratedFor(null)}>
              {tc("close")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={editUser !== null}
        onOpenChange={(open) => {
          if (!open) setEditUser(null);
        }}
      >
        <DialogContent className="sm:max-w-2xl">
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
            <div className="grid gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="edit-role">{t("edit.role")}</FieldLabel>
              <Select value={editRole} onValueChange={(v) => setEditRole(v ?? "user")}>
                <SelectTrigger id="edit-role">
                  <SelectValue>{(value: string | null) => roleLabel(value ?? editRole)}</SelectValue>
                </SelectTrigger>
                <SelectContent>{roleItems()}</SelectContent>
              </Select>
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
            </div>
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

      <ConfirmDialog
        open={revokeSession !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeSession(null);
        }}
        title={t("sessions.revokeTitle", {
          username: revokeSession?.username ?? "",
        })}
        description={t("sessions.revokeDescription")}
        confirmLabel={t("sessions.revokeConfirm")}
        busy={revokeSessionBusy}
        onConfirm={onRevokeSession}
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
