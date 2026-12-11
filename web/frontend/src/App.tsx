import { Navigate, Route, Routes, useLocation } from "react-router";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { AuthProvider, useAuth } from "./lib/auth";
import { api } from "./lib/api";
import { changeLanguage } from "./lib/i18n";
import { applyThemeMode, readStoredTheme } from "./lib/theme";
import { readStoredLanguage, resolveLanguage, resolveTheme } from "./lib/preferences";
import { applySpinnerColor } from "./lib/spinnerColor";
import { can } from "./lib/permissions";
import { ToastProvider, ToastViewport } from "./components/Toast";
import { Layout } from "./components/Layout";
import { LoginPage } from "./pages/Login";
import { ChangePasswordPage } from "./pages/ChangePassword";
import { ForgotPasswordPage } from "./pages/ForgotPassword";
import { DashboardPage } from "./pages/Dashboard";
import { ClientsPage } from "./pages/Clients";
import { ClientDetailPage } from "./pages/ClientDetail";
import { ServerPage } from "./pages/Server";
import { SettingsPage } from "./pages/Settings";
import { UsersPage } from "./pages/Users";
import { AccountPage } from "./pages/Account";
import { SecurityPage } from "./pages/Security";
import { AuditPage } from "./pages/Audit";
import { Spinner } from "./components/ui/spinner";
import type { ReactNode } from "react";

// RequireAuth: no session -> /login. There is NO first-login
// force anymore (Alex, 2026-12-10): a user with the initial
// password and/or the placeholder e-mail logs in normally and
// reaches every page. The old forced redirect to
// /change-password (plus the server-side gate) was removed in
// 0.2.11; the dashboard shows a dismissible warning alert
// instead while the initial password and/or the placeholder
// e-mail are still active.
function RequireAuth({ children }: { children: ReactNode }) {
  const { t } = useTranslation("common");
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Spinner size="lg" label={t("loadingApp")} />
      </div>
    );
  }
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  return <>{children}</>;
}

// RequirePermission: the route exists for every logged-in user,
// but a role without the permission gets a translated 403 view
// instead of the page — the sidebar never links here for them,
// and Express + the agent enforce the same permission
// server-side, so this is UX only, never security.
function RequirePermission({ permission, children }: { permission: string; children: ReactNode }) {
  const { t } = useTranslation("common");
  const { user } = useAuth();
  if (!can(user?.role, permission)) {
    return (
      <div className="py-12 text-center">
        <h1 className="text-xl font-semibold text-gray-900 dark:text-white">{t("forbidden.title")}</h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t("forbidden.description")}</p>
      </div>
    );
  }
  return <>{children}</>;
}

// PreferencesApplier (0.2.16): applies the logged-in user's
// stored language/theme, once the auth state is known. It
// renders nothing.
//
// Resolution (see lib/preferences.ts): user value wins, else
// the app default (APP_LANGUAGE / APP_THEME from /api/branding),
// else en / light. The pre-login pages are NOT handled here —
// Login / ForgotPassword apply the app defaults from their own
// branding fetch, so this effect only runs while a user is
// logged in.
//
// One-time adoption: a user who stored wg-lang / wg-theme in
// the browser under an older version (when both lived only in
// localStorage) and has no server value yet gets that local
// value adopted into their user record — exactly once per
// login, and only when the server value is empty. An existing
// server value is NEVER overwritten with a local one, and the
// resolved values are never mirrored back into localStorage:
// mirroring would re-adopt on the next login and silently turn
// "follow the app default" into a frozen personal value.
function PreferencesApplier() {
  const { user, loading } = useAuth();
  const adoptedFor = useRef<string | null>(null);
  const themeCleanup = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (loading || !user) return;
    let alive = true;
    void (async () => {
      try {
        const [account, branding] = await Promise.all([api.account(), api.branding()]);
        if (!alive) return;
        let language = account.language || "";
        let theme = account.theme || "";
        // One-time adoption (see the comment above). The guard
        // is only marked AFTER the attempt: a failed adoption
        // retries on the next run, a successful one finds the
        // server value set and becomes a no-op.
        if (adoptedFor.current !== account.username) {
          const adopt: { language?: string; theme?: string } = {};
          if (!language) {
            const stored = readStoredLanguage();
            if (stored) adopt.language = stored;
          }
          if (!theme) {
            const stored = readStoredTheme();
            if (stored) adopt.theme = stored;
          }
          if (Object.keys(adopt).length > 0) {
            try {
              const saved = await api.updatePreferences(adopt);
              if (!alive) return;
              language = saved.language || "";
              theme = saved.theme || "";
            } catch {
              // Adoption is best effort: the stored local value
              // is still applied for this session below, and the
              // next run retries the adoption.
              if (adopt.language) language = adopt.language;
              if (adopt.theme) theme = adopt.theme;
            }
          }
          adoptedFor.current = account.username;
        }
        applySpinnerColor(branding.spinner_color);
        await changeLanguage(resolveLanguage(language, branding.app_language), { persist: false });
        themeCleanup.current?.();
        themeCleanup.current = applyThemeMode(resolveTheme(theme, branding.app_theme));
      } catch {
        // Preferences are best effort: a failed fetch must never
        // block the app — the page stays in the default language
        // and theme until the next navigation.
      }
    })();
    return () => {
      alive = false;
    };
  }, [user, loading]);

  useEffect(() => () => themeCleanup.current?.(), []);

  return null;
}

export function App() {
  return (
    <ToastProvider>
      <AuthProvider>
        <PreferencesApplier />
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route
            path="/change-password"
            element={
              <RequireAuth>
                <ChangePasswordPage />
              </RequireAuth>
            }
          />
          <Route
            element={
              <RequireAuth>
                <Layout />
              </RequireAuth>
            }
          >
            <Route
              path="/"
              element={
                <RequirePermission permission="dashboard:read">
                  <DashboardPage />
                </RequirePermission>
              }
            />
            <Route
              path="/clients"
              element={
                <RequirePermission permission="clients:read">
                  <ClientsPage />
                </RequirePermission>
              }
            />
            <Route
              path="/clients/:name"
              element={
                <RequirePermission permission="clients:read">
                  <ClientDetailPage />
                </RequirePermission>
              }
            />
            <Route
              path="/server"
              element={
                <RequirePermission permission="server:read">
                  <ServerPage />
                </RequirePermission>
              }
            />
            <Route
              path="/settings"
              element={
                <RequirePermission permission="settings:read">
                  <SettingsPage />
                </RequirePermission>
              }
            />
            <Route
              path="/users"
              element={
                <RequirePermission permission="users:read">
                  <UsersPage />
                </RequirePermission>
              }
            />
            <Route
              path="/account"
              element={
                <RequirePermission permission="account:read">
                  <AccountPage />
                </RequirePermission>
              }
            />
            <Route
              path="/security"
              element={
                <RequirePermission permission="account:read">
                  <SecurityPage />
                </RequirePermission>
              }
            />
            <Route
              path="/audit"
              element={
                <RequirePermission permission="audit:read">
                  <AuditPage />
                </RequirePermission>
              }
            />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </AuthProvider>
      {/* The toast viewport lives here, at the app root — not in
          Layout — so toasts are visible on EVERY page, including
          /login and /forgot-password, which sit outside Layout.
          Layout must not render a second viewport. That is how
          the "password changed, please log in again" toast
          survives the redirect to /login after a password change.
          Login success deliberately gets no toast: landing on the
          dashboard is the confirmation. */}
      <ToastViewport />
    </ToastProvider>
  );
}
