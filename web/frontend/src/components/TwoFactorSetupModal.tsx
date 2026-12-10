import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { QrCode } from "./QrCode";
import { BackupCodesView } from "./TwoFactorSetup";
import { api, ApiError } from "../lib/api";
import { useToast } from "./Toast";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Field, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";

// TwoFactorSetupModal: the stepped 2FA setup from the /security
// Zwei-Faktor tab (0.2.14 amendment, Alex 2026-12-10 — the
// inline setup moved into a modal, like the password-change
// modal). Four steps:
//   1. current password — verified SERVER-SIDE by setup/start
//      before any secret exists; a wrong password blocks here.
//   2. QR code + manual key, masked by default (reveal toggle
//      + copy button) for users who cannot use QR.
//   3. 6-digit code from the app — confirm activates 2FA.
//   4. backup codes — copy-all + .txt download + a REQUIRED
//      checkbox ("I saved the backup codes"); Finish stays
//      disabled until it is ticked.
//
// Activation timing (deliberate, keeps the server state machine
// unchanged): 2FA is activated at step 3, when confirm stores
// the encrypted secret, mints the backup codes and revokes the
// other sessions — exactly like the old inline wizard. Step 4
// is the mandatory backup-code confirmation: closing via
// X/Cancel after step 3 leaves 2FA active (the codes were shown
// and can be regenerated), the checkbox only gates the Finish
// button. The parent reloads the account whenever the modal
// closes after activation.
//
// The login forced setup keeps the inline TwoFactorSetup wizard
// (no password step there — the pending login token proves the
// password was just verified).
export function TwoFactorSetupModal({
  open,
  onOpenChange,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: () => void;
}) {
  const { t } = useTranslation("security");
  const toast = useToast();
  const [step, setStep] = useState(1);
  const [password, setPassword] = useState("");
  const [setup, setSetup] = useState<{ otpauth_url: string; secret: string } | null>(null);
  const [keyVisible, setKeyVisible] = useState(false);
  const [code, setCode] = useState("");
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function reset() {
    setStep(1);
    setPassword("");
    setSetup(null);
    setKeyVisible(false);
    setCode("");
    setBackupCodes(null);
    setError(null);
    setBusy(false);
  }

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      // Activation already happened at step 3: refresh the tab
      // even when the modal is closed via X/Cancel afterwards.
      const wasActivated = backupCodes !== null;
      reset();
      onOpenChange(nextOpen);
      if (wasActivated) onDone();
      return;
    }
    onOpenChange(nextOpen);
  }

  // Step 1 -> 2: verify the password server-side and fetch the
  // QR code + secret. Called on EVERY forward from step 1, so
  // going back and forward again re-verifies and mints a fresh
  // pending secret (the old one is replaced server-side).
  async function advanceFromPassword() {
    if (!password) {
      setError(t("twoFactor.modal.passwordRequired"));
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const data = await api.twofaSetupStart(password);
      setSetup(data);
      setStep(2);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : undefined;
      setError(status === 401 ? t("twoFactor.modal.wrongPassword") : t("twoFactor.setupStartFailed"));
    } finally {
      setBusy(false);
    }
  }

  // Step 3 -> 4: confirm the code — this activates 2FA and
  // mints the backup codes (server-side, unchanged).
  async function confirmCode() {
    setError(null);
    setBusy(true);
    try {
      const result = await api.twofaSetupConfirm(code.trim());
      setBackupCodes(result.backup_codes);
      setStep(4);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : undefined;
      setError(status === 401 ? t("twoFactor.setupInvalidCode") : t("twoFactor.setupFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (step === 1) {
      await advanceFromPassword();
      return;
    }
    if (step === 2) {
      setStep(3);
      return;
    }
    if (step === 3) {
      await confirmCode();
    }
    // Step 4 has no form submit: its Finish button lives in
    // BackupCodesView and closes the modal.
  }

  const stepLabel =
    step === 1
      ? t("twoFactor.modal.stepPassword")
      : step === 2
        ? t("twoFactor.modal.stepQr")
        : step === 3
          ? t("twoFactor.modal.stepCode")
          : t("twoFactor.modal.stepBackupCodes");

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("twoFactor.setupTitle")}</DialogTitle>
          <DialogDescription>{t("twoFactor.modal.description")}</DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} className="flex flex-col gap-4">
          <p className="text-sm font-medium text-gray-700 dark:text-gray-300">
            {t("twoFactor.modal.stepOf", { step })} — {stepLabel}
          </p>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {step === 1 && (
            <Field>
              <FieldLabel htmlFor="twofa-modal-password">{t("twoFactor.modal.stepPassword")}</FieldLabel>
              <Input
                id="twofa-modal-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoFocus
              />
            </Field>
          )}
          {step === 2 && setup && (
            <>
              <p className="text-sm text-gray-500 dark:text-gray-400">{t("twoFactor.modal.qrDescription")}</p>
              <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center">
                <QrCode value={setup.otpauth_url} size={180} />
                <Field>
                  <FieldLabel htmlFor="twofa-modal-manual-key">{t("twoFactor.setupManualKey")}</FieldLabel>
                  <div className="flex gap-2">
                    <Input
                      id="twofa-modal-manual-key"
                      type={keyVisible ? "text" : "password"}
                      value={setup.secret}
                      readOnly
                      autoComplete="off"
                      className="min-w-0 flex-1 font-mono"
                    />
                    <Button type="button" variant="outline" onClick={() => setKeyVisible(!keyVisible)}>
                      {keyVisible ? t("twoFactor.modal.keyHide") : t("twoFactor.modal.keyShow")}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        navigator.clipboard.writeText(setup.secret).then(() => toast.success(t("twoFactor.modal.keyCopied")));
                      }}
                    >
                      {t("twoFactor.modal.keyCopy")}
                    </Button>
                  </div>
                </Field>
              </div>
            </>
          )}
          {step === 3 && (
            <Field>
              <FieldLabel htmlFor="twofa-modal-code">{t("twoFactor.setupCode")}</FieldLabel>
              <Input
                id="twofa-modal-code"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
                autoComplete="one-time-code"
                inputMode="numeric"
                placeholder="123456"
                autoFocus
              />
            </Field>
          )}
          {step === 4 && backupCodes && (
            <BackupCodesView
              codes={backupCodes}
              showDownload
              requireSaved
              onDone={() => handleOpenChange(false)}
            />
          )}
          {step < 4 && (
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
              {step === 1 || step === 2 ? (
                <Button type="submit" disabled={busy}>
                  {t("password.modal.next")}
                </Button>
              ) : (
                <Button type="submit" disabled={busy || code.length !== 6}>
                  {busy ? t("twoFactor.setupConfirming") : t("twoFactor.setupConfirm")}
                </Button>
              )}
            </DialogFooter>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
