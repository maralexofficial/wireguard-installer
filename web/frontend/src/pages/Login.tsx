import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { useAuth } from "../lib/auth";
import { api, ApiError } from "../lib/api";
import { changeLanguage } from "../lib/i18n";
import { resolveLanguage, resolveTheme } from "../lib/preferences";
import { applySpinnerColor } from "../lib/spinnerColor";
import { useTheme } from "../lib/theme";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Field, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Spinner } from "../components/ui/spinner";
import { LanguageSwitcher } from "../components/LanguageSwitcher";
import { AppLogo } from "../components/AppLogo";
import { TwoFactorSetup } from "../components/TwoFactorSetup";
import { MoonIcon, SunIcon } from "../icons";

// LoginPage: TailAdmin-style split sign-in (0.2.6). The form
// sits on the left on a plain background — no card — and the
// right half is a dark-navy branded panel with a grid pattern,
// the app logo, the app title and a tagline. Below the lg
// breakpoint the panel is hidden and only the form shows.
// The form side follows the app default theme (APP_THEME,
// same temporary local toggle as before — the choice never
// persists); the branded panel stays dark navy in both modes,
// like the demo.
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
  const { login, completeTwoFaLogin, completeTwoFaSetup } = useAuth();
  const navigate = useNavigate();
  const { mode, dark, cycle, setMode } = useTheme();
  const [appTitle, setAppTitle] = useState("WireGuard Installer");
  const [appLogoUrl, setAppLogoUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Two-factor login (0.2.13): after the password step the agent
  // may answer with a pending token instead of a session. Then
  // the user either enters a TOTP/backup code (twofa) or, when
  // the policy requires 2FA and none is set up, completes the
  // forced setup (setup) — the login only counts once that step
  // succeeds. The pending token is kept in state only.
  const [step, setStep] = useState<"credentials" | "twofa" | "setup">("credentials");
  const [pendingToken, setPendingToken] = useState<string | null>(null);
  const [twofaCode, setTwofaCode] = useState("");

  // The forced setup at login needs a stable start callback —
  // the wizard calls start() in an effect, so a new function
  // identity on every render would restart the setup.
  const startPendingSetup = useCallback(
    () => (pendingToken ? api.twofaSetupStartPending(pendingToken) : Promise.reject(new Error("no pending token"))),
    [pendingToken],
  );
  const confirmPendingSetup = useCallback(
    (code: string) => (pendingToken ? completeTwoFaSetup(pendingToken, code) : Promise.reject(new Error("no pending token"))),
    [pendingToken, completeTwoFaSetup],
  );

  // Branding is public (GET /api/branding, no session): the
  // title and logo URL from installer.conf, re-read on every
  // request. A failed fetch keeps the defaults. The branding
  // also carries the app defaults for language + theme
  // (0.2.16): before login the page renders in the APP default
  // — localStorage is NOT the pre-login fallback anymore. Both
  // are applied without persisting: the language switcher and
  // the theme toggle on this page are temporary (persist={false}
  // / local state only) and never become the user's stored
  // language/theme.
  useEffect(() => {
    let alive = true;
    api
      .branding()
      .then((b) => {
        if (!alive) return;
        if (b.app_title) setAppTitle(b.app_title);
        setAppLogoUrl(b.app_logo_url || "");
        applySpinnerColor(b.spinner_color);
        void changeLanguage(resolveLanguage("", b.app_language), { persist: false });
        setMode(resolveTheme("", b.app_theme));
      })
      .catch(() => {
        // Defaults stay.
      });
    return () => {
      alive = false;
    };
  }, [setMode]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const result = await login(username, password);
      // A full login sets the user and lands on the dashboard. A
      // pending answer switches to the second step instead — no
      // session exists yet.
      if ("user_id" in result) {
        navigate("/", { replace: true });
      } else if (result.twofa_required) {
        setPendingToken(result.pending_token);
        setStep("twofa");
      } else if (result.twofa_setup_required) {
        setPendingToken(result.pending_token);
        setStep("setup");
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

  // Second login step (0.2.13): the TOTP code (or a backup code)
  // for the pending login. On success the user is set and the
  // app lands on the dashboard.
  async function onTwoFaSubmit(e: FormEvent) {
    e.preventDefault();
    if (!pendingToken) return;
    setError(null);
    setBusy(true);
    try {
      await completeTwoFaLogin(pendingToken, twofaCode.trim());
      navigate("/", { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setError(t("login.tooManyAttempts"));
      } else {
        setError(t("login.twoFactorInvalid"));
      }
    } finally {
      setBusy(false);
    }
  }

  function backToCredentials() {
    setPendingToken(null);
    setTwofaCode("");
    setStep("credentials");
    setError(null);
  }

  return (
    <div className="flex min-h-screen w-full bg-white dark:bg-gray-900">
      {/* Form side */}
      <div className="flex w-full flex-col justify-center px-4 py-8 sm:px-6 lg:w-1/2 lg:px-12">
        <div className="mx-auto w-full max-w-sm">
          <div className="mb-6 flex items-center justify-between">
            <AppLogo logoUrl={appLogoUrl} alt={appTitle} />
            <div className="flex items-center gap-1">
              <LanguageSwitcher persist={false} />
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
          <h1 className="text-title-lg font-semibold text-gray-900 dark:text-white">
            {step === "twofa" ? t("login.twoFactorTitle") : step === "setup" ? t("login.twoFactorSetupTitle") : t("login.title")}
          </h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            {step === "twofa"
              ? t("login.twoFactorDescription")
              : step === "setup"
                ? t("login.twoFactorSetupDescription")
                : t("login.subtitle")}
          </p>

          {/* Forced 2FA setup at login (0.2.13): the policy
              requires 2FA and this user has none. The wizard
              confirms the setup AND completes the login — the
              auth provider sets the user and the app lands on
              the dashboard. Cancelling goes back to the
              credentials step (the pending login expires). */}
          {step === "setup" && (
            <div className="mt-6">
              <TwoFactorSetup
                start={startPendingSetup}
                confirm={confirmPendingSetup}
                onDone={() => navigate("/", { replace: true })}
                onCancel={backToCredentials}
              />
            </div>
          )}

          {/* Second login step (0.2.13): TOTP code (6 digits) or
              a backup code (8 digits) for the pending login. */}
          {step === "twofa" && (
            <form onSubmit={onTwoFaSubmit} className="mt-6 flex flex-col gap-4">
              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              <Field>
                <FieldLabel htmlFor="twofa-code">{t("login.twoFactorCode")}</FieldLabel>
                <Input
                  id="twofa-code"
                  type="text"
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  value={twofaCode}
                  onChange={(e) => setTwofaCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 8))}
                  placeholder="123456"
                  required
                />
              </Field>
              <Button type="submit" disabled={busy || (twofaCode.length !== 6 && twofaCode.length !== 8)}>
                {busy ? t("login.twoFactorSubmitting") : t("login.twoFactorSubmit")}
              </Button>
              <Button type="button" variant="outline" onClick={backToCredentials}>
                {t("login.back")}
              </Button>
            </form>
          )}

          {step === "credentials" && (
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
                {busy && <Spinner size="sm" />}
                {busy ? t("login.submitting") : t("login.submit")}
              </Button>
              <p className="text-center text-sm text-gray-500 dark:text-gray-400">
                <Link to="/forgot-password" className="text-brand-500 hover:underline dark:text-brand-400">
                  {t("login.forgotPassword")}
                </Link>
              </p>
            </form>
          )}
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
