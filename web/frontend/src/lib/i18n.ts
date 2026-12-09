// src/lib/i18n.ts - translations for the GUI.
//
// react-i18next + i18next, with a tiny backend that lazy-loads one
// JSON file per (language, namespace) via dynamic import — only
// the active language is ever fetched, and namespaces load when a
// page first uses them (Vite code-splits the JSON files).
// No new runtime dependency beyond i18next/react-i18next, no
// HTTP backend, no build-time code generation.
//
// Languages: English is the default when the user has not chosen
// one; German and Russian are available in the switcher. English
// is also the fallback for missing keys. Russian exists as a third
// language; see docs/GUI.md for its coverage note.
// The choice is persisted in localStorage ("wg-lang").
//
// Adding a language: create src/locales/<code>/ with one JSON
// file per namespace, add it to SUPPORTED_LANGUAGES below —
// nothing else changes. Missing keys fall back to English, and
// in development a warning is logged (tests/i18n-check.js fails
// the suite on missing keys in de/en).
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import type { BackendModule } from "i18next";

export const SUPPORTED_LANGUAGES = [
  { code: "de", label: "Deutsch" },
  { code: "en", label: "English" },
  { code: "ru", label: "Русский" },
] as const;

export type LanguageCode = (typeof SUPPORTED_LANGUAGES)[number]["code"];

export const NAMESPACES = ["common", "auth", "dashboard", "clients", "server", "settings", "users", "account"] as const;

const STORAGE_KEY = "wg-lang";
export const DEFAULT_LANGUAGE: LanguageCode = "en";

export function storedLanguage(): LanguageCode {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored && SUPPORTED_LANGUAGES.some((l) => l.code === stored)) return stored as LanguageCode;
  } catch {
    // localStorage unavailable (private mode): fall through.
  }
  return DEFAULT_LANGUAGE;
}

export async function changeLanguage(code: LanguageCode): Promise<void> {
  try {
    window.localStorage.setItem(STORAGE_KEY, code);
  } catch {
    // Persistence is best effort; the language still changes.
  }
  document.documentElement.lang = code;
  await i18n.changeLanguage(code);
}

// Lazy JSON backend: one dynamic import per (language, namespace).
const lazyBackend: BackendModule = {
  type: "backend",
  init() {},
  read(language, namespace, callback) {
    import(`../locales/${language}/${namespace}.json`)
      .then((mod) => callback(null, (mod as { default: Record<string, unknown> }).default))
      .catch((err: Error) => callback(err, false));
  },
};

// i18nReady: resolves when the translations for the active
// language are loaded. main.tsx waits for it before the first
// render, so no raw translation keys are ever painted on a cold
// load (the lazy backend + useSuspense: false used to render
// before any JSON arrived, and t() returned the key). All
// namespaces for the active language are in `ns`, so init
// resolving means they are loaded.
export const i18nReady = i18n
  .use(lazyBackend)
  .use(initReactI18next)
  .init({
    lng: storedLanguage(),
    fallbackLng: "en",
    ns: [...NAMESPACES],
    defaultNS: "common",
    fallbackNS: "common",
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });

if (import.meta.env.DEV) {
  i18n.on("missingKey", (lngs, ns, key) => {
    console.warn(`[i18n] missing key: ${ns}:${key} (languages: ${lngs.join(",")})`);
  });
}

document.documentElement.lang = i18n.language || DEFAULT_LANGUAGE;

export default i18n;
