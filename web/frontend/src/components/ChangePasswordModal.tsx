import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { api, ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useToast } from "./Toast";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Field, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";

// ChangePasswordModal: the stepped password change from the
// /security Passwort tab (0.2.11 amendment, Alex 2026-12-10:
// "in sicherheit einen button .. der ein modal mit steps
// öffnet .. erster step current password .. 2ter stepp neues
// pw .. 3stepp neues password wiederholen!").
//
// Three steps, one field each, validated per step — the same
// rules as the /change-password page (ChangePassword.tsx):
// current password required, new password min 8 chars, repeat
// must match. The page itself stays untouched: the first-login
// gate forces users to that page, so the modal is only a second
// entry point for voluntary changes from /security (no e-mail
// step here — the modal never sees the placeholder-e-mail case,
// because the gate keeps those users on the page).
//
// On success the behaviour matches the page flow exactly:
// password changed, session revoked, logout, redirect to
// /login with the "Passwort geändert..." toast (the viewport
// lives at the app root in App.tsx, so it shows on /login).
export function ChangePasswordModal({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation("security");
  const { t: tAuth } = useTranslation("auth");
  const toast = useToast();
  const { logout } = useAuth();
  const navigate = useNavigate();
  const [step, setStep] = useState(1);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function reset() {
    setStep(1);
    setCurrent("");
    setNext("");
    setRepeat("");
    setError(null);
    setBusy(false);
  }

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) reset();
    onOpenChange(nextOpen);
  }

  // Step validation mirrors the page: step 1 needs the current
  // password, step 2 needs a new password of at least 8 chars,
  // step 3 checks the repeat against step 2.
  function advance() {
    setError(null);
    if (step === 1) {
      if (!current) {
        setError(t("password.modal.currentRequired"));
        return;
      }
      setStep(2);
      return;
    }
    if (step === 2) {
      if (next.length < 8) {
        setError(tAuth("changePassword.tooShort"));
        return;
      }
      setStep(3);
    }
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (step < 3) {
      advance();
      return;
    }
    setError(null);
    if (next !== repeat) {
      setError(tAuth("changePassword.noMatch"));
      return;
    }
    setBusy(true);
    try {
      await api.changePassword(current, next);
      await logout();
      toast.success(tAuth("changePassword.success"));
      handleOpenChange(false);
      navigate("/login", { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : tAuth("changePassword.failed"));
    } finally {
      setBusy(false);
    }
  }

  const stepLabel =
    step === 1 ? tAuth("changePassword.current") : step === 2 ? tAuth("changePassword.new") : tAuth("changePassword.repeat");

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("password.modal.title")}</DialogTitle>
          <DialogDescription>{t("password.modal.description")}</DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} className="flex flex-col gap-4">
          <p className="text-sm font-medium text-gray-700 dark:text-gray-300">
            {t("password.modal.stepOf", { step })} — {stepLabel}
          </p>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {step === 1 && (
            <Field>
              <FieldLabel htmlFor="modal-current">{tAuth("changePassword.current")}</FieldLabel>
              <Input
                id="modal-current"
                type="password"
                autoComplete="current-password"
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
                autoFocus
              />
            </Field>
          )}
          {step === 2 && (
            <Field>
              <FieldLabel htmlFor="modal-next">{tAuth("changePassword.new")}</FieldLabel>
              <Input
                id="modal-next"
                type="password"
                autoComplete="new-password"
                value={next}
                onChange={(e) => setNext(e.target.value)}
                autoFocus
              />
            </Field>
          )}
          {step === 3 && (
            <Field>
              <FieldLabel htmlFor="modal-repeat">{tAuth("changePassword.repeat")}</FieldLabel>
              <Input
                id="modal-repeat"
                type="password"
                autoComplete="new-password"
                value={repeat}
                onChange={(e) => setRepeat(e.target.value)}
                autoFocus
              />
            </Field>
          )}
          <DialogFooter>
            {step === 1 ? (
              <Button type="button" variant="outline" disabled={busy} onClick={() => handleOpenChange(false)}>
                {t("password.modal.cancel")}
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setStep(step - 1);
                }}
              >
                {t("password.modal.back")}
              </Button>
            )}
            {step < 3 ? (
              <Button type="submit" disabled={busy}>
                {t("password.modal.next")}
              </Button>
            ) : (
              <Button type="submit" disabled={busy}>
                {busy ? tAuth("changePassword.submitting") : tAuth("changePassword.submit")}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
