import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { api, ApiError, isValidEmail } from "../lib/api";
import { changeLanguage } from "../lib/i18n";
import { applyThemeMode } from "../lib/theme";
import { resolveLanguage, resolveTheme } from "../lib/preferences";
import { applySpinnerColor } from "../lib/spinnerColor";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Field, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Spinner } from "../components/ui/spinner";
import { useToast } from "../components/Toast";
import { LanguageSwitcher } from "../components/LanguageSwitcher";

// ForgotPasswordPage: two paths, decided by whether the server
// sends reset e-mails (GET /api/auth/smtp-configured, public).
//
// SMTP configured: enter an e-mail address. The server always
// answers the same generic "check your inbox" message, whether
// the address belongs to a user or not — the page never reveals
// whether an address exists.
//
// SMTP not configured: no e-mail is assumed. The operator creates
// a one-time reset token on the server (`wireguard user reset-password
// <username>`, printed once, valid 1 hour) and hands it to the
// user out of band; the user enters it here with a new password.
// Username/token are prefilled from ?username=&token= when the
// operator links here with them.
export function ForgotPasswordPage() {
  const { t } = useTranslation("auth");
  const { t: tc } = useTranslation("common");
  const navigate = useNavigate();
  const toast = useToast();
  const [searchParams] = useSearchParams();
  const [smtp, setSmtp] = useState<boolean | null>(null);
  const [smtpError, setSmtpError] = useState<string | null>(null);

  const [email, setEmail] = useState("");
  const [emailSent, setEmailSent] = useState(false);
  const [emailBusy, setEmailBusy] = useState(false);
  const [emailError, setEmailError] = useState<string | null>(null);

  const [username, setUsername] = useState(() => searchParams.get("username") ?? "");
  const [token, setToken] = useState(() => searchParams.get("token") ?? "");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Pre-login defaults (0.2.16): like the login page, this
  // page renders in the app defaults (APP_LANGUAGE / APP_THEME
  // from /api/branding) — localStorage is not the fallback. The
  // language switcher below is temporary (persist={false}).
  useEffect(() => {
    let cancelled = false;
    api
      .branding()
      .then((b) => {
        if (cancelled) return;
        applySpinnerColor(b.spinner_color);
        void changeLanguage(resolveLanguage("", b.app_language), { persist: false });
        applyThemeMode(resolveTheme("", b.app_theme));
      })
      .catch(() => {
        // Defaults stay.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .smtpConfigured()
      .then((data) => {
        if (!cancelled) setSmtp(data.smtp_configured);
      })
      .catch((e) => {
        // If the check itself fails, fall back to the CLI-token
        // form — it works without e-mail either way.
        if (!cancelled) {
          setSmtp(false);
          setSmtpError(e instanceof Error ? e.message : null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function onEmailSubmit(e: FormEvent) {
    e.preventDefault();
    setEmailError(null);
    if (!isValidEmail(email.trim())) {
      setEmailError(t("forgotPassword.emailInvalid"));
      return;
    }
    setEmailBusy(true);
    try {
      await api.forgotPasswordRequest(email.trim());
      // Always the same message, no matter whether the address
      // exists — the server answers identically either way.
      setEmailSent(true);
    } catch (err) {
      setEmailError(err instanceof ApiError ? err.message : t("forgotPassword.failed"));
    } finally {
      setEmailBusy(false);
    }
  }

  async function onTokenSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (next.length < 8) {
      setError(t("forgotPassword.tooShort"));
      return;
    }
    if (next !== repeat) {
      setError(t("forgotPassword.noMatch"));
      return;
    }
    setBusy(true);
    try {
      await api.forgotPassword(username, token, next);
      toast.success(t("forgotPassword.success"));
      navigate("/login", { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t("forgotPassword.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-sm flex-col justify-center px-3 py-8">
      <div className="mb-4 flex justify-end">
        <LanguageSwitcher persist={false} />
      </div>
      <Card>
        <CardHeader>
          <CardTitle>{t("forgotPassword.title")}</CardTitle>
          <CardDescription>{t("forgotPassword.description")}</CardDescription>
        </CardHeader>
        <CardContent>
          {smtp === null ? (
            <Spinner size="md" label={tc("loading")} />
          ) : smtp ? (
            <form onSubmit={onEmailSubmit} className="flex flex-col gap-4">
              {emailSent && (
                <Alert>
                  <AlertDescription>{t("forgotPassword.emailSent")}</AlertDescription>
                </Alert>
              )}
              {emailError && (
                <Alert variant="destructive">
                  <AlertDescription>{emailError}</AlertDescription>
                </Alert>
              )}
              <Field>
                <FieldLabel htmlFor="email">{t("forgotPassword.email")}</FieldLabel>
                <Input id="email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
              </Field>
              <Button type="submit" disabled={emailBusy}>
                {emailBusy ? t("forgotPassword.emailSubmitting") : t("forgotPassword.emailSubmit")}
              </Button>
              <p className="text-center text-sm text-gray-500 dark:text-gray-400">
                <Link to="/login" className="text-brand-500 hover:underline dark:text-brand-400">
                  {t("forgotPassword.backToLogin")}
                </Link>
              </p>
            </form>
          ) : (
            <form onSubmit={onTokenSubmit} className="flex flex-col gap-4">
              <Alert>
                <AlertDescription>{t("forgotPassword.noSmtpNote")}</AlertDescription>
              </Alert>
              {smtpError && (
                <Alert variant="destructive">
                  <AlertDescription>{smtpError}</AlertDescription>
                </Alert>
              )}
              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              <Field>
                <FieldLabel htmlFor="username">{t("forgotPassword.username")}</FieldLabel>
                <Input id="username" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required />
              </Field>
              <Field>
                <FieldLabel htmlFor="token">{t("forgotPassword.token")}</FieldLabel>
                <Input id="token" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} required />
              </Field>
              <Field>
                <FieldLabel htmlFor="next">{t("forgotPassword.newPassword")}</FieldLabel>
                <Input id="next" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} required />
              </Field>
              <Field>
                <FieldLabel htmlFor="repeat">{t("forgotPassword.repeat")}</FieldLabel>
                <Input id="repeat" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} required />
              </Field>
              <Button type="submit" disabled={busy}>
                {busy ? t("forgotPassword.submitting") : t("forgotPassword.submit")}
              </Button>
              <p className="text-center text-sm text-gray-500 dark:text-gray-400">
                <Link to="/login" className="text-brand-500 hover:underline dark:text-brand-400">
                  {t("forgotPassword.backToLogin")}
                </Link>
              </p>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
