// Tabs: the shared tab bar (Settings, Account, Security,
// Server, ClientDetail since 0.2.21), in TailAdmin style — PILL tabs (0.2.16, Alex
// 2026-12-11: the underline tabs looked dated). Each tab is a
// rounded-full button: the active pill is filled brand-500 with
// white text, inactive pills are a subtle muted background with
// gray text and a visible hover state, in light and dark themes.
// Responsive: on wide screens the pills sit side by side in a
// row (wrapping, so a long tab list never gets cut off or forces
// page-level sideways scrolling); on a phone the pills stack
// vertically, each full width. Only one tab's content is
// rendered by the caller at a time.
//
// Spacing + divider (0.2.18, Alex 2026-12-11: the gap between
// the tabs and the tab content was different per page — the
// Settings form's flex gap doubled the tab bar's own margin).
// This component owns the WHOLE tabs-to-content spacing: the
// pill row, then a subtle divider directly under it, then the
// content. Uniform everywhere: 8px pills -> divider (mt-2)
// + 8px divider -> content (wrapper mb-2) = 16px total, the
// value the good pages already had. The divider is
// border-gray-200 in light mode, border-gray-800 in dark mode
// (the same TailAdmin border tokens as the sidebar and the
// table row borders). Pages must NOT add their own margin
// between Tabs and the content — the Settings page keeps its
// Tabs OUTSIDE the save form for exactly this reason (the
// form's flex gap would double the 16px again).
export interface TabItem {
  id: string;
  label: string;
}

export function Tabs({
  tabs,
  active,
  onChange,
  label,
}: {
  tabs: TabItem[];
  active: string;
  onChange: (id: string) => void;
  label: string;
}) {
  return (
    <div className="mb-2">
      <div
        role="tablist"
        aria-label={label}
        className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center"
      >
        {tabs.map((tab) => {
          const selected = tab.id === active;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => onChange(tab.id)}
              className={`w-full rounded-full px-4 py-2 text-center text-sm font-medium whitespace-nowrap sm:w-auto ${
                selected
                  ? "bg-brand-500 text-white shadow-sm"
                  : "bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>
      <div aria-hidden="true" className="mt-2 border-b border-gray-200 dark:border-gray-800" />
    </div>
  );
}
