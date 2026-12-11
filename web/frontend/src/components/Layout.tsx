import { useCallback, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { Link, NavLink, Outlet, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { useAuth } from "../lib/auth";
import { can } from "../lib/permissions";
import { api, ApiError } from "../lib/api";
import { useToast } from "./Toast";
import { AppLogo } from "./AppLogo";
import { ScrollToTop } from "./ScrollToTop";
import { UserAvatar } from "./UserAvatar";
import { changeLanguage, type LanguageCode } from "../lib/i18n";
import { SUPPORTED_LANGUAGES, languageLabel } from "../lib/languages";
import { resolveLanguage, resolveTheme } from "../lib/preferences";
import { applyThemeMode, type ThemeMode } from "../lib/theme";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/dropdown";
import {
  BoxIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  GearIcon,
  LayoutGridIcon,
  ListIcon,
  LogOutIcon,
  MoonIcon,
  ShieldIcon,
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
      { to: "/audit", labelKey: "nav.audit", end: false, permission: "audit:read", icon: ListIcon },
    ],
  },
  {
    labelKey: "navGroup.account",
    items: [
      { to: "/account", labelKey: "nav.account", end: false, permission: "account:read", icon: UserIcon },
      { to: "/security", labelKey: "nav.security", end: false, permission: "account:read", icon: ShieldIcon },
    ],
  },
];

