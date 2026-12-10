import { useCallback, useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { api, ApiError, type Account, type GuiSession } from "../lib/api";
import { useAuth } from "../lib/auth";
import { PageHeader } from "../components/Layout";
import { SessionList } from "../components/SessionList";
import { ChangePasswordModal } from "../components/ChangePasswordModal";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Tabs, type TabItem } from "../components/Tabs";
import { useToast } from "../components/Toast";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { Field, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Spinner } from "../components/ui/spinner";
import { TwoFactorSetup, BackupCodesView } from "../components/TwoFactorSetup";

// SecurityPage: the logged-in user's OWN security — every role
// reaches it (route guard: account:read, same as /account).
// Tabs (0.2.11, Alex: "Sitzungen ist Sicherheit für den User ..
// eine eigene seite .. auch mit tabs .. dort wird es auch noch
// 2 Faktor Authentifizierung geben!"): Sitzungen | Passwort |
// Zwei-Faktor-Authentifizierung.
//
// - Sitzungen: the own-sessions list moved here from /account
//   (same SessionList, same per-session logout). The /users
//   expandable session rows (manager/superadmin view) are the
//   admin side and stay where they are.
// - Passwort: the password-change trigger moved here from the
//   /account E-Mail card. It opens a stepped modal (0.2.11
//   amendment, Alex 2026-12-10: "in sicherheit einen button ..
//   der ein modal mit steps öffnet .. erster step current
//   password .. 2ter stepp neues pw .. 3stepp neues password
//   wiederholen!") — the /change-password PAGE stays untouched,
//   the first-login gate depends on it; the modal is only a
//   second entry point for voluntary changes from here.
// - Zwei-Faktor-Authentifizierung (0.2.13, TOTP): the real
//   tab — status (enabled/disabled, required by policy or
//   optional), setup wizard (QR + manual key + code confirm,
//   backup codes shown once), disable (password + code) and
//   backup-code regeneration (TOTP code). Status comes from
//   GET /api/account (agent), never from the session payload.
type SecurityTab = "sessions" | "password" | "twoFactor";

