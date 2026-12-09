# Vendored TailAdmin UI components

The files in `src/components/ui/`, `src/utils/cn.ts` and
`src/icons/` are taken from the **TailAdmin React template**
([TailAdmin/free-react-tailwind-admin-dashboard](https://github.com/TailAdmin/free-react-tailwind-admin-dashboard),
v2.5.1, MIT licence) — **not** from the HTML/Alpine.js template
(`tailadmin-free-tailwind-dashboard-template`), which is a
different project.

Only the components this GUI actually uses were vendored:

- `button`, `card`, `badge`, `table`, `dialog`, `input`,
  `spinner`, `field`, `label`, `alert`, `separator`
- `utils/cn.ts` (class merging) and the two icons the components
  need (`loader-circle`, `x`)

Everything else from the template — demo pages, charts, maps,
calendar, kanban, i18n, the full icon set — was deliberately
**not** vendored: it would add ~40 dependencies and hundreds of
files this GUI never uses. The theme in `src/index.css` is a
trimmed copy of the template's theme tokens (brand palette,
theme shadows), with a system font stack instead of a Google
Fonts import so the GUI works without network access.

Our own components live in `src/components/` (Layout, DataTable,
ConfirmDialog, Toast, StatCard, QrCode) and our pages in
`src/pages/`. They use the vendored primitives, never duplicate
them.

## Deviations from the template

- `card.tsx` — `min-w-0` added to `Card` and `CardContent`.
  Without it, a card used as a grid item refuses to shrink below
  its content's min-content width, so a long `<pre>` line (server
  Status/Logs) pushed the whole page wider than a phone viewport
  (measured 517px at 390px viewport). The `<pre>` itself scrolls
  internally; the card must not grow with it.
