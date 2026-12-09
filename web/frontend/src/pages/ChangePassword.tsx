import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { api, ApiError, isValidEmail } from "../lib/api";
import { isFirstLoginPending, PLACEHOLDER_EMAIL, useAuth } from "../lib/auth";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Field, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { useToast } from "../components/Toast";

// ChangePasswordPage: shown after the first login with the initial
// superadmin password (must_change_password=1) or while the
// account still has the placeholder e-mail superadmin@local.
// Until both are fixed, the backend refuses every other action —
// the user is routed here and cannot leave until it is done,
// unless they explicitly skip (see below).
//
// Order matters: the e-mail is changed FIRST, then the password.
// A password change revokes every session (including this one)
// and clears the cookie, so the e-mail call has to happen while
// the session is still alive.
export function ChangePasswordPage() {
  const { t } = useTranslation("auth");
  const { user, logout, refresh } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [skipOpen, setSkipOpen] = useState(false);
  const [skipBusy, setSkipBusy] = useState(false);

  // The e-mail field only appears while the account still has the
  // placeholder address — every other user already has a real one.
  const needsEmail = user?.email === PLACEHOLDER_EMAIL;
  // The skip button only exists while a first-login change is
  // actually pending (a voluntary password change from /account
  // has nothing to skip).
  const pending = isFirstLoginPending(user);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (needsEmail && !isValidEmail(email.trim())) {
      setError(t("changePassword.emailInvalid"));
      return;
    }
    if (next.length < 8) {
      setError(t("changePassword.tooShort"));
      return;
    }
    if (next !== repeat) {
      setError(t("changePassword.noMatch"));
      return;
    }
    setBusy(true);
    try {
      // E-mail FIRST: the password change below kills the session.
      if (needsEmail) await api.updateEmail(email.trim());
      await api.changePassword(current, next);
      await logout();
      toast.success(t("changePassword.success"));
      navigate("/login", { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t("changePassword.failed"));
    } finally {
      setBusy(false);
    }
  }

  // Skip: the user confirms that the initial password
  // (superadmin/superadmin) and the placeholder e-mail stay
  // active — insecure, their explicit decision, audit-logged by
  // the agent. Cancel just closes the dialog; the page stays.
  async function onSkip() {
    setSkipBusy(true);
    try {
      await api.skipFirstLogin();
      // The session cookie is re-issued with the cleared gate;
      // refresh the local user so the route guard lets us through.
      await refresh();
      toast.success(t("changePassword.skipped"));
      navigate("/", { replace: true });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : t("changePassword.skipFailed"));
      setSkipOpen(false);
    } finally {
      setSkipBusy(false);
    }
  }

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-sm flex-col justify-center px-3 py-8">
      <Card>
        <CardHeader>
          <CardTitle>{t("changePassword.title")}</CardTitle>
          <CardDescription>{t("changePassword.description")}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={onSubmit} className="flex flex-col gap-4">
            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            {needsEmail && (
              <Field>
                <FieldLabel htmlFor="email">{t("changePassword.email")}</FieldLabel>
                <Input
                  id="email"
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder={t("changePassword.emailPlaceholder")}
                  required
                />
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("changePassword.emailHint")}</p>
              </Field>
            )}
            <Field>
              <FieldLabel htmlFor="current">{t("changePassword.current")}</FieldLabel>
              <Input id="current" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
            </Field>
            <Field>
              <FieldLabel htmlFor="next">{t("changePassword.new")}</FieldLabel>
              <Input id="next" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} required />
            </Field>
            <Field>
              <FieldLabel htmlFor="repeat">{t("changePassword.repeat")}</FieldLabel>
              <Input id="repeat" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} required />
            </Field>
            <Button type="submit" disabled={busy}>
              {busy ? t("changePassword.submitting") : t("changePassword.submit")}
            </Button>
            {pending && (
              <Button type="button" variant="outline" disabled={busy} onClick={() => setSkipOpen(true)}>
                {t("changePassword.skip")}
              </Button>
            )}
          </form>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={skipOpen}
        onOpenChange={setSkipOpen}
        title={t("changePassword.skipConfirmTitle")}
        description={t("changePassword.skipConfirmDescription")}
        confirmLabel={t("changePassword.skipConfirmLabel")}
        busy={skipBusy}
        onConfirm={onSkip}
      />
    </div>
  );
}
