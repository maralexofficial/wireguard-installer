// src/components/LanguageSwitcher.tsx - language picker in the
// header. The choice persists in localStorage (see lib/i18n.ts)
// and the app re-renders in the new language immediately; the
// default is English, German is available in the switcher;
// English is the fallback for missing keys. Uses the TailAdmin
// Select (themed popup) like every other select in the GUI —
// never a native <select>, whose popup is rendered by the OS in
// the device theme and ignores the page theme.
import { useTranslation } from "react-i18next";
import { SUPPORTED_LANGUAGES, changeLanguage, type LanguageCode } from "../lib/i18n";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

export function LanguageSwitcher() {
  const { t, i18n } = useTranslation("common");
  return (
    <Select value={i18n.language} onValueChange={(v) => void changeLanguage((v ?? i18n.language) as LanguageCode)}>
      <SelectTrigger aria-label={t("language")} className="w-28">
        <SelectValue />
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
