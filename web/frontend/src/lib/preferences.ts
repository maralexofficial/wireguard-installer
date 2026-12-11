// src/lib/preferences.ts - the language/theme preference
// model (0.2.16). Two scopes, symmetric for both preferences:
//
//   USER preference: per-user, stored in users.db (language /
//     theme columns). '' means "no own preference".
//   APP default: APP_LANGUAGE / APP_THEME in installer.conf,
//     edited by the superadmin in Settings (General /
//     Appearance). Shown when the user has no own preference or
//     chose "App-Sprache" / "App-Theme".
//
// Resolution order (identical for language and theme):
//   logged in  -> user value, else APP default
//   before login (login page) -> APP default
//   final fallback -> en / light
//
// localStorage (wg-lang / wg-theme) is only the one-time
// adoption source: a value stored there by an older version is
// adopted into the user record on the first login after 0.2.16
// when the user has no server value yet (see App.tsx). It is
// NEVER the pre-login fallback, and a resolved value is never
// mirrored back into localStorage — mirroring would re-adopt
// on the next login and silently turn "follow the app default"
// into a frozen personal value.
import type { LanguageCode } from "./languages";
import { isThemeMode, type ThemeMode } from "./theme";

export function resolveLanguage(userLanguage: string | null | undefined, appLanguage: string | null | undefined): LanguageCode {
  if (userLanguage === "de" || userLanguage === "en" || userLanguage === "ru") return userLanguage;
  if (appLanguage === "de" || appLanguage === "en" || appLanguage === "ru") return appLanguage;
  return "en";
}

export function resolveTheme(userTheme: string | null | undefined, appTheme: string | null | undefined): ThemeMode {
  if (isThemeMode(userTheme)) return userTheme;
  if (isThemeMode(appTheme)) return appTheme;
  return "light";
}

// readStoredLanguage(): the legacy browser value (wg-lang), if
// any — the one-time adoption source. Returns null when nothing
// valid was stored.
export function readStoredLanguage(): LanguageCode | null {
  try {
    const saved = window.localStorage.getItem("wg-lang");
    return saved === "de" || saved === "en" || saved === "ru" ? saved : null;
  } catch {
    return null;
  }
}
