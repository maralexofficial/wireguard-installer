import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { useAuth, isFirstLoginPending } from "../lib/auth";
import { api, ApiError } from "../lib/api";
import { useTheme } from "../lib/theme";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Field, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { LanguageSwitcher } from "../components/LanguageSwitcher";
import { AppLogo } from "../components/AppLogo";
import { MoonIcon, SunIcon } from "../icons";

// LoginPage: TailAdmin-style split sign-in (0.2.6). The form
// sits on the left on a plain background — no card — and the
// right half is a dark-navy branded panel with a grid pattern,
// the app logo, the app title and a tagline. Below the lg
// breakpoint the panel is hidden and only the form shows.
// The form side follows the stored page theme (light / dark /
// auto, same hook as the header toggle); the branded panel stays
// dark navy in both modes, like the demo.
//
// Deliberately NOT copied from the demo: social sign-in
// buttons (no OAuth here), a self-registration link (no
// self-registration — new users are created by the server
// operator), a link back to the dashboard (there is no
// dashboard before login), and a remember-me checkbox — that
// would need a real longer session lifetime, a security
// decision that has not been approved, so no decorative
// checkbox that does nothing. Login success gets no toast (landing on the
// dashboard is the confirmation); the password-change toast
// from /change-password shows here because the toast viewport
// lives at the app root in App.tsx.
export function LoginPage() {
  const { t } = useTranslation("auth");
  const { t: tc } = useTranslation("common");
  const { login } = useAuth();
  const navigate = useNavigate();
  const { mode, dark, cycle } = useTheme();
  const [appTitle, setAppTitle] = useState("WireGuard Installer");
  const [appLogoUrl, setAppLogoUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Branding is public (GET /api/branding, no session): the
  // title and logo URL from installer.conf, re-read on every
  // request. A failed fetch keeps the defaults.
  useEffect(() => {
    let alive = true;
    api
      .branding()
      .then((b) => {
        if (!alive) return;
        if (b.app_title) setAppTitle(b.app_title);
        setAppLogoUrl(b.app_logo_url || "");
      })
      .catch(() => {
        // Defaults stay.
      });
    return () => {
      alive = false;
    };
  }, []);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const user = await login(username, password);
      if (isFirstLoginPending(user)) {
        navigate("/change-password", { replace: true });
      } else {
        navigate("/", { replace: true });
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setError(t("login.tooManyAttempts"));
      } else if (err instanceof ApiError && err.status === 502) {
        setError(t("login.backendUnreachable"));
      } else {
        setError(t("login.invalid"));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen w-full bg-white dark:bg-gray-900">
      {/* Form side */}
      <div className="flex w-full flex-col justify-center px-4 py-8 sm:px-6 lg:w-1/2 lg:px-12">
        <div className="mx-auto w-full max-w-sm">
          <div className="mb-6 flex items-center justify-between">
            <AppLogo logoUrl={appLogoUrl} alt={appTitle} />
            <div className="flex items-center gap-1">
              <LanguageSwitcher />
              <Button
                variant="outline"
                size="icon-lg"
                type="button"
                onClick={cycle}
                aria-label={
                  mode === "light" ? tc("switchToDark") : mode === "dark" ? tc("switchToAuto") : tc("switchToLight")
                }
                title={
                  mode === "light" ? tc("switchToDark") : mode === "dark" ? tc("switchToAuto") : tc("switchToLight")
                }
              >
                {dark ? <SunIcon /> : <MoonIcon />}
              </Button>
            </div>
          </div>
          <h1 className="text-title-lg font-semibold text-gray-900 dark:text-white">{t("login.title")}</h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t("login.subtitle")}</p>
          <form onSubmit={onSubmit} className="mt-6 flex flex-col gap-4">
            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <Field>
              <FieldLabel htmlFor="username">{t("login.username")}</FieldLabel>
              <Input id="username" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required />
            </Field>
            <Field>
              <FieldLabel htmlFor="password">{t("login.password")}</FieldLabel>
              <Input
                id="password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </Field>
            <Button type="submit" disabled={busy}>
              {busy ? t("login.submitting") : t("login.submit")}
            </Button>
            <p className="text-center text-sm text-gray-500 dark:text-gray-400">
              <Link to="/forgot-password" className="text-brand-500 hover:underline dark:text-brand-400">
                {t("login.forgotPassword")}
              </Link>
            </p>
            <p className="text-center text-xs text-gray-400">{t("login.noSelfRegistration")}</p>
          </form>
        </div>
      </div>
      {/* Branded panel: dark navy with a grid pattern, like the
          TailAdmin demo. Hidden below lg — on phones only the
          form shows. */}
      <div
        className="relative hidden w-1/2 flex-col items-center justify-center overflow-hidden bg-indigo-950 lg:flex"
        style={{
          backgroundImage:
            "linear-gradient(rgba(255,255,255,0.05) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.05) 1px, transparent 1px)",
          backgroundSize: "56px 56px",
        }}
      >
        <AppLogo logoUrl={appLogoUrl} size="lg" alt={appTitle} />
        <p className="mt-4 text-2xl font-bold text-white">{appTitle}</p>
        <p className="mt-2 max-w-sm px-6 text-center text-sm text-indigo-200">{t("login.tagline")}</p>
      </div>
    </div>
  );
}
