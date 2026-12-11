import { useTranslation } from "react-i18next";
import { cn } from "@/utils";
import { SPINNER_COLOR_HEX, type SpinnerColor } from "@/lib/spinnerColor";

// Spinner: the ONE generic loading indicator (0.2.21, Alex
// 2026-12-11: "Die loading spinner bekommen wir auch schöner
// hin!" + "vorallem mittig und mit etwas info .. was versucht
// wird zu laden .. vielleicht sowas wie prozent innerhalb des
// spinners wenn möglich .. natürlich alles anpassbar").
// A colored border ring in the Material-Tailwind style; the
// color is the SPINNER_COLOR appearance setting, applied as
// the --spinner-color CSS variable (lib/spinnerColor.ts,
// brand blue default). Every loading state in the frontend
// uses this component — no page keeps its own spinner markup.
//
// Customizable per usage:
// - size: sm (inline, e.g. in a button row) / md / lg (page
//   and table loading states).
// - label: WHAT is being loaded ("Loading settings…",
//   "Loading audit log…", i18n at the call site). With a label
//   the spinner renders CENTERED in its area, label below the
//   ring — the page/table loading pattern everywhere.
// - percent: ONLY for callers with REAL progress. It renders
//   inside the ring as a determinate progress arc + "42%".
//   Plain API loads pass no percent and get the indeterminate
//   spinning ring — never a fake/animated percentage.

const SIZES = {
  sm: { ring: "size-4 border-2", box: "size-4", text: "text-[8px]" },
  md: { ring: "size-8 border-[3px]", box: "size-8", text: "text-[10px]" },
  lg: { ring: "size-12 border-4", box: "size-12", text: "text-xs" },
} as const;

export type SpinnerSize = keyof typeof SIZES;

export interface SpinnerProps {
  size?: SpinnerSize;
  label?: string;
  percent?: number;
  // Per-usage color override (palette name); default is the
  // SPINNER_COLOR appearance setting via --spinner-color. The
  // Settings preview uses it to show the unsaved choice.
  color?: SpinnerColor;
  className?: string;
}

function Spinner({ size = "md", label, percent, color, className }: SpinnerProps) {
  const { t } = useTranslation("common");
  const s = SIZES[size];
  const determinate = typeof percent === "number" && Number.isFinite(percent);
  const clamped = determinate ? Math.min(100, Math.max(0, Math.round(percent))) : 0;
  const ringColor = color ? SPINNER_COLOR_HEX[color] : "var(--spinner-color, #465fff)";

  const ring = determinate ? (
    // Determinate: progress arc (conic gradient in the spinner
    // color over a muted track, ring cut out by the mask) with
    // the percentage inside. Real progress only — see above.
    <span
      data-slot="spinner"
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamped}
      aria-label={label ?? t("loading")}
      className={cn("relative inline-flex shrink-0 items-center justify-center", s.box)}
    >
      <span
        aria-hidden="true"
        className="absolute inset-0 rounded-full"
        style={{
          background: `conic-gradient(${ringColor} ${clamped}%, rgba(152, 162, 179, 0.25) ${clamped}%)`,
          mask: "radial-gradient(farthest-side, transparent calc(100% - 4px), #000 calc(100% - 3px))",
          WebkitMask:
            "radial-gradient(farthest-side, transparent calc(100% - 4px), #000 calc(100% - 3px))",
        }}
      />
      <span className={cn("font-semibold text-gray-700 dark:text-gray-200", s.text)}>{clamped}%</span>
    </span>
  ) : (
    <span
      data-slot="spinner"
      role="status"
      aria-label={label ?? t("loading")}
      className={cn(
        "inline-block shrink-0 animate-spin rounded-full border-gray-200 dark:border-gray-700",
        s.ring,
      )}
      style={{ borderTopColor: ringColor }}
    />
  );

  if (!label) {
    return className ? <span className={cn("inline-flex", className)}>{ring}</span> : ring;
  }
  return (
    <div
      className={cn(
        "flex w-full flex-col items-center justify-center gap-3 py-8 text-center",
        className,
      )}
    >
      {ring}
      <p className="text-sm text-gray-500 dark:text-gray-400">{label}</p>
    </div>
  );
}

export { Spinner };
