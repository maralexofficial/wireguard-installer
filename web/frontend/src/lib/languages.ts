// src/lib/languages.ts - the supported GUI languages in one place.
// Pure data + lookup, no DOM and no i18n side effects, so node
// tests can import it directly (see tests/language-label-check.js).
// i18n.ts imports SUPPORTED_LANGUAGES from here; the
// LanguageSwitcher renders the label via languageLabel().

export const SUPPORTED_LANGUAGES = [
  { code: "de", label: "Deutsch" },
  { code: "en", label: "English" },
  { code: "ru", label: "Русский" },
] as const;

export type LanguageCode = (typeof SUPPORTED_LANGUAGES)[number]["code"];

// languageLabel: the display name for a language code ("de" ->
// "Deutsch"). Unknown codes fall back to the code itself and an
// empty code renders empty, so a select trigger never shows a
// blank. The trigger must show this label, never the raw code:
// Base UI's Select.Value without a render function falls back to
// the raw value when the popup is closed (its items only register
// while mounted), which is why the switcher used to show "de".
export function languageLabel(code: string | null | undefined): string {
  if (!code) return "";
  return SUPPORTED_LANGUAGES.find((lang) => lang.code === code)?.label ?? code;
}
