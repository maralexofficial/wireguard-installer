// src/lib/theme.ts - light / dark / auto theme, shared by the
// login page and the Account page (Appearance section, 0.2.10 —
// the header toggle moved there because the topbar was too
// full). "auto" follows the operating system's prefers-color-scheme and listens for
// changes. The choice persists in localStorage under "wg-theme"
// (kept from the earlier light/dark-only toggle, so existing
// stored values still work). The resolved theme drives the
// `.dark` class and the `data-color-scheme` attribute, like
// TailAdmin's ThemeProvider.
import { useEffect, useState } from "react";

export type ThemeMode = "light" | "dark" | "auto";

export function applyTheme(dark: boolean) {
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.setAttribute("data-color-scheme", dark ? "dark" : "light");
}

export function useTheme() {
  const [mode, setMode] = useState<ThemeMode>(() => {
    if (typeof window === "undefined") return "light";
    const saved = window.localStorage.getItem("wg-theme");
    return saved === "dark" || saved === "light" || saved === "auto" ? saved : "light";
  });
  const [dark, setDark] = useState(false);

  useEffect(() => {
    window.localStorage.setItem("wg-theme", mode);
    if (mode !== "auto") {
      const isDark = mode === "dark";
      setDark(isDark);
      applyTheme(isDark);
      return;
    }
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = () => {
      setDark(mediaQuery.matches);
      applyTheme(mediaQuery.matches);
    };
    handleChange();
    mediaQuery.addEventListener("change", handleChange);
    return () => {
      mediaQuery.removeEventListener("change", handleChange);
    };
  }, [mode]);

  // The header/login button cycles light -> dark -> auto. The
  // Account page (0.2.10) sets the mode directly from a select
  // instead — same hook, same persistence, same auto behavior.
  const cycle = () => setMode((m) => (m === "light" ? "dark" : m === "dark" ? "auto" : "light"));
  return { mode, dark, cycle, setMode };
}
