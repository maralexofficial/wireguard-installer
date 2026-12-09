import { useEffect, useState, type ReactNode } from "react";
import { Link, NavLink, Outlet, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { useAuth } from "../lib/auth";
import { can } from "../lib/permissions";
import { api } from "../lib/api";
import { ToastViewport } from "./Toast";
import { LanguageSwitcher } from "./LanguageSwitcher";

const NAV = [
  { to: "/", labelKey: "nav.dashboard", end: true, permission: "dashboard:read" },
  { to: "/clients", labelKey: "nav.clients", end: false, permission: "clients:read" },
  { to: "/server", labelKey: "nav.server", end: false, permission: "server:read" },
  { to: "/users", labelKey: "nav.users", end: false, permission: "users:read" },
  { to: "/settings", labelKey: "nav.settings", end: false, permission: "settings:read" },
  { to: "/account", labelKey: "nav.account", end: false, permission: "account:read" },
];

function useDarkMode() {
  const [dark, setDark] = useState(() => {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem("wg-theme") === "dark";
  });
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    window.localStorage.setItem("wg-theme", dark ? "dark" : "light");
  }, [dark]);
  return { dark, toggle: () => setDark((d) => !d) };
}

// Layout: TailAdmin-style sidebar + header. On phones the sidebar
// is a slide-over drawer (hamburger in the header); on desktop it
// is a fixed sidebar. The main content is a single column that
// never forces horizontal page scrolling — tables scroll inside
// their own container (see DataTable).
//
// The header shows the configured APP_TITLE (from /api/settings,
// re-read on every settings GET) instead of a hardcoded name, so
// renaming the app in Settings takes effect without a rebuild.
// The language switcher lives here so it is reachable from every
// page; the choice persists in localStorage (see lib/i18n.ts).
export function Layout() {
  const { t } = useTranslation("common");
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { dark, toggle } = useDarkMode();
  const [appTitle, setAppTitle] = useState(t("appName"));

  useEffect(() => {
    let alive = true;
    api
      .settings()
      .then((s) => {
        if (alive && s.settings.APP_TITLE) {
          setAppTitle(s.settings.APP_TITLE);
          document.title = s.settings.APP_TITLE;
        }
      })
      .catch(() => {
        // The default title stays; settings are re-read on the
        // Settings page anyway.
      });
    return () => {
      alive = false;
    };
  }, []);

  const visibleNav = NAV.filter((item) => can(user?.role, item.permission));

  const sidebar = (
    <div className="flex h-full flex-col bg-gray-900 text-gray-200 dark:bg-gray-950">
      <div className="flex items-center gap-2 px-5 py-5">
        <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-brand-500 text-lg font-bold text-white">W</span>
        <span className="text-base font-semibold text-white">{appTitle}</span>
      </div>
      <nav className="flex flex-col gap-1 px-3">
        {visibleNav.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.end}
            onClick={() => setDrawerOpen(false)}
            className={({ isActive }) =>
              `rounded-lg px-3 py-2.5 text-sm font-medium ${
                isActive ? "bg-brand-500 text-white" : "text-gray-300 hover:bg-white/10 hover:text-white"
              }`
            }
          >
            {t(item.labelKey)}
          </NavLink>
        ))}
      </nav>
      <div className="mt-auto px-5 py-4 text-xs text-gray-400">
        <p>
          {user?.username} · {user?.role}
        </p>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen">
      {/* Desktop sidebar */}
      <aside className="fixed inset-y-0 left-0 hidden w-60 lg:block">{sidebar}</aside>
      {/* Mobile drawer */}
      {drawerOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <button aria-label={t("closeMenu")} className="absolute inset-0 bg-black/50" onClick={() => setDrawerOpen(false)} />
          <aside className="absolute inset-y-0 left-0 w-64 shadow-theme-xl">{sidebar}</aside>
        </div>
      )}
      <div className="lg:pl-60">
        <header className="sticky top-0 z-30 flex items-center gap-2 border-b border-gray-200 bg-white/90 px-3 py-3 backdrop-blur sm:px-6 dark:border-gray-800 dark:bg-gray-900/90">
          <button
            type="button"
            aria-label={t("openMenu")}
            onClick={() => setDrawerOpen(true)}
            className="rounded-lg p-2 text-gray-600 hover:bg-gray-100 lg:hidden dark:text-gray-300 dark:hover:bg-gray-800"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M4 6h16M4 12h16M4 18h16" />
            </svg>
          </button>
          <Link to="/" className="min-w-0 truncate text-base font-semibold text-gray-900 sm:text-lg dark:text-white">
            {appTitle}
          </Link>
          <div className="ml-auto flex items-center gap-1">
            <LanguageSwitcher />
            <button
              type="button"
              onClick={toggle}
              aria-label={dark ? t("switchToLight") : t("switchToDark")}
              className="rounded-lg p-2 text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800"
            >
              {dark ? "☀" : "☾"}
            </button>
            <button
              type="button"
              onClick={async () => {
                await logout();
                navigate("/login");
              }}
              className="rounded-lg px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800"
            >
              {t("logout")}
            </button>
          </div>
        </header>
        <main className="mx-auto w-full max-w-6xl px-3 py-4 sm:px-6 sm:py-6">
          <Outlet />
        </main>
      </div>
      <ToastViewport />
    </div>
  );
}

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3 sm:mb-6">
      <div>
        <h1 className="text-xl font-semibold text-gray-900 sm:text-2xl dark:text-white">{title}</h1>
        {description && <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}
