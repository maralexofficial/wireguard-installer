// src/lib/spinnerColor.ts - the loading-spinner color
// (0.2.21, Alex 2026-12-11: nicer COLORED spinners, with an
// appearance setting). SPINNER_COLOR is a superadmin setting
// (Settings > Appearance) with a small fixed palette; the
// value reaches the frontend via /api/branding (public, so it
// applies pre-login too) and is applied as the CSS variable
// --spinner-color on <html>, which the ONE generic Spinner
// component (components/ui/spinner.tsx) reads. The last known
// value is cached in localStorage so the very first loading
// state (before the branding fetch answers) already uses the
// configured color instead of flashing brand blue.

export const SPINNER_COLORS = ["brand", "green", "red", "amber", "violet", "cyan"] as const;
export type SpinnerColor = (typeof SPINNER_COLORS)[number];

// Theme-safe in light + dark: saturated mid tones that read on
// both the white and the near-black GUI background. `brand`
// is the TailAdmin brand-500.
export const SPINNER_COLOR_HEX: Record<SpinnerColor, string> = {
  brand: "#465fff",
  green: "#12b76a",
  red: "#f04438",
  amber: "#f79009",
  violet: "#7a5af8",
  cyan: "#06aed4",
};

const STORAGE_KEY = "wg-spinner-color";

// resolveSpinnerColor: unknown / hand-edited values fall back
// to brand — the agent validates on save, this guards a
// hand-edited installer.conf.
export function resolveSpinnerColor(value: string | null | undefined): SpinnerColor {
  return (SPINNER_COLORS as readonly string[]).includes(value ?? "")
    ? (value as SpinnerColor)
    : "brand";
}

export function applySpinnerColor(value: string | null | undefined): SpinnerColor {
  const color = resolveSpinnerColor(value);
  if (typeof document !== "undefined") {
    document.documentElement.style.setProperty("--spinner-color", SPINNER_COLOR_HEX[color]);
  }
  try {
    localStorage.setItem(STORAGE_KEY, color);
  } catch {
    // Storage may be unavailable (private mode) — the CSS
    // variable above still applies for this page load.
  }
  return color;
}

// applyStoredSpinnerColor: paint the cached color before any
// fetch (called once at app start); branding then confirms or
// corrects it.
export function applyStoredSpinnerColor(): void {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(STORAGE_KEY);
  } catch {
    stored = null;
  }
  if (stored) applySpinnerColor(stored);
}
