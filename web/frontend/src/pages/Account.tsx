import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { api, formatDateTime, ApiError, isValidEmail, isValidUsername, type Account } from "../lib/api";
import { useAuth } from "../lib/auth";
import { changeLanguage } from "../lib/i18n";
import { SUPPORTED_LANGUAGES, languageLabel } from "../lib/languages";
import { resolveLanguage, resolveTheme } from "../lib/preferences";
import { applyThemeMode } from "../lib/theme";
import { PageHeader } from "../components/Layout";
import { Tabs, type TabItem } from "../components/Tabs";
import { usePersistentTab } from "../lib/usePersistentTab";
import { useToast } from "../components/Toast";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { Field, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select";
import { Spinner } from "../components/ui/spinner";

// AccountPage: the logged-in user's OWN account — the only place
// a `user` role can change anything. Username (profile:update),
// display name (profile:update) and e-mail (email:update).
// The backend routes act on the session user only; there is no
// way to address another user's account here.
//
// Tabs (0.2.11, Alex: "Das gehört noch alles zu account aber mit
// tabs!"): Profil | E-Mail | Darstellung — one section at a
// time, same shared Tabs bar as /settings. The sessions list and
// the password change used to live here too; they moved to the
// dedicated /security page (0.2.11) — sessions are security, and
// so is the password change.
type AccountTab = "profile" | "email" | "appearance";

export function AccountPage() {
  const { t } = useTranslation("account");
  const { t: tc, i18n } = useTranslation("common");
  const toast = useToast();
  const { refresh } = useAuth();
  const [account, setAccount] = useState<Account | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [usernameBusy, setUsernameBusy] = useState(false);
  const [profileBusy, setProfileBusy] = useState(false);
  const [emailBusy, setEmailBusy] = useState(false);
  // Own language + theme (0.2.16): stored with the user in
  // users.db, '' = "use the app default" (APP_LANGUAGE /
  // APP_THEME). appLanguage/appTheme are the defaults the
  // selects resolve against — fetched with the account.
  const [language, setLanguage] = useState("");
  const [theme, setTheme] = useState("");
  const [appLanguage, setAppLanguage] = useState("en");
  const [appTheme, setAppTheme] = useState("light");
  const [prefsBusy, setPrefsBusy] = useState(false);
  // The active tab lives in the URL (?tab=, usePersistentTab):
  // a reload keeps the tab, and the ?tab= deep link from the
  // dashboard security alert (/account?tab=email, 0.2.11) keeps
  // working — an unknown tab falls back to the profile tab.
  const [tab, setTab] = usePersistentTab(
    ["profile", "email", "appearance"] as const,
    "profile",
  );

  const ALL_TABS: TabItem[] = [
    { id: "profile", label: t("tabs.profile") },
    { id: "email", label: t("tabs.email") },
    { id: "appearance", label: t("tabs.appearance") },
  ];

  const load = useCallback(async () => {
    try {
      const [a, b] = await Promise.all([api.account(), api.branding()]);
      setAccount(a);
      setUsername(a.username);
      setDisplayName(a.display_name || "");
      setEmail(a.email);
      setLanguage(a.language || "");
      setTheme(a.theme || "");
      setAppLanguage(b.app_language || "en");
      setAppTheme(b.app_theme || "light");
    } catch (e) {
      setError(e instanceof Error ? e.message : t("loadingFailed"));
    }
  }, [t]);

  useEffect(() => {
    load();
  }, [load]);

  // themeLabel: the select trigger text for a theme mode. Same
  // Base UI defect as the role/language selects: a bare
  // SelectValue falls back to the raw value when the popup is
  // closed, so the label is resolved explicitly. '' is the
  // "App-Theme" option (follow the app default).
  function themeLabel(value: string | null | undefined): string {
    if (value === "") return t("appearance.theme.appDefault");
    if (value === "light") return t("appearance.theme.light");
    if (value === "dark") return t("appearance.theme.dark");
    if (value === "auto") return t("appearance.theme.auto");
    return "";
  }

  // languageLabelValue: same pattern for the language select —
  // '' is the "App-Sprache" option (follow the app default).
  function languageLabelValue(value: string | null | undefined): string {
    if (value === "") return t("appearance.language.appDefault");
    return languageLabel(value);
  }

  async function onSaveAppearance(e: FormEvent) {
    e.preventDefault();
    setPrefsBusy(true);
    try {
      const saved = await api.updatePreferences({ language, theme });
      setLanguage(saved.language || "");
      setTheme(saved.theme || "");
      // Apply immediately, resolved against the app defaults:
      // the new language/theme take effect without a reload.
      await changeLanguage(resolveLanguage(saved.language, appLanguage), { persist: false });
      applyThemeMode(resolveTheme(saved.theme, appTheme));
      toast.success(t("appearance.saved"));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : t("appearance.failed"));
    } finally {
      setPrefsBusy(false);
    }
  }

  async function onSaveUsername(e: FormEvent) {
    e.preventDefault();
    const next = username.trim();
    if (!isValidUsername(next)) {
      toast.error(t("username.invalid"));
      return;
    }
    if (next === account?.username) return;
    setUsernameBusy(true);
    try {
      await api.updateUsername(next);
      // The session cookie is re-issued with the new name — the
      // header still shows the old one until the auth state is
      // refreshed, so do that before reloading the account.
      await refresh();
      toast.success(t("username.saved"));
      await load();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : t("username.failed"));
    } finally {
      setUsernameBusy(false);
    }
  }

  async function onSaveProfile(e: FormEvent) {
    e.preventDefault();
    setProfileBusy(true);
    try {
      await api.updateProfile(displayName.trim() === "" ? null : displayName.trim());
      toast.success(t("profile.saved"));
      await load();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : t("profile.failed"));
    } finally {
      setProfileBusy(false);
    }
  }

  async function onSaveEmail(e: FormEvent) {
    e.preventDefault();
    // The e-mail is required and cannot be cleared — only changed
    // to another valid address (the backend rejects an empty one).
    if (!isValidEmail(email.trim())) {
      toast.error(t("email.invalid"));
      return;
    }
    setEmailBusy(true);
    try {
      await api.updateEmail(email.trim());
      toast.success(t("email.saved"));
      await load();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : t("email.failed"));
    } finally {
      setEmailBusy(false);
    }
  }

  if (!account) {
    return (
      <div>
        <PageHeader title={t("title")} description={t("description")} />
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : (
          <div className="flex items-center gap-2 py-12 text-sm text-gray-500">
            <Spinner /> {tc("loading")}
          </div>
        )}
      </div>
    );
  }

  return (
    <div>
      <PageHeader title={t("title")} description={t("description")} />
      <Tabs tabs={ALL_TABS} active={tab} onChange={(id) => setTab(id as AccountTab)} label={t("title")} />
      {tab === "profile" && (
        <Card>
          <CardHeader>
            <CardTitle>{t("profile.title")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              <dt className="text-gray-500">{t("role")}</dt>
              <dd className="font-medium">
                {account.role} — {tc(`roleDescription.${account.role}`, account.role)}
                {account.is_master ? ` · ${t("masterBadge")}` : ""}
              </dd>
              <dt className="text-gray-500">{t("created")}</dt>
              <dd>{formatDateTime(account.created_at, i18n.language)}</dd>
              <dt className="text-gray-500">{t("lastLogin")}</dt>
              <dd>{account.last_login_at ? formatDateTime(account.last_login_at, i18n.language) : tc("never")}</dd>
            </dl>
            <form onSubmit={onSaveUsername} className="flex flex-col gap-4">
              <Field>
                <FieldLabel htmlFor="username">{t("username.label")}</FieldLabel>
                <Input
                  id="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="username"
                  required
                />
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("username.hint")}</p>
              </Field>
              <div>
                <Button type="submit" disabled={usernameBusy}>
                  {usernameBusy ? t("username.saving") : t("username.submit")}
                </Button>
              </div>
            </form>
            <form onSubmit={onSaveProfile} className="flex flex-col gap-4">
              <Field>
                <FieldLabel htmlFor="display-name">{t("profile.displayName")}</FieldLabel>
                <Input
                  id="display-name"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  autoComplete="off"
                  placeholder={t("profile.displayNamePlaceholder")}
                />
              </Field>
              <div>
                <Button type="submit" disabled={profileBusy}>
                  {profileBusy ? t("profile.saving") : t("profile.submit")}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}
      {tab === "email" && (
        <Card>
          <CardHeader>
            <CardTitle>{t("email.title")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <p className="text-sm text-gray-500 dark:text-gray-400">{t("email.description")}</p>
            <form onSubmit={onSaveEmail} className="flex flex-col gap-4">
              <Field>
                <FieldLabel htmlFor="email">{t("email.label")}</FieldLabel>
                <Input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required />
              </Field>
              <div>
                <Button type="submit" disabled={emailBusy}>
                  {emailBusy ? t("email.saving") : t("email.submit")}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}
      {tab === "appearance" && (
        <Card>
          <CardHeader>
            <CardTitle>{t("appearance.title")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <p className="text-sm text-gray-500 dark:text-gray-400">{t("appearance.description")}</p>
            <form onSubmit={onSaveAppearance} className="flex flex-col gap-4">
              <Field>
                <FieldLabel htmlFor="theme">{t("appearance.theme.label")}</FieldLabel>
                <Select value={theme} onValueChange={(v) => setTheme(v ?? "")}>
                  <SelectTrigger id="theme">
                    <SelectValue>{(value: string | null) => themeLabel(value ?? theme)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="">{t("appearance.theme.appDefault")}</SelectItem>
                    <SelectItem value="light">{t("appearance.theme.light")}</SelectItem>
                    <SelectItem value="dark">{t("appearance.theme.dark")}</SelectItem>
                    <SelectItem value="auto">{t("appearance.theme.auto")}</SelectItem>
                  </SelectContent>
                </Select>
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("appearance.theme.hint")}</p>
              </Field>
              <Field>
                <FieldLabel htmlFor="language">{t("appearance.language.label")}</FieldLabel>
                <Select value={language} onValueChange={(v) => setLanguage(v ?? "")}>
                  <SelectTrigger id="language">
                    <SelectValue>{(value: string | null) => languageLabelValue(value ?? language)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="">{t("appearance.language.appDefault")}</SelectItem>
                    {SUPPORTED_LANGUAGES.map((lang) => (
                      <SelectItem key={lang.code} value={lang.code}>
                        {lang.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("appearance.language.hint")}</p>
              </Field>
              <div>
                <Button type="submit" disabled={prefsBusy}>
                  {prefsBusy ? t("appearance.saving") : t("appearance.submit")}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
