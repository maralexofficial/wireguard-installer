import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { Link, NavLink, Outlet, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { useAuth } from "../lib/auth";
import { can } from "../lib/permissions";
import { api } from "../lib/api";
import { useToast } from "./Toast";
import { LanguageSwitcher } from "./LanguageSwitcher";
import { ScrollToTop } from "./ScrollToTop";
import { UserAvatar } from "./UserAvatar";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown";
import {
  BoxIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  GearIcon,
  LayoutGridIcon,
  LogOutIcon,
  MoonIcon,
  SunIcon,
  UserCircleIcon,
  UserIcon,
  UsersIcon,
  type IconProps,
} from "../icons";

type NavItem = {
  to: string;
  labelKey: string;
  end: boolean;
  permission: string;
  icon: ComponentType<IconProps>;
};

const NAV_GROUPS: { labelKey: string; items: NavItem[] }[] = [
  {
    labelKey: "navGroup.menu",
    items: [
      { to: "/", labelKey: "nav.dashboard", end: true, permission: "dashboard:read", icon: LayoutGridIcon },
      { to: "/clients", labelKey: "nav.clients", end: false, permission: "clients:read", icon: UsersIcon },
      { to: "/server", labelKey: "nav.server", end: false, permission: "server:read", icon: BoxIcon },
    ],
  },
  {
    labelKey: "navGroup.admin",
    items: [
      { to: "/users", labelKey: "nav.users", end: false, permission: "users:read", icon: UserCircleIcon },
      { to: "/settings", labelKey: "nav.settings", end: false, permission: "settings:read", icon: GearIcon },
    ],
  },
  {
    labelKey: "navGroup.account",
    items: [{ to: "/account", labelKey: "nav.account", end: false, permission: "account:read", icon: UserIcon }],
  },
];

type ThemeMode = "light" | "dark" | "auto";

function applyTheme(dark: boolean) {
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.setAttribute("data-color-scheme", dark ? "dark" : "light");
}

// Theme: light / dark / auto. "auto" follows the operating system's
// prefers-color-scheme and listens for changes. The choice persists
// in localStorage under "wg-theme" (kept from the earlier
// light/dark-only toggle, so existing stored values still work).
// The resolved theme drives the `.dark` class and the
// `data-color-scheme` attribute, like TailAdmin's ThemeProvider.
function useTheme() {
  const [mode, setMode] = useState<ThemeMode>(() => {
    if (typeof window === "undefined") return "light";
    const saved = window.localStorage.getItem("wg-theme");
    return saved === "dark" || saved === "light" || saved === "auto" ? saved : "light";
  });
  const [dark, setDark] = useState(false);

  useEffect(() => {
    window.localStorage.setItem("wg-theme", mode);
    if (mode !== "auto") {
      const isDark = mode === "dark";
      setDark(isDark);
      applyTheme(isDark);
      return;
    }
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = () => {
      setDark(mediaQuery.matches);
      applyTheme(mediaQuery.matches);
    };
    handleChange();
    mediaQuery.addEventListener("change", handleChange);
    return () => {
      mediaQuery.removeEventListener("change", handleChange);
    };
  }, [mode]);

  // The header button cycles light -> dark -> auto.
  const cycle = () => setMode((m) => (m === "light" ? "dark" : m === "dark" ? "auto" : "light"));
  return { mode, dark, cycle };
}

// Layout: TailAdmin-style sidebar + header. On phones the sidebar
// is a slide-over drawer (hamburger in the header); on desktop it
// is a fixed sidebar. The main content is a single column that
// never forces horizontal page scrolling — tables scroll inside
// their own container (see DataTable).
//
// The sidebar follows the TailAdmin template: light in light mode,
// grouped nav with icons, pale active state (menu-item utilities
// from index.css). It is intentionally always expanded — the
// template's icon-collapse is not implemented. The logo is our own
// "W" mark + the configurable APP_TITLE (from /api/settings,
// re-read on every settings GET) instead of a hardcoded name, so
// renaming the app in Settings takes effect without a rebuild.
// The language switcher lives here so it is reachable from every
// page; the choice persists in localStorage (see lib/i18n.ts).
export function Layout() {
  const { t } = useTranslation("common");
  const { t: tAuth } = useTranslation("auth");
  const toast = useToast();
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { mode, dark, cycle } = useTheme();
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

  async function handleLogout() {
    await logout();
    // The toast survives the redirect: the viewport lives at the
    // app root in App.tsx, so it shows on /login too.
    toast.success(tAuth("logout.success"));
    navigate("/login");
  }

  const sidebar = (
    <div className="flex h-full flex-col border-e border-gray-200 bg-white text-gray-900 dark:border-gray-800 dark:bg-gray-900">
      <div className="flex items-center gap-2 px-5 pt-5 pb-8">
        <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-brand-500 text-lg font-bold text-white">W</span>
        <span className="text-base font-semibold text-gray-900 dark:text-white">{appTitle}</span>
      </div>
      <nav className="custom-scrollbar flex-1 overflow-y-auto px-3">
        {NAV_GROUPS.map((group) => {
          const items = group.items.filter((item) => can(user?.role, item.permission));
          if (items.length === 0) return null;
          return (
            <div key={group.labelKey} className="mb-4">
              <p className="mb-2 px-3 text-xs leading-5 font-medium text-gray-400 uppercase">{t(group.labelKey)}</p>
              <div className="flex flex-col gap-1">
                {items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      end={item.end}
                      onClick={() => setDrawerOpen(false)}
                      className={({ isActive }) =>
                        `menu-item group ${isActive ? "menu-item-active" : "menu-item-inactive"}`
                      }
                    >
                      {({ isActive }) => (
                        <>
                          <span className={`menu-item-icon ${isActive ? "menu-item-icon-active" : "menu-item-icon-inactive"}`}>
                            <Icon className="size-6" />
                          </span>
                          <span>{t(item.labelKey)}</span>
                        </>
                      )}
                    </NavLink>
                  );
                })}
              </div>
            </div>
          );
        })}
      </nav>
      <div className="mt-auto border-t border-gray-200 px-5 py-4 text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
        <p>
          {user?.username} · {user?.role}
        </p>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen">
      <ScrollToTop />
      {/* Desktop sidebar */}
      <aside className="fixed inset-y-0 left-0 hidden w-72.5 xl:block">{sidebar}</aside>
      {/* Mobile drawer */}
      {drawerOpen && (
        <div className="fixed inset-0 z-40 xl:hidden">
          <button aria-label={t("closeMenu")} className="absolute inset-0 bg-black/50" onClick={() => setDrawerOpen(false)} />
          <aside className="absolute inset-y-0 left-0 w-72.5 shadow-theme-xl">{sidebar}</aside>
        </div>
      )}
      <div className="xl:pl-72.5">
        <header className="sticky top-0 z-50 flex items-center gap-2 bg-white px-3 py-3 sm:px-6 xl:border-b xl:border-gray-200 dark:bg-gray-900 dark:xl:border-gray-800">
          <button
            type="button"
            aria-label={t("openMenu")}
            onClick={() => setDrawerOpen(true)}
            className="rounded-lg p-2 text-gray-600 hover:bg-gray-100 xl:hidden dark:text-gray-300 dark:hover:bg-gray-800"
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
            <Button
              variant="outline"
              size="icon-lg"
              type="button"
              onClick={cycle}
              aria-label={
                mode === "light" ? t("switchToDark") : mode === "dark" ? t("switchToAuto") : t("switchToLight")
              }
              title={
                mode === "light" ? t("switchToDark") : mode === "dark" ? t("switchToAuto") : t("switchToLight")
              }
            >
              {dark ? <SunIcon /> : <MoonIcon />}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-gray-700 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800">
                <UserAvatar email={user?.email ?? ""} username={user?.username ?? "?"} />
                <span className="hidden text-sm font-medium sm:block">{user?.username}</span>
                <ChevronDownIcon className="size-4 text-gray-500 dark:text-gray-400" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" sideOffset={8} className="w-60">
                <div className="px-3 py-2">
                  <span className="block text-sm font-medium text-gray-700 dark:text-gray-300">{user?.username}</span>
                  <span className="mt-0.5 block text-xs text-gray-500 dark:text-gray-400">{user?.role}</span>
                </div>
                <DropdownMenuSeparator />
                <DropdownMenuItem render={<Link to="/account" />}>
                  <UserCircleIcon className="size-5" />
                  {t("nav.account")}
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" onClick={() => void handleLogout()}>
                  <LogOutIcon className="size-5" />
                  {t("logout")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>
        <main className="mx-auto w-full max-w-(--breakpoint-2xl) p-4 md:p-6">
          <Outlet />
        </main>
      </div>
      {/* No ToastViewport here: it lives once at the app root in
          App.tsx, so toasts also show on /login (see the
          password-change redirect). */}
    </div>
  );
}

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  const { t } = useTranslation("common");
  return (
    <div className="mb-4 sm:mb-6">
      <nav aria-label="Breadcrumb" className="mb-3 flex items-center gap-1.5 text-sm text-gray-500 dark:text-gray-400">
        <Link to="/" className="hover:text-gray-700 dark:hover:text-gray-300">
          {t("home")}
        </Link>
        <ChevronRightIcon className="size-4 text-gray-400" />
        <span aria-current="page" className="font-medium text-gray-700 dark:text-gray-300">
          {title}
        </span>
      </nav>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-title-lg font-semibold text-gray-900 dark:text-white">{title}</h1>
          {description && <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
    </div>
  );
}
