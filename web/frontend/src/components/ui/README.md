# Vendored TailAdmin UI components

The files in `src/components/ui/`, `src/utils/cn.ts` and
`src/icons/` are taken from the **TailAdmin React template**
([TailAdmin/free-react-tailwind-admin-dashboard](https://github.com/TailAdmin/free-react-tailwind-admin-dashboard),
v2.5.1, MIT licence) — **not** from the HTML/Alpine.js template
(`tailadmin-free-tailwind-dashboard-template`), which is a
different project.

Only the components this GUI actually uses were vendored:

- `button`, `card`, `badge`, `table`, `dialog`, `input`,
  `spinner`, `field`, `label`, `alert`, `separator`, `select`,
  `dropdown`
- `utils/cn.ts` (class merging) and the icons the components
  need (`loader-circle`, `x`, `check`, `chevron-down`,
  `chevron-up`, `chevron-right`, `sun`, `moon`, `layout-grid`,
  `users`, `box`, `user-circle`, `gear`, `user`, `log-out`)
- `src/components/ScrollToTop.tsx` (from the template's
  `src/components/shared/scroll-to-top.tsx`)

Selects are the TailAdmin Base UI Select everywhere — never a
native `<select>`: a native select's popup is rendered by the OS
in the device theme and ignores the page theme (on a phone in
system dark mode the popup came out dark on a light page).

A select trigger must resolve its label with a `SelectValue`
render function (e.g. `(value) => languageLabel(value)`), never
a bare `<SelectValue />`: Base UI only registers the items'
labels while the popup is mounted, so a bare value falls back
to the raw value ("de", "user", "starttls") when the popup is
closed.

Own components (not vendored): `Layout`, `DataTable`,
`ConfirmDialog`, `Toast`, `StatCard`, `QrCode`,
`LanguageSwitcher`, `UserAvatar`. `UserAvatar` loads the
logged-in user's avatar from Gravatar
(`https://www.gravatar.com/avatar/<md5>?d=404&s=72`, MD5 in
`src/lib/gravatar.ts`, no new dependency) with the initials
circle as the onError fallback, so addresses without a Gravatar
(e.g. the placeholder superadmin@local) never show Gravatar's
default silhouette. Loading the image sends the e-mail's MD5
hash to gravatar.com.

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

- `dropdown.tsx` — the i18n/RTL `DirectionProvider` wrapper was
  dropped: this GUI is LTR-only (de/en/ru), so no direction
  handling is needed. Everything else is verbatim upstream.
- `card.tsx` — `min-w-0` added to `Card` and `CardContent`.
  Without it, a card used as a grid item refuses to shrink below
  its content's min-content width, so a long `<pre>` line (server
  Status/Logs) pushed the whole page wider than a phone viewport
  (measured 517px at 390px viewport). The `<pre>` itself scrolls
  internally; the card must not grow with it.
- `dialog.tsx` — the overlay is lighter with a stronger blur
  (`bg-black/30` + `backdrop-blur-md`, `dark:bg-black/40`)
  than upstream (`bg-black/50` + `backdrop-blur-xs`,
  `dark:bg-black/70`): over a dark page the upstream scrim read
  as a solid black wall and the page behind the modal almost
  disappeared (seen live on the export modal, 0.2.6). The demo
  site shows the page clearly behind frosted glass; this matches
  the demo, not the free repo's `main` v2.5.1.
