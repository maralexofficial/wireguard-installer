// src/components/LanguageSwitcher.tsx - language picker.
//
// The choice re-renders the app in the new language
// immediately; the default is English, German is available in
// the switcher; English is the fallback for missing keys. Uses
// the TailAdmin Select (themed popup) like every other select
// in the GUI — never a native <select>, whose popup is rendered
// by the OS in the device theme and ignores the page theme.
//
// persist (default true): whether the choice is written to
// localStorage (wg-lang). On the login / forgot-password pages
// the switcher is temporary (persist={false}): the language
// changes in memory only and never becomes the user's stored
// language — localStorage is only the one-time adoption source
// for values an older version stored (see lib/preferences.ts).
// It is used nowhere else since 0.2.16: the Account page has
// its own server-bound language select, and Settings has the
// APP_LANGUAGE default — two different controls for two
// different scopes, never this component.
//
// The trigger shows the language NAME (Deutsch / English /
// Русский), never the raw code: SelectValue is given a render
// function that resolves the label via languageLabel(). A bare
// SelectValue falls back to the raw value ("de") when the
// popup is closed, because Base UI only registers the items'
// labels while the popup is mounted.
import { useTranslation } from "react-i18next";
import { changeLanguage, type LanguageCode } from "../lib/i18n";
import { SUPPORTED_LANGUAGES, languageLabel } from "../lib/languages";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

export function LanguageSwitcher({ persist = true }: { persist?: boolean }) {
  const { t, i18n } = useTranslation("common");
  return (
    <Select
      value={i18n.language}
      onValueChange={(v) => void changeLanguage((v ?? i18n.language) as LanguageCode, { persist })}
    >
      <SelectTrigger aria-label={t("language")} className="w-28">
        <SelectValue>{(value: string | null) => languageLabel(value ?? i18n.language)}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {SUPPORTED_LANGUAGES.map((lang) => (
          <SelectItem key={lang.code} value={lang.code}>
            {lang.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
