// src/lib/theme.ts - light / dark / auto theme.
//
// Model (0.2.16): the theme is a USER preference stored in
// users.db ('' = app default) with an app-wide default
// APP_THEME in installer.conf (default light). Resolution:
// user theme, else APP_THEME, else light — see
// lib/preferences.ts resolveTheme(). "auto" follows the
// operating system's prefers-color-scheme and listens for
// changes. The resolved theme drives the `.dark` class and the
// `data-color-scheme` attribute, like TailAdmin's ThemeProvider.
//
// localStorage "wg-theme" is NOT the source of truth anymore:
// it is only the one-time adoption source — a value stored
// there by an older version is adopted into the user record on
// the first login after 0.2.16 when the user has no server
// value yet (see App.tsx), and never overwrites a server
// value. Nothing in this file writes localStorage anymore:
// applyThemeMode() only touches the document, so a temporary
// pre-login choice (login page toggle) never persists.
import { useEffect, useState } from "react";

export type ThemeMode = "light" | "dark" | "auto";

export function isThemeMode(value: string | null | undefined): value is ThemeMode {
  return value === "light" || value === "dark" || value === "auto";
}

export function applyTheme(dark: boolean) {
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.setAttribute("data-color-scheme", dark ? "dark" : "light");
}

// applyThemeMode(mode): apply a resolved mode to the document
// and keep "auto" following the OS. Returns a cleanup that
// removes the media-query listener. Pure DOM effect — no
// storage, no state.
export function applyThemeMode(mode: ThemeMode): () => void {
  if (mode !== "auto") {
    applyTheme(mode === "dark");
    return () => {};
  }
  const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
  const handleChange = () => applyTheme(mediaQuery.matches);
  handleChange();
  mediaQuery.addEventListener("change", handleChange);
  return () => {
    mediaQuery.removeEventListener("change", handleChange);
  };
}

// readStoredTheme(): the legacy browser value (wg-theme), if
// any — the one-time adoption source. Returns null when nothing
// valid was stored.
export function readStoredTheme(): ThemeMode | null {
  try {
    const saved = window.localStorage.getItem("wg-theme");
    return isThemeMode(saved) ? saved : null;
  } catch {
    return null;
  }
}

// useTheme(): a LOCAL theme state (login page toggle). It starts
// from `initial` and never touches localStorage — the choice is
// temporary for the pre-login page only. The logged-in pages do
// not use this hook: they read the server-stored theme instead.
export function useTheme(initial: ThemeMode = "light") {
  const [mode, setMode] = useState<ThemeMode>(initial);
  const [dark, setDark] = useState(false);

  useEffect(() => {
    const cleanup = applyThemeMode(mode);
    setDark(document.documentElement.classList.contains("dark"));
    return cleanup;
  }, [mode]);

  // The login button cycles light -> dark -> auto.
  const cycle = () => setMode((m) => (m === "light" ? "dark" : m === "dark" ? "auto" : "light"));
  return { mode, dark, cycle, setMode };
}
