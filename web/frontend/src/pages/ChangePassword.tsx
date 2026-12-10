import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { api, ApiError, isValidEmail } from "../lib/api";
import { PLACEHOLDER_EMAIL, useAuth } from "../lib/auth";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Field, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { useToast } from "../components/Toast";

// ChangePasswordPage: the voluntary password-change page. There
// is no forced redirect here anymore (Alex, 2026-12-10): after
// the first login the user lands on the dashboard and only gets
// a dismissible warning alert while the initial password
// (must_change_password=1) and/or the placeholder e-mail
// superadmin@local are still active. This page is reached from
// the Security page (Passwort tab / stepped modal) and from the
// dashboard alert — the e-mail field still appears while the
// account has the placeholder address, so both can be fixed in
// one go.
//
// Order matters: the e-mail is changed FIRST, then the password.
// A password change revokes every session (including this one)
// and clears the cookie, so the e-mail call has to happen while
// the session is still alive.
export function ChangePasswordPage() {
  const { t } = useTranslation("auth");
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // The e-mail field only appears while the account still has the
  // placeholder address — every other user already has a real one.
  const needsEmail = user?.email === PLACEHOLDER_EMAIL;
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
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
