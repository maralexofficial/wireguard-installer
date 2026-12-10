import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";

// ConfirmDialog: a destructive-action confirmation built on the
// vendored TailAdmin Dialog. The caller passes the exact confirm
// word ("YES") — the button stays disabled until it is typed,
// matching the CLI's explicit-confirmation rule. The word YES is
// the same in every language, so it is not translated.
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  onConfirm,
  busy,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel?: string;
  onConfirm: () => void | Promise<void>;
  busy?: boolean;
}) {
  const { t } = useTranslation("common");
  const [typed, setTyped] = useState("");
  const canConfirm = typed.trim().toUpperCase() === "YES" && !busy;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setTyped("");
        onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div>
          <label htmlFor="confirm-word" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
            {t("typeYes")}
          </label>
          <input
            id="confirm-word"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
            className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm outline-none focus:border-brand-500 focus:ring-2 focus:ring-brand-500/20 dark:border-gray-700 dark:bg-gray-900 dark:text-white"
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("cancel")}
          </Button>
          <Button
            variant="destructive"
            disabled={!canConfirm}
            // The disabled state is the "waiting for YES" gate,
            // not a broken button: the vendored destructive
            // disabled colors (dark: red-950 bg, red-400 text)
            // read as a muddy smudge on the dark dialog, so this
            // button overrides them with a muted but clearly red
            // button and readable text. The gate itself is
            // unchanged — the button stays disabled until YES is
            // typed.
            className="disabled:bg-red-300 disabled:text-red-900 dark:disabled:bg-red-500/60 dark:disabled:text-white/80"
            onClick={async () => {
              await onConfirm();
              setTyped("");
            }}
          >
            {busy ? t("working") : (confirmLabel ?? t("confirm"))}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
