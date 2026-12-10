import { Navigate, Route, Routes, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { AuthProvider, useAuth } from "./lib/auth";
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
      <div className="flex min-h-screen items-center justify-center gap-2 text-sm text-gray-500">
        <Spinner /> {t("loading")}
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

export function App() {
  return (
    <ToastProvider>
      <AuthProvider>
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
