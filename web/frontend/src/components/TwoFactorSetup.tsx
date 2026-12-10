import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { QrCode } from "./QrCode";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import { Field, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";
import { Spinner } from "./ui/spinner";
import { useToast } from "./Toast";

// TwoFactorSetup: the shared 2FA setup wizard (0.2.13) — used
// by the Security page (logged-in setup) and by the login page
// (forced setup when the policy requires 2FA). The caller passes
// the two API calls, so the wizard itself knows nothing about
// sessions vs. pending tokens:
//   start()   -> { otpauth_url, secret }  (QR + manual key)
//   confirm(code) -> { backup_codes }     (shown once, below)
// After a successful confirm the wizard switches to the backup
// codes view; Done calls onDone with the codes. Cancel aborts
// before confirmation (the pending secret simply expires).
export function TwoFactorSetup({
  start,
  confirm,
  onDone,
  onCancel,
}: {
  start: () => Promise<{ otpauth_url: string; secret: string }>;
  confirm: (code: string) => Promise<{ backup_codes: string[] }>;
  onDone: (backupCodes: string[]) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation("security");
  const toast = useToast();
  const [setup, setSetup] = useState<{ otpauth_url: string; secret: string } | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);

  // The wizard calls start() in an effect, so the callbacks must
  // be stable: a new function identity on every render would
  // restart the setup. The api methods are module-level functions
  // and already stable.
  useEffect(() => {
    let alive = true;
    start()
      .then((data) => {
        if (alive) setSetup(data);
      })
      .catch(() => {
        if (alive) setStartError(t("twoFactor.setupStartFailed"));
      });
    return () => {
      alive = false;
    };
  }, [start, t]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const result = await confirm(code.trim());
      setBackupCodes(result.backup_codes);
    } catch (err) {
      // A 401 is a wrong code; anything else is a generic failure.
      const status = (err as { status?: number }).status;
      setError(status === 401 ? t("twoFactor.setupInvalidCode") : t("twoFactor.setupFailed"));
    } finally {
      setBusy(false);
    }
  }

  if (backupCodes) {
    return <BackupCodesView codes={backupCodes} onDone={() => onDone(backupCodes)} />;
  }

  if (startError) {
    return (
      <div className="flex flex-col gap-4">
        <Alert variant="destructive">
          <AlertDescription>{startError}</AlertDescription>
        </Alert>
        <div>
          <Button type="button" variant="outline" onClick={onCancel}>
            {t("twoFactor.cancel")}
          </Button>
        </div>
      </div>
    );
  }

  if (!setup) {
    return (
      <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
        <Spinner className="h-4 w-4" />
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      <p className="text-sm text-gray-500 dark:text-gray-400">{t("twoFactor.setupDescription")}</p>
      <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center">
        <QrCode value={setup.otpauth_url} size={180} />
        <Field>
          <FieldLabel htmlFor="twofa-manual-key">{t("twoFactor.setupManualKey")}</FieldLabel>
          <Input id="twofa-manual-key" value={setup.secret} readOnly autoComplete="off" className="font-mono" />
        </Field>
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Field>
        <FieldLabel htmlFor="twofa-setup-code">{t("twoFactor.setupCode")}</FieldLabel>
        <Input
          id="twofa-setup-code"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
          autoComplete="one-time-code"
          inputMode="numeric"
          placeholder="123456"
          required
        />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy || code.length !== 6}>
          {busy ? t("twoFactor.setupConfirming") : t("twoFactor.setupConfirm")}
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          {t("twoFactor.cancel")}
        </Button>
      </div>
    </form>
  );
}

// BackupCodesView: the one-time display of fresh backup codes.
// The codes are shown here and nowhere else — the caller must
// make the user save them before continuing (Done).
// Optional props (0.2.14, stepped setup modal): showDownload
// adds a .txt download, requireSaved adds a REQUIRED checkbox
// ("I saved the backup codes") that gates the Done button.
// Defaults keep the old behaviour (login forced setup and the
// regenerate view: copy-all + Done, no download, no checkbox).
export function BackupCodesView({
  codes,
  onDone,
  showDownload = false,
  requireSaved = false,
}: {
  codes: string[];
  onDone: () => void;
  showDownload?: boolean;
  requireSaved?: boolean;
}) {
  const { t } = useTranslation("security");
  const toast = useToast();
  const [saved, setSaved] = useState(false);

  function download() {
    const header = t("twoFactor.backupCodesFileHeader");
    const blob = new Blob([`${header}\n${codes.join("\n")}\n`], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "wireguard-installer-backup-codes.txt";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm font-medium text-gray-900 dark:text-white">{t("twoFactor.backupCodesTitle")}</p>
      <p className="text-sm text-gray-500 dark:text-gray-400">{t("twoFactor.backupCodesDescription")}</p>
      <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {codes.map((code) => (
          <li
            key={code}
            className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-center font-mono text-sm text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-white"
          >
            {code}
          </li>
        ))}
      </ul>
      {requireSaved && (
        <label className="flex items-start gap-2 text-sm text-gray-900 dark:text-white">
          <input
            type="checkbox"
            checked={saved}
            onChange={(e) => setSaved(e.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-brand-500"
          />
          {t("twoFactor.backupCodesSavedConfirm")}
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            navigator.clipboard.writeText(codes.join("\n")).then(() => toast.success(t("twoFactor.backupCodesCopied")));
          }}
        >
          {t("twoFactor.backupCodesCopy")}
        </Button>
        {showDownload && (
          <Button type="button" variant="outline" onClick={download}>
            {t("twoFactor.backupCodesDownload")}
          </Button>
        )}
        <Button type="button" onClick={onDone} disabled={requireSaved && !saved}>
          {t("twoFactor.backupCodesDone")}
        </Button>
      </div>
    </div>
  );
}
