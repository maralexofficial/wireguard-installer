// Tabs: the shared tab bar (Settings, Server), in TailAdmin
// style — underline tabs, the active tab in brand-500 text with
// a brand-500 bottom border, inactive tabs gray. The bar scrolls
// horizontally (no-scrollbar) so it works at phone width: tab
// labels never wrap and never get cut off, the page itself
// never scrolls sideways. Only one tab's content is rendered
// by the caller at a time.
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
    <div
      role="tablist"
      aria-label={label}
      className="no-scrollbar mb-4 flex gap-1 overflow-x-auto border-b border-gray-200 dark:border-gray-800"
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
            className={`border-b-2 px-3 py-2 text-sm font-medium whitespace-nowrap ${
              selected
                ? "border-brand-500 text-brand-500"
                : "border-transparent text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-300"
            }`}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}