export function SecurityPage() {
  const { t } = useTranslation("security");
  const { t: tAuth } = useTranslation("auth");
  const toast = useToast();
  const { logout } = useAuth();
  const navigate = useNavigate();
  // ?tab= deep link (0.2.11): the dashboard security alert links
  // straight to the password tab (/security?tab=password), where
  // the stepped change-password modal opens.
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState<SecurityTab>("sessions");
  useEffect(() => {
    const q = searchParams.get("tab");
    if (q === "password" || q === "twoFactor") setTab(q);
  }, [searchParams]);
  const [sessions, setSessions] = useState<GuiSession[] | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [revokeSession, setRevokeSession] = useState<GuiSession | null>(null);
  const [revokeSessionBusy, setRevokeSessionBusy] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);

  // Two-factor state (0.2.13): the account record carries
  // twofa_enabled / twofa_required / twofa_backup_codes_left.
  const [account, setAccount] = useState<Account | null>(null);
  const [twofaError, setTwofaError] = useState<string | null>(null);
  const [settingUp, setSettingUp] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [disablePassword, setDisablePassword] = useState("");
  const [disableCode, setDisableCode] = useState("");
  const [disableBusy, setDisableBusy] = useState(false);
  const [disableError, setDisableError] = useState<string | null>(null);
  const [regenerating, setRegenerating] = useState(false);
  const [regenCode, setRegenCode] = useState("");
  const [regenBusy, setRegenBusy] = useState(false);
  const [regenError, setRegenError] = useState<string | null>(null);
  const [newBackupCodes, setNewBackupCodes] = useState<string[] | null>(null);

  const loadAccount = useCallback(async () => {
    try {
      setAccount(await api.account());
    } catch (e) {
      setTwofaError(e instanceof Error ? e.message : t("twoFactor.loadingFailed"));
    }
  }, [t]);

  // The wizard's callbacks must be stable (it calls start() in
  // an effect); the api methods are module-level functions.
  const startSetup = useCallback(() => api.twofaSetupStart(), []);
  const confirmSetup = useCallback((code: string) => api.twofaSetupConfirm(code), []);

  const ALL_TABS: TabItem[] = [
    { id: "sessions", label: t("tabs.sessions") },
    { id: "password", label: t("tabs.password") },
    { id: "twoFactor", label: t("tabs.twoFactor") },
  ];

  const loadSessions = useCallback(async () => {
    try {
      setSessions((await api.listOwnSessions()).sessions);
    } catch (e) {
      setSessionsError(e instanceof Error ? e.message : t("sessions.failed"));
    }
  }, [t]);

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    if (tab === "twoFactor") loadAccount();
  }, [tab, loadAccount]);

  async function onDisableSubmit(e: React.FormEvent) {
    e.preventDefault();
    setDisableError(null);
    setDisableBusy(true);
    try {
      await api.twofaDisable(disablePassword, disableCode.trim());
      toast.success(t("twoFactor.disableSuccess"));
      setDisabling(false);
      setDisablePassword("");
      setDisableCode("");
      await loadAccount();
    } catch (err) {
      setDisableError(err instanceof ApiError ? err.message : t("twoFactor.disableFailed"));
    } finally {
      setDisableBusy(false);
    }
  }

  async function onRegenSubmit(e: React.FormEvent) {
    e.preventDefault();
    setRegenError(null);
    setRegenBusy(true);
    try {
      const result = await api.twofaRegenerateBackupCodes(regenCode.trim());
      toast.success(t("twoFactor.regenerateSuccess"));
      setRegenerating(false);
      setRegenCode("");
      setNewBackupCodes(result.backup_codes);
      await loadAccount();
    } catch (err) {
      setRegenError(err instanceof ApiError ? err.message : t("twoFactor.regenerateFailed"));
    } finally {
      setRegenBusy(false);
    }
  }

  async function onRevokeSession() {
    if (!revokeSession) return;
    setRevokeSessionBusy(true);
    try {
      const result = await api.revokeOwnSession(revokeSession.id);
      toast.success(t("sessions.revoked"));
      setRevokeSession(null);
      setSessions((prev) => (prev ?? []).filter((s) => s.id !== revokeSession.id));
      // Revoking the CURRENT session logs you out: the cookie is
      // already dead, so go to /login — the logout toast shows
      // there (the viewport lives at the app root).
      if (result.current) {
        await logout();
        toast.success(tAuth("logout.success"));
        navigate("/login");
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : t("sessions.revokeFailed"));
    } finally {
      setRevokeSessionBusy(false);
    }
  }

  return (
    <div>
      <PageHeader title={t("title")} description={t("description")} />
      <Tabs tabs={ALL_TABS} active={tab} onChange={(id) => setTab(id as SecurityTab)} label={t("title")} />
      {tab === "sessions" && (
        <Card>
          <CardHeader>
            <CardTitle>{t("tabs.sessions")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <p className="text-sm text-gray-500 dark:text-gray-400">{t("sessions.description")}</p>
            {sessionsError && (
              <Alert variant="destructive">
                <AlertDescription>{sessionsError}</AlertDescription>
              </Alert>
            )}
            <SessionList
              sessions={sessions}
              revokingId={revokeSessionBusy ? (revokeSession?.id ?? null) : null}
              onRevoke={(session) => setRevokeSession(session)}
            />
          </CardContent>
        </Card>
      )}
      {tab === "password" && (
        <Card>
          <CardHeader>
            <CardTitle>{t("password.title")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <p className="text-sm text-gray-500 dark:text-gray-400">{t("password.description")}</p>
            <div>
              <Button type="button" onClick={() => setPasswordOpen(true)}>
                {t("password.changeButton")}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
      {tab === "twoFactor" && (
        <Card>
          <CardHeader>
            <CardTitle>{t("twoFactor.title")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {twofaError && (
              <Alert variant="destructive">
                <AlertDescription>{twofaError}</AlertDescription>
              </Alert>
            )}
            {!account && !twofaError && (
              <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
                <Spinner className="h-4 w-4" />
              </div>
            )}
            {account && (
              <>
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  {account.twofa_enabled ? t("twoFactor.statusEnabled") : t("twoFactor.statusDisabled")}
                </p>
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  {account.twofa_required ? t("twoFactor.statusRequired") : t("twoFactor.statusOptional")}
                </p>
                {account.twofa_enabled && (
                  <p className="text-sm text-gray-500 dark:text-gray-400">
                    {t("twoFactor.backupCodesLeft", { count: account.twofa_backup_codes_left })}
                  </p>
                )}
                {newBackupCodes && <BackupCodesView codes={newBackupCodes} onDone={() => setNewBackupCodes(null)} />}
                {!account.twofa_enabled && !settingUp && (
                  <div>
                    <Button type="button" onClick={() => setSettingUp(true)}>
                      {t("twoFactor.enableButton")}
                    </Button>
                  </div>
                )}
                {!account.twofa_enabled && settingUp && (
                  <TwoFactorSetup
                    start={startSetup}
                    confirm={confirmSetup}
                    onDone={() => {
                      setSettingUp(false);
                      loadAccount();
                    }}
                    onCancel={() => setSettingUp(false)}
                  />
                )}
                {account.twofa_enabled && !disabling && !regenerating && (
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="outline" onClick={() => setDisabling(true)}>
                      {t("twoFactor.disableSubmit")}
                    </Button>
                    <Button type="button" variant="outline" onClick={() => setRegenerating(true)}>
                      {t("twoFactor.regenerateSubmit")}
                    </Button>
                  </div>
                )}
                {account.twofa_enabled && disabling && (
                  <form onSubmit={onDisableSubmit} className="flex flex-col gap-4">
                    <p className="text-sm font-medium text-gray-900 dark:text-white">{t("twoFactor.disableTitle")}</p>
                    <p className="text-sm text-gray-500 dark:text-gray-400">{t("twoFactor.disableDescription")}</p>
                    {disableError && (
                      <Alert variant="destructive">
                        <AlertDescription>{disableError}</AlertDescription>
                      </Alert>
                    )}
                    <Field>
                      <FieldLabel htmlFor="twofa-disable-password">{t("twoFactor.disablePassword")}</FieldLabel>
                      <Input
                        id="twofa-disable-password"
                        type="password"
                        autoComplete="current-password"
                        value={disablePassword}
                        onChange={(e) => setDisablePassword(e.target.value)}
                        required
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="twofa-disable-code">{t("twoFactor.disableCode")}</FieldLabel>
                      <Input
                        id="twofa-disable-code"
                        type="text"
                        autoComplete="one-time-code"
                        inputMode="numeric"
                        value={disableCode}
                        onChange={(e) => setDisableCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 8))}
                        placeholder="123456"
                        required
                      />
                    </Field>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="submit"
                        disabled={disableBusy || !disablePassword || (disableCode.length !== 6 && disableCode.length !== 8)}
                      >
                        {t("twoFactor.disableSubmit")}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => {
                          setDisabling(false);
                          setDisablePassword("");
                          setDisableCode("");
                          setDisableError(null);
                        }}
                      >
                        {t("twoFactor.cancel")}
                      </Button>
                    </div>
                  </form>
                )}
                {account.twofa_enabled && regenerating && (
                  <form onSubmit={onRegenSubmit} className="flex flex-col gap-4">
                    <p className="text-sm font-medium text-gray-900 dark:text-white">{t("twoFactor.regenerateTitle")}</p>
                    <p className="text-sm text-gray-500 dark:text-gray-400">{t("twoFactor.regenerateDescription")}</p>
                    {regenError && (
                      <Alert variant="destructive">
                        <AlertDescription>{regenError}</AlertDescription>
                      </Alert>
                    )}
                    <Field>
                      <FieldLabel htmlFor="twofa-regen-code">{t("twoFactor.regenerateCode")}</FieldLabel>
                      <Input
                        id="twofa-regen-code"
                        type="text"
                        autoComplete="one-time-code"
                        inputMode="numeric"
                        value={regenCode}
                        onChange={(e) => setRegenCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
                        placeholder="123456"
                        required
                      />
                    </Field>
                    <div className="flex flex-wrap gap-2">
                      <Button type="submit" disabled={regenBusy || regenCode.length !== 6}>
                        {t("twoFactor.regenerateSubmit")}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => {
                          setRegenerating(false);
                          setRegenCode("");
                          setRegenError(null);
                        }}
                      >
                        {t("twoFactor.cancel")}
                      </Button>
                    </div>
                  </form>
                )}
              </>
            )}
          </CardContent>
        </Card>
      )}
      <ChangePasswordModal open={passwordOpen} onOpenChange={setPasswordOpen} />
      <ConfirmDialog
        open={revokeSession !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeSession(null);
        }}
        title={t("sessions.revokeTitle", { device: revokeSession?.device ?? "" })}
        description={t("sessions.revokeDescription")}
        confirmLabel={t("sessions.revokeConfirm")}
        busy={revokeSessionBusy}
        onConfirm={onRevokeSession}
      />
    </div>
  );
}
