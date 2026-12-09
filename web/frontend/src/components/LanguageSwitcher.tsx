// src/components/LanguageSwitcher.tsx - language picker in the
// header. The choice persists in localStorage (see lib/i18n.ts)
// and the app re-renders in the new language immediately; the
// default is English, German is available in the switcher;
// English is the fallback for missing keys.
import { useTranslation } from "react-i18next";
import { SUPPORTED_LANGUAGES, changeLanguage, type LanguageCode } from "../lib/i18n";

export function LanguageSwitcher() {
  const { t, i18n } = useTranslation("common");
  return (
    <select
      aria-label={t("language")}
      value={i18n.language}
      onChange={(e) => void changeLanguage(e.target.value as LanguageCode)}
      className="rounded-lg border border-gray-300 bg-white px-2 py-2 text-sm text-gray-700 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-300 dark:hover:bg-gray-800"
    >
      {SUPPORTED_LANGUAGES.map((lang) => (
        <option key={lang.code} value={lang.code}>
          {lang.label}
        </option>
      ))}
    </select>
  );
}
