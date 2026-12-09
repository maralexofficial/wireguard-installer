import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { api, formatDateTime, ApiError, isValidEmail, type Account } from "../lib/api";
import { PageHeader } from "../components/Layout";
import { useToast } from "../components/Toast";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { Field, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Spinner } from "../components/ui/spinner";

// AccountPage: the logged-in user's OWN account — the only place
// a `user` role can change anything. Display name (profile:update),
// e-mail (email:update) and the password change (password:update,
// on /change-password). The backend routes act on the session user
// only; there is no way to address another user's account here.
export function AccountPage() {
  const { t } = useTranslation("account");
  const { t: tc, i18n } = useTranslation("common");
  const toast = useToast();
  const [account, setAccount] = useState<Account | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [profileBusy, setProfileBusy] = useState(false);
  const [emailBusy, setEmailBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const a = await api.account();
      setAccount(a);
      setDisplayName(a.display_name || "");
      setEmail(a.email);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("loadingFailed"));
    }
  }, [t]);

  useEffect(() => {
    load();
  }, [load]);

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
      <div className="grid gap-4 sm:gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>{t("profile.title")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              <dt className="text-gray-500">{t("username")}</dt>
              <dd className="font-medium break-all">{account.username}</dd>
              <dt className="text-gray-500">{t("role")}</dt>
              <dd className="font-medium">
                {account.role} — {tc(`roleDescription.${account.role}`, account.role)}
              </dd>
              <dt className="text-gray-500">{t("created")}</dt>
              <dd>{formatDateTime(account.created_at, i18n.language)}</dd>
              <dt className="text-gray-500">{t("lastLogin")}</dt>
              <dd>{account.last_login_at ? formatDateTime(account.last_login_at, i18n.language) : tc("never")}</dd>
            </dl>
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
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {t("password.title")}{" "}
              <Link to="/change-password" className="text-brand-500 hover:underline">
                {t("password.changeLink")}
              </Link>
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
