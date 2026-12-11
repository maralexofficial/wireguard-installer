import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { api, ApiError, type Settings, type SettingsUpdateResult } from "../lib/api";
import { useAuth } from "../lib/auth";
import { can } from "../lib/permissions";
import { PageHeader } from "../components/Layout";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Tabs } from "../components/Tabs";
import { usePersistentTab } from "../lib/usePersistentTab";
import { AppLogo } from "../components/AppLogo";
import { useToast } from "../components/Toast";
import { SUPPORTED_LANGUAGES, languageLabel } from "../lib/languages";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { Field, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select";
import { Spinner } from "../components/ui/spinner";
import { SPINNER_COLORS, applySpinnerColor, resolveSpinnerColor } from "../lib/spinnerColor";

// Settings that the GUI may change (superadmin only). Everything
// else on this page is read-only: AGENT_BIND stays localhost, and
// BASE moves data, so it is a server-side operation, never a
// silent GUI edit. See agent/lib/settings.js for the same list
// and the validation rules.
const EDITABLE_KEYS = [
  "APP_TITLE",
  "APP_URL",
  "APP_LOGO_URL",
  "APP_LANGUAGE",
  "APP_THEME",
  "SPINNER_COLOR",
  "TRUST_PROXY",
  "IP_FORWARDING",
  "ENDPOINT",
  "CLIENT_DNS",
  "GUI_BIND",
  "GUI_PORT",
  "AGENT_PORT",
] as const;

const YES_NO_KEYS = new Set(["TRUST_PROXY", "IP_FORWARDING"]);

// SMTP settings (e-mail for password resets + test e-mails).
// They are saved through the same settings API as the keys above
// (SMTP_HOST empty = e-mail sending disabled); the PASSWORD is not
// a setting — it lives in <base>/smtp-password and is set through
// POST /api/settings/smtp-password. All SMTP changes take effect
// immediately, no restart: the agent re-reads them on every send.
const SMTP_KEYS = ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_FROM", "SMTP_SECURE"] as const;

type SmtpSecure = "none" | "starttls" | "tls";

// Two-factor policy (0.2.13): TWOFA_POLICY is the mode
// (optional | required-all | required-roles), TWOFA_REQUIRED_ROLES
// the comma-separated roles for the required-roles mode. Both are
// saved through the same settings API as the keys above; they take
// effect immediately (the agent re-reads them on every login),
// no restart.
const TWOFA_KEYS = ["TWOFA_POLICY", "TWOFA_REQUIRED_ROLES"] as const;
const TWOFA_ROLES = ["superadmin", "developer", "manager", "user"];

// SettingsPage: the GUI alternative to editing installer.conf.
// Save goes Express -> agent (Dual-Check, settings:write): the
// agent validates every value, writes installer.conf atomically
// (backup first), applies IP forwarding live, and reports what
// needs a restart. The restart is a separate, confirmed action —
// never automatic — because it drops the GUI and the agent.
export function SettingsPage() {
  const { t } = useTranslation("settings");
  const { t: tc } = useTranslation("common");
  const { user } = useAuth();
  const toast = useToast();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [smtpForm, setSmtpForm] = useState<Record<string, string>>({});
  const [smtpPassword, setSmtpPassword] = useState("");
  const [smtpPasswordSet, setSmtpPasswordSet] = useState(false);
  const [smtpPasswordBusy, setSmtpPasswordBusy] = useState(false);
  const [twofaForm, setTwofaForm] = useState<Record<string, string>>({});
  const [clearPwOpen, setClearPwOpen] = useState(false);
  const [clearPwBusy, setClearPwBusy] = useState(false);
  const [testEmailOpen, setTestEmailOpen] = useState(false);
  const [testEmailBusy, setTestEmailBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveResult, setSaveResult] = useState<SettingsUpdateResult | null>(null);
  const [restartOpen, setRestartOpen] = useState(false);
  const [restartBusy, setRestartBusy] = useState(false);

  const canEdit = can(user?.role, "settings:write");

  // Tabs: one settings section at a time (0.2.6). The page was
  // five cards at once, every field with its hint paragraph, and
  // felt overloaded. The E-Mail and Security tabs only exist for
  // superadmins (settings:write); everyone else never sees them.
  // The Overview tab is gone (0.2.8): its read-only config duplicated the Server page Details card, so
  // its three unique rows (agent bind address, GUI enabled, agent
  // version) moved there — the rest is not repeated anywhere.
  type SettingsTab = "general" | "network" | "server" | "smtp" | "appearance" | "security";
  const ALL_TABS: { id: SettingsTab; label: string }[] = [
    { id: "general", label: t("tabs.general") },
    { id: "network", label: t("tabs.network") },
    { id: "server", label: t("tabs.server") },
    { id: "smtp", label: t("tabs.smtp") },
    { id: "appearance", label: t("tabs.appearance") },
    { id: "security", label: t("tabs.security") },
  ];
  // The E-Mail and Security tabs only exist for superadmins
  // (settings:write); everyone else never sees them.
  const visibleTabs = ALL_TABS.filter((entry) => entry.id === "general" || entry.id === "network" || entry.id === "server" || entry.id === "appearance" || canEdit);
  // The active tab lives in the URL (?tab=, usePersistentTab):
  // a reload keeps the tab, and a tab the user cannot see (e.g.
  // ?tab=security without settings:write) falls back to the
  // default tab instead of a blank page.
  const [activeTab, setTab] = usePersistentTab(
    visibleTabs.map((entry) => entry.id),
    "general",
  );

  const load = useCallback(async () => {
    try {
      const data = await api.settings();
      setSettings(data);
      const next: Record<string, string> = {};
      for (const key of EDITABLE_KEYS) next[key] = data.settings[key] ?? "";
      setForm(next);
      const smtpNext: Record<string, string> = {};
      for (const key of SMTP_KEYS) smtpNext[key] = data.settings[key] ?? "";
      setSmtpForm(smtpNext);
      const twofaNext: Record<string, string> = {};
      for (const key of TWOFA_KEYS) twofaNext[key] = data.settings[key] ?? "";
      setTwofaForm(twofaNext);
      setSmtpPasswordSet(data.smtp.password_set);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("loadingFailed"));
    }
  }, [t]);

  useEffect(() => {
    load();
  }, [load]);

  function setField(key: string, value: string) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function setSmtpField(key: string, value: string) {
    setSmtpForm((current) => ({ ...current, [key]: value }));
  }

  function setTwofaField(key: string, value: string) {
    setTwofaForm((current) => ({ ...current, [key]: value }));
  }

  // Toggle one role in the TWOFA_REQUIRED_ROLES comma list. Roles
  // the GUI does not know (custom roles) are preserved as-is on
  // round-trip — the checkboxes only add or remove their own role.
  function toggleTwofaRole(role: string) {
    const current = (twofaForm.TWOFA_REQUIRED_ROLES ?? "")
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean);
    const next = current.includes(role) ? current.filter((r) => r !== role) : [...current, role];
    setTwofaField("TWOFA_REQUIRED_ROLES", next.join(","));
  }

  async function onSave(e: FormEvent) {
    e.preventDefault();
    if (!settings) return;
    setSaveError(null);
    setSaveResult(null);
    const changes: Record<string, string> = {};
    for (const key of EDITABLE_KEYS) {
      if (form[key] !== (settings.settings[key] ?? "")) changes[key] = form[key];
    }
    for (const key of SMTP_KEYS) {
      if (smtpForm[key] !== (settings.settings[key] ?? "")) changes[key] = smtpForm[key];
    }
    for (const key of TWOFA_KEYS) {
      if (twofaForm[key] !== (settings.settings[key] ?? "")) changes[key] = twofaForm[key];
    }
    if (Object.keys(changes).length === 0) {
      toast.success(t("noChanges"));
      return;
    }
    setSaveBusy(true);
    try {
      const result = await api.updateSettings(changes);
      // Spinner color applies immediately, no reload (0.2.21).
      if (changes.SPINNER_COLOR) applySpinnerColor(changes.SPINNER_COLOR);
      setSaveResult(result);
      toast.success(t("saved"));
      await load();
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : t("saveFailed"));
    } finally {
      setSaveBusy(false);
    }
  }

  async function onRestart() {
    setRestartBusy(true);
    try {
      await api.restartServices();
      toast.success(t("restartScheduled"));
      setRestartOpen(false);
      setSaveResult(null);
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : t("restartFailed"));
    } finally {
      setRestartBusy(false);
    }
  }

  // The SMTP password is stored separately from the settings
  // (never in installer.conf, never returned by any API) — saving
  // it is its own call, not part of the settings save above. The
  // field is write-only: after saving it is cleared, and the page
  // only ever shows whether a password is stored, never the value.
  async function onSaveSmtpPassword() {
    if (!smtpPassword) return;
    setSmtpPasswordBusy(true);
    try {
      const result = await api.setSmtpPassword(smtpPassword);
      setSmtpPasswordSet(result.password_set);
      setSmtpPassword("");
      toast.success(t("smtp.passwordSaved"));
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : t("smtp.passwordSaveFailed"));
    } finally {
      setSmtpPasswordBusy(false);
    }
  }

  async function onClearSmtpPassword() {
    setClearPwBusy(true);
    try {
      const result = await api.setSmtpPassword("");
      setSmtpPasswordSet(result.password_set);
      setSmtpPassword("");
      setClearPwOpen(false);
      toast.success(t("smtp.passwordCleared"));
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : t("smtp.passwordSaveFailed"));
    } finally {
      setClearPwBusy(false);
    }
  }

  async function onTestEmail() {
    setTestEmailBusy(true);
    try {
      const result = await api.sendTestEmail();
      toast.success(t("smtp.testEmailSent", { to: result.to }));
      setTestEmailOpen(false);
    } catch (e) {
      // The real server error (e.g. connection refused, auth
      // failed) is the diagnosis — show it as-is, no generic text.
      toast.error(e instanceof ApiError ? e.message : t("smtp.testEmailFailed"));
    } finally {
      setTestEmailBusy(false);
    }
  }

  const restartNeeded = saveResult
    ? saveResult.restart_required.gui || saveResult.restart_required.agent || saveResult.restart_required.interface
    : false;

  function textField(key: string, label: string, hint: string, inputMode?: "text" | "url") {
    return (
      <Field>
        <FieldLabel htmlFor={`setting-${key}`}>{label}</FieldLabel>
        <Input
          id={`setting-${key}`}
          value={form[key] ?? ""}
          onChange={(e) => setField(key, e.target.value)}
          autoComplete="off"
          inputMode={inputMode === "url" ? "url" : undefined}
          disabled={!canEdit}
        />
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{hint}</p>
      </Field>
    );
  }

  // yesNoLabel: the trigger text for a yes/no select (0.2.15).
  // A bare <SelectValue /> shows the raw stored value ("yes" /
  // "no") — the same render-function form the language switcher,
  // theme, SMTP and policy selects use is needed here to show
  // the readable label.
  function yesNoLabel(value: string | null | undefined): string {
    return value === "yes" ? t("on") : t("off");
  }

  function yesNoField(key: string, label: string, hint: string) {
    return (
      <Field>
        <FieldLabel htmlFor={`setting-${key}`}>{label}</FieldLabel>
        <Select value={form[key] ?? "no"} onValueChange={(v) => setField(key, v ?? "no")} disabled={!canEdit}>
          <SelectTrigger id={`setting-${key}`}>
            <SelectValue>
              {(value: string | null) => yesNoLabel(value ?? form[key] ?? "no")}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="yes">{t("on")}</SelectItem>
            <SelectItem value="no">{t("off")}</SelectItem>
          </SelectContent>
        </Select>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{hint}</p>
      </Field>
    );
  }

  function smtpTextField(key: string, label: string, hint: string, type: "text" | "email" = "text") {
    return (
      <Field>
        <FieldLabel htmlFor={`smtp-${key}`}>{label}</FieldLabel>
        <Input
          id={`smtp-${key}`}
          type={type}
          value={smtpForm[key] ?? ""}
          onChange={(e) => setSmtpField(key, e.target.value)}
          autoComplete="off"
          disabled={!canEdit}
        />
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{hint}</p>
      </Field>
    );
  }

  // smtpSecureLabel: the trigger text for a TLS mode. A bare
  // SelectValue falls back to the raw value ("starttls") when
  // the popup is closed — same defect as the language switcher.
  function smtpSecureLabel(mode: string | null | undefined): string {
    if (mode === "none") return t("smtp.secureNone");
    if (mode === "tls") return t("smtp.secureTls");
    return t("smtp.secureStarttls");
  }

  // policyLabel: the trigger text for the 2FA policy (0.2.14).
  // A bare <SelectValue /> shows the raw stored value
  // ("optional" / "required-all" / "required-roles") — the same
  // render-function form the language switcher, theme and SMTP
  // selects use is needed here to show the readable label.
  function policyLabel(value: string | null | undefined): string {
    if (value === "required-all") return t("twofa.modeRequiredAll");
    if (value === "required-roles") return t("twofa.modeRequiredRoles");
    return t("twofa.modeOptional");
  }

  // languageLabelValue / themeLabelValue: the trigger texts for
  // the app-default language + theme selects (0.2.16). Same
  // render-function form as above — a bare <SelectValue />
  // would show the raw code ("de") or mode ("auto").
  function languageLabelValue(value: string | null | undefined): string {
    return languageLabel(value);
  }

  function themeLabelValue(value: string | null | undefined): string {
    if (value === "dark") return t("appearance.themeDark");
    if (value === "auto") return t("appearance.themeAuto");
    return t("appearance.themeLight");
  }

  // appLanguageField: the APP_LANGUAGE default on the General
  // tab (0.2.16) — the app-wide default language, NOT a user's
  // own language (that lives on the user's Account page). Saved
  // through the settings API like every other key; takes effect
  // immediately, no restart.
  function appLanguageField() {
    return (
      <Field>
        <FieldLabel htmlFor="setting-APP_LANGUAGE">{t("languageTitle")}</FieldLabel>
        <Select value={form.APP_LANGUAGE || "en"} onValueChange={(v) => setField("APP_LANGUAGE", v ?? "en")} disabled={!canEdit}>
          <SelectTrigger id="setting-APP_LANGUAGE">
            <SelectValue>
              {(value: string | null) => languageLabelValue(value ?? form.APP_LANGUAGE ?? "en")}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {SUPPORTED_LANGUAGES.map((lang) => (
              <SelectItem key={lang.code} value={lang.code}>
                {lang.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("languageDescription")}</p>
      </Field>
    );
  }

  // appThemeField: the APP_THEME default on the Appearance tab
  // (0.2.16) — the app-wide default theme, NOT a user's own
  // theme (that lives on the user's Account page). Same save
  // path and immediacy as the language default.
  function appThemeField() {
    return (
      <Field>
        <FieldLabel htmlFor="setting-APP_THEME">{t("appearance.themeLabel")}</FieldLabel>
        <Select value={form.APP_THEME || "light"} onValueChange={(v) => setField("APP_THEME", v ?? "light")} disabled={!canEdit}>
          <SelectTrigger id="setting-APP_THEME">
            <SelectValue>
              {(value: string | null) => themeLabelValue(value ?? form.APP_THEME ?? "light")}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="light">{t("appearance.themeLight")}</SelectItem>
            <SelectItem value="dark">{t("appearance.themeDark")}</SelectItem>
            <SelectItem value="auto">{t("appearance.themeAuto")}</SelectItem>
          </SelectContent>
        </Select>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("appearance.themeHint")}</p>
      </Field>
    );
  }

  // spinnerColorField: the SPINNER_COLOR appearance setting
  // (0.2.21) — fixed palette, brand blue default, with a live
  // preview of the unsaved choice. Superadmin-editable like
  // the other appearance settings; applies immediately.
  function spinnerColorField() {
    const value = resolveSpinnerColor(form.SPINNER_COLOR);
    const labelKey = {
      brand: "appearance.spinnerColorBrand",
      green: "appearance.spinnerColorGreen",
      red: "appearance.spinnerColorRed",
      amber: "appearance.spinnerColorAmber",
      violet: "appearance.spinnerColorViolet",
      cyan: "appearance.spinnerColorCyan",
    } as const;
    return (
      <Field>
        <FieldLabel htmlFor="setting-SPINNER_COLOR">{t("appearance.spinnerColorLabel")}</FieldLabel>
        <div className="flex items-center gap-3">
          <Select value={value} onValueChange={(v) => setField("SPINNER_COLOR", v ?? "brand")} disabled={!canEdit}>
            <SelectTrigger id="setting-SPINNER_COLOR">
              <SelectValue>
                {(v: string | null) => t(labelKey[resolveSpinnerColor(v ?? value)])}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {SPINNER_COLORS.map((color) => (
                <SelectItem key={color} value={color}>
                  {t(labelKey[color])}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Spinner size="md" color={value} />
        </div>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("appearance.spinnerColorHint")}</p>
      </Field>
    );
  }

  function smtpSecureField() {
    return (
      <Field>
        <FieldLabel htmlFor="smtp-SMTP_SECURE">{t("smtp.secure")}</FieldLabel>
        <Select
          value={(smtpForm.SMTP_SECURE as SmtpSecure) || "starttls"}
          onValueChange={(v) => setSmtpField("SMTP_SECURE", v ?? "starttls")}
          disabled={!canEdit}
        >
          <SelectTrigger id="smtp-SMTP_SECURE">
            <SelectValue>
              {(value: string | null) => smtpSecureLabel(value ?? ((smtpForm.SMTP_SECURE as SmtpSecure) || "starttls"))}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="none">{t("smtp.secureNone")}</SelectItem>
            <SelectItem value="starttls">{t("smtp.secureStarttls")}</SelectItem>
            <SelectItem value="tls">{t("smtp.secureTls")}</SelectItem>
          </SelectContent>
        </Select>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("smtp.secureHint")}</p>
      </Field>
    );
  }

  return (
    <div>
      <PageHeader title={t("title")} description={t("description")} />
      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {!settings ? (
        <Spinner size="lg" label={tc("loadingSettings")} />
      ) : (
        <>
          {/* Tabs live OUTSIDE the save form (0.2.18): the form
              is `flex flex-col gap-4`, so Tabs inside it got the
              form gap ON TOP of the shared tab bar's own
              spacing — 32px tabs-to-content on this page vs
              16px everywhere else. Tabs is navigation, not a
              form control, so it sits above the form; the form
              keeps the alerts, the tab Cards and the save
              button. */}
          <Tabs tabs={visibleTabs} active={activeTab} onChange={(id) => setTab(id as SettingsTab)} label={t("title")} />
          <form onSubmit={onSave} className="flex flex-col gap-4">
          {saveError && (
            <Alert variant="destructive">
              <AlertDescription>{saveError}</AlertDescription>
            </Alert>
          )}
          {saveResult && saveResult.apply_failed.length > 0 && (
            <Alert variant="destructive">
              <AlertDescription>
                {t("applyFailedTitle")}: {saveResult.apply_failed.join(" ")}
              </AlertDescription>
            </Alert>
          )}
          {saveResult && saveResult.applied.length > 0 && (
            <Alert>
              <AlertDescription>
                {t("appliedTitle")}: {saveResult.applied.join(" ")}
              </AlertDescription>
            </Alert>
          )}
          {restartNeeded && saveResult && (
            <Alert variant="destructive">
              <AlertDescription>
                {t("restartTitle")}: {t("restartDescription")}{" "}
                <Button variant="outline" size="sm" type="button" onClick={() => setRestartOpen(true)}>
                  {t("restartButton")}
                </Button>
              </AlertDescription>
            </Alert>
          )}

          {activeTab === "general" && (
            <Card>
              <CardHeader>
                <CardTitle>{t("generalTitle")}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <p className="text-sm text-gray-500 dark:text-gray-400">{t("generalDescription")}</p>
                {textField("APP_TITLE", t("appTitle"), t("appTitleHint"))}
                {textField("APP_URL", t("appUrl"), t("appUrlHint"), "url")}
                {appLanguageField()}
              </CardContent>
            </Card>
          )}
          {activeTab === "network" && (
            <Card>
              <CardHeader>
                <CardTitle>{t("networkTitle")}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <p className="text-sm text-gray-500 dark:text-gray-400">{t("networkDescription")}</p>
                {textField("ENDPOINT", t("endpoint"), t("endpointHint"))}
                {textField("CLIENT_DNS", t("clientDns"), t("clientDnsHint"))}
                {yesNoField("IP_FORWARDING", t("ipForwarding"), t("ipForwardingHint"))}
              </CardContent>
            </Card>
          )}
          {activeTab === "server" && (
            <Card>
              <CardHeader>
                <CardTitle>{t("serverTitle")}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <p className="text-sm text-gray-500 dark:text-gray-400">{t("serverDescription")}</p>
                {textField("GUI_BIND", t("guiBind"), t("guiBindHint"))}
                {textField("GUI_PORT", t("guiPort"), t("guiPortHint"))}
                {textField("AGENT_PORT", t("agentPort"), t("agentPortHint"))}
                {yesNoField("TRUST_PROXY", t("trustProxy"), t("trustProxyHint"))}
              </CardContent>
            </Card>
          )}
          {activeTab === "smtp" && canEdit && (
            <Card>
              <CardHeader>
                <CardTitle>{t("smtp.title")}</CardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                  <p className="text-sm text-gray-500 dark:text-gray-400">{t("smtp.description")}</p>
                  {!settings.smtp.configured && (
                    <Alert>
                      <AlertDescription>{t("smtp.notConfigured")}</AlertDescription>
                    </Alert>
                  )}
                  {smtpTextField("SMTP_HOST", t("smtp.host"), t("smtp.hostHint"))}
                  {smtpTextField("SMTP_PORT", t("smtp.port"), t("smtp.portHint"))}
                  {smtpTextField("SMTP_USER", t("smtp.user"), t("smtp.userHint"))}
                  {smtpTextField("SMTP_FROM", t("smtp.from"), t("smtp.fromHint"), "email")}
                  {smtpSecureField()}
                  <Field>
                    <FieldLabel htmlFor="smtp-password">{t("smtp.password")}</FieldLabel>
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        id="smtp-password"
                        type="password"
                        value={smtpPassword}
                        onChange={(e) => setSmtpPassword(e.target.value)}
                        autoComplete="new-password"
                        placeholder={t("smtp.passwordPlaceholder")}
                        className="min-w-0 flex-1"
                      />
                      <Badge variant="light" color={smtpPasswordSet ? "success" : "warning"}>
                        {smtpPasswordSet ? t("smtp.passwordSet") : t("smtp.passwordNotSet")}
                      </Badge>
                    </div>
                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("smtp.passwordHint")}</p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Button type="button" variant="outline" size="sm" disabled={!smtpPassword || smtpPasswordBusy} onClick={onSaveSmtpPassword}>
                        {smtpPasswordBusy ? t("smtp.savingPassword") : t("smtp.savePassword")}
                      </Button>
                      {smtpPasswordSet && (
                        <Button type="button" variant="outline" size="sm" disabled={clearPwBusy} onClick={() => setClearPwOpen(true)}>
                          {t("smtp.clearPassword")}
                        </Button>
                      )}
                      <Button type="button" variant="outline" size="sm" disabled={testEmailBusy || !settings.smtp.configured} onClick={() => setTestEmailOpen(true)}>
                        {t("smtp.testEmail")}
                      </Button>
                    </div>
                  </Field>
                </CardContent>
              </Card>
            )}
          {activeTab === "security" && canEdit && (
            <Card>
              <CardHeader>
                <CardTitle>{t("twofa.title")}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <p className="text-sm text-gray-500 dark:text-gray-400">{t("twofa.description")}</p>
                <Field>
                  <FieldLabel htmlFor="twofa-policy">{t("twofa.mode")}</FieldLabel>
                  <Select
                    value={twofaForm.TWOFA_POLICY || "optional"}
                    onValueChange={(v) => setTwofaField("TWOFA_POLICY", v ?? "optional")}
                    disabled={!canEdit}
                  >
                    <SelectTrigger id="twofa-policy">
                      <SelectValue>
                        {(value: string | null) => policyLabel(value ?? twofaForm.TWOFA_POLICY ?? "optional")}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="optional">{t("twofa.modeOptional")}</SelectItem>
                      <SelectItem value="required-all">{t("twofa.modeRequiredAll")}</SelectItem>
                      <SelectItem value="required-roles">{t("twofa.modeRequiredRoles")}</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("twofa.modeHint")}</p>
                </Field>
                {twofaForm.TWOFA_POLICY === "required-roles" && (
                  <Field>
                    <FieldLabel>{t("twofa.roles")}</FieldLabel>
                    <div className="flex flex-col gap-2">
                      {TWOFA_ROLES.map((role) => {
                        const checked = (twofaForm.TWOFA_REQUIRED_ROLES ?? "")
                          .split(",")
                          .map((r) => r.trim())
                          .includes(role);
                        return (
                          <label key={role} className="flex items-center gap-2 text-sm text-gray-900 dark:text-white">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleTwofaRole(role)}
                              disabled={!canEdit}
                              className="h-4 w-4 accent-brand-500"
                            />
                            {role}
                          </label>
                        );
                      })}
                    </div>
                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("twofa.rolesHint")}</p>
                  </Field>
                )}
              </CardContent>
            </Card>
          )}
          {activeTab === "appearance" && (
            <Card>
              <CardHeader>
                <CardTitle>{t("appearance.title")}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <p className="text-sm text-gray-500 dark:text-gray-400">{t("appearance.description")}</p>
                {textField("APP_LOGO_URL", t("appearance.logoUrl"), t("appearance.logoUrlHint"), "url")}
                {appThemeField()}
                {spinnerColorField()}
                <Field>
                  <FieldLabel>{t("appearance.preview")}</FieldLabel>
                  <div className="mt-2 flex items-center gap-3">
                    <AppLogo logoUrl={form.APP_LOGO_URL ?? ""} size="lg" alt={form.APP_TITLE || tc("appName")} />
                    <p className="text-xs text-gray-500 dark:text-gray-400">{t("appearance.previewHint")}</p>
                  </div>
                </Field>
              </CardContent>
            </Card>
          )}
          {canEdit && (
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={saveBusy}>
                {saveBusy ? t("saving") : t("save")}
              </Button>
              {restartNeeded && (
                <Button variant="outline" type="button" disabled={restartBusy} onClick={() => setRestartOpen(true)}>
                  {restartBusy ? t("restarting") : t("restartButton")}
                </Button>
              )}
            </div>
          )}
          {/* General footnote (0.2.8): the restart note applies
              to ALL settings, so it moved out of the removed
              Overview tab and sits below the tabs — visible on
              every tab. The save button above it belongs to the
              editable tabs only; there is no read-only tab left
              that would render it under content it cannot save. */}
          <p className="text-xs text-gray-500 dark:text-gray-400">{t("readOnlyNote")}</p>
        </form>
        </>
      )}

      <ConfirmDialog
        open={restartOpen}
        onOpenChange={setRestartOpen}
        title={t("restartConfirmTitle")}
        description={t("restartConfirmDescription")}
        confirmLabel={t("restartConfirmLabel")}
        busy={restartBusy}
        onConfirm={onRestart}
      />

      <ConfirmDialog
        open={clearPwOpen}
        onOpenChange={setClearPwOpen}
        title={t("smtp.clearConfirmTitle")}
        description={t("smtp.clearConfirmDescription")}
        confirmLabel={t("smtp.clearConfirmLabel")}
        busy={clearPwBusy}
        onConfirm={onClearSmtpPassword}
      />

      <ConfirmDialog
        open={testEmailOpen}
        onOpenChange={setTestEmailOpen}
        title={t("smtp.testEmailConfirmTitle")}
        description={t("smtp.testEmailConfirmDescription")}
        confirmLabel={t("smtp.testEmailConfirmLabel")}
        busy={testEmailBusy}
        onConfirm={onTestEmail}
      />
    </div>
  );
}