// Layout: TailAdmin-style sidebar + header. On phones the sidebar
// is a slide-over drawer (hamburger in the header); on desktop it
// is a fixed sidebar. The main content is a single column that
// never forces horizontal page scrolling — tables scroll inside
// their own container (see DataTable).
//
// Standing rule (0.2.18, Alex 2026-12-11: "Dabei dachte ich es
// ist klar das du alles von dem Layout nutzen sollst"): the GUI
// uses the TailAdmin template's layout components as they are —
// the vendored ui/dropdown, ui/select, menu-item utilities and
// icons — no custom lookalikes. The sidebar follows the
// template: light in light mode, grouped nav with section
// labels and icons, pale active state (menu-item utilities
// from index.css). It is intentionally always expanded — the
// template's icon-collapse is not implemented. There are no
// collapsible submenus (no page has children) and no "NEU"
// badges (nothing to badge). The logo is our own shield mark +
// the configurable APP_TITLE (from /api/settings, re-read on
// every settings GET) instead of a hardcoded name, so renaming
// the app in Settings takes effect without a rebuild.
//
// The header holds the hamburger (mobile), the title, the
// theme toggle and the user menu — the TailAdmin header, as
// the template has it. The theme toggle cycles Hell ->
// Dunkel -> Automatisch (same cycle and labels as the login
// page) and saves the SERVER-bound user preference via
// api.updatePreferences, exactly like Account > Darstellung
// (0.2.16 model) — it is a shortcut for the same setting, not
// a second one. The user menu shows name + e-mail, then
// "Profil bearbeiten" (/account?tab=profile),
// "Kontoeinstellungen" (/account), a "Sprache" submenu with
// the three languages as radio items (same server-bound
// preference), and "Abmelden". Deliberately NOT here, and why:
// no notification bell — there is no notification data behind
// it and no notifications system is built in this version;
// no topbar search — there is no search feature behind it;
// no "Support" item — there is no support target. Dead UI
// without a feature behind it stays out (standing rule).
// (0.2.10 moved the toggle + switcher OUT of the topbar —
// Alex: "Topbar ist mir zu voll" — 0.2.18 puts them back on
// Alex's order to use the template layout as-is; the login
// page keeps its own temporary toggles — it has no header.)
export function Layout() {
  const { t } = useTranslation("common");
  const { t: tAuth } = useTranslation("auth");
  const toast = useToast();
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [appTitle, setAppTitle] = useState(t("appName"));
  const [appLogoUrl, setAppLogoUrl] = useState("");
  // Own language/theme for the header controls (0.2.18): the
  // user values from /api/account plus the app defaults from
  // /api/branding, resolved exactly like Account > Darstellung
  // (see lib/preferences.ts). '' = "use the app default".
  const [displayName, setDisplayName] = useState<string | null>(null);
  const [accountEmail, setAccountEmail] = useState("");
  const [userLanguage, setUserLanguage] = useState("");
  const [userTheme, setUserTheme] = useState("");
  const [appLanguage, setAppLanguage] = useState("en");
  const [appTheme, setAppTheme] = useState("light");

  // refreshPrefs: re-read the own preferences (and the display
  // name / e-mail for the user menu) from the server. Returns
  // the fresh values so callers can compute from them — state
  // updates are async, so reading the state right after the
  // refresh would still see the old values. Best effort: a
  // failed fetch returns null and the caller falls back to the
  // current state. Called on mount and whenever the user menu
  // opens, so a change made on the Account page never leaves
  // the header controls stale.
  const refreshPrefs = useCallback(async () => {
    try {
      const [a, b] = await Promise.all([api.account(), api.branding()]);
      setDisplayName(a.display_name);
      setAccountEmail(a.email);
      setUserLanguage(a.language || "");
      setUserTheme(a.theme || "");
      setAppLanguage(b.app_language || "en");
      setAppTheme(b.app_theme || "light");
      return {
        language: a.language || "",
        theme: a.theme || "",
        appLanguage: b.app_language || "en",
        appTheme: b.app_theme || "light",
      };
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    void refreshPrefs();
  }, [refreshPrefs]);

  const resolvedTheme = resolveTheme(userTheme, appTheme);
  const resolvedLanguage = resolveLanguage(userLanguage, appLanguage);
  // `dark` is the actually-applied mode (auto follows the OS):
  // it drives the toggle icon, like the login page does.
  const dark =
    resolvedTheme === "dark" ||
    (resolvedTheme === "auto" &&
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);

  // cycleTheme: Hell -> Dunkel -> Automatisch -> Hell (same
  // cycle and labels as the login page toggle). Saves the new
  // mode as the user's OWN preference — never '' — and applies
  // it immediately, resolved against the app default.
  async function cycleTheme() {
    const fresh = await refreshPrefs();
    const current = resolveTheme(fresh?.theme ?? userTheme, fresh?.appTheme ?? appTheme);
    const next: ThemeMode = current === "light" ? "dark" : current === "dark" ? "auto" : "light";
    try {
      const saved = await api.updatePreferences({ theme: next });
      setUserTheme(saved.theme || "");
      applyThemeMode(resolveTheme(saved.theme, fresh?.appTheme ?? appTheme));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : t("loadingFailed"));
    }
  }

  // changeUserLanguage: save the language as the user's OWN
  // preference and apply it immediately (no reload, no
  // localStorage write — the server is the source of truth,
  // see lib/preferences.ts).
  async function changeUserLanguage(code: LanguageCode) {
    try {
      const saved = await api.updatePreferences({ language: code });
      setUserLanguage(saved.language || "");
      await changeLanguage(resolveLanguage(saved.language, appLanguage), { persist: false });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : t("loadingFailed"));
    }
  }

  useEffect(() => {
    let alive = true;
    api
      .settings()
      .then((s) => {
        if (alive && s.settings.APP_TITLE) {
          setAppTitle(s.settings.APP_TITLE);
          document.title = s.settings.APP_TITLE;
        }
        if (alive) setAppLogoUrl(s.settings.APP_LOGO_URL ?? "");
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
        <AppLogo logoUrl={appLogoUrl} alt={appTitle} />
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
            <button
              type="button"
              aria-label={
                resolvedTheme === "light"
                  ? t("switchToDark")
                  : resolvedTheme === "dark"
                    ? t("switchToAuto")
                    : t("switchToLight")
              }
              title={
                resolvedTheme === "light"
                  ? t("switchToDark")
                  : resolvedTheme === "dark"
                    ? t("switchToAuto")
                    : t("switchToLight")
              }
              onClick={() => void cycleTheme()}
              className="rounded-lg p-2 text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800"
            >
              {dark ? <SunIcon className="size-5" /> : <MoonIcon className="size-5" />}
            </button>
            <DropdownMenu onOpenChange={(open) => { if (open) void refreshPrefs(); }}>
              <DropdownMenuTrigger className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-gray-700 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800">
                <UserAvatar email={accountEmail || user?.email || ""} username={user?.username ?? "?"} />
                <span className="hidden text-sm font-medium sm:block">{displayName || user?.username}</span>
                <ChevronDownIcon className="size-4 text-gray-500 dark:text-gray-400" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" sideOffset={8} className="w-60">
                <div className="px-3 py-2">
                  <span className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                    {displayName || user?.username}
                  </span>
                  <span className="mt-0.5 block text-xs text-gray-500 dark:text-gray-400">
                    {accountEmail || user?.email}
                  </span>
                </div>
                <DropdownMenuSeparator />
                <DropdownMenuItem render={<Link to="/account?tab=profile" />}>
                  <UserCircleIcon className="size-5" />
                  {t("userMenu.editProfile")}
                </DropdownMenuItem>
                <DropdownMenuItem render={<Link to="/account" />}>
                  <GearIcon className="size-5" />
                  {t("userMenu.accountSettings")}
                </DropdownMenuItem>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger showIcon>
                    {t("language")}
                    <span className="text-xs text-gray-500 dark:text-gray-400">
                      {languageLabel(resolvedLanguage)}
                    </span>
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    <DropdownMenuRadioGroup
                      value={resolvedLanguage}
                      onValueChange={(v) => void changeUserLanguage((v ?? resolvedLanguage) as LanguageCode)}
                    >
                      {SUPPORTED_LANGUAGES.map((lang) => (
                        <DropdownMenuRadioItem key={lang.code} value={lang.code}>
                          {lang.label}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSeparator />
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
