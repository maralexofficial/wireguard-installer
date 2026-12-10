// src/components/ActionButton.tsx - the ONE responsive pattern
// for table row actions (0.2.10, Alex 2026-12-10): on a phone the
// button shows its icon only, on a wider screen icon + text.
// "Mobile fände ich Icons auf den action Buttons besser! Am
// Computer bzw mit mehr Platz gerne Text!" — the label is hidden
// below the sm breakpoint (640px) and shown from sm up; the icon
// is always visible. The label is always present for assistive
// tech (aria-label) and as a tooltip (title) — an icon-only
// button without a name would be unusable with a screen reader.
// Every row action in the GUI (Users, Clients, Sessions) uses
// this component — never a per-page copy of the pattern.
import type { ComponentType } from "react";
import { Button } from "./ui/button";
import type { IconProps } from "../icons";

type ActionButtonProps = {
  icon: ComponentType<IconProps>;
  label: string;
  variant?: "default" | "outline" | "destructive" | "ghost" | "link";
  disabled?: boolean;
  title?: string;
  iconClassName?: string;
  onClick?: () => void;
};

export function ActionButton({
  icon: Icon,
  label,
  variant = "outline",
  disabled,
  title,
  iconClassName,
  onClick,
}: ActionButtonProps) {
  return (
    <Button
      variant={variant}
      size="xs"
      type="button"
      disabled={disabled}
      title={title ?? label}
      aria-label={label}
      onClick={onClick}
      className="px-2 sm:px-3"
    >
      <Icon className={iconClassName} />
      <span className="hidden sm:inline">{label}</span>
    </Button>
  );
}
