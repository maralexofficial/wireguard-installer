# Changelog

All notable changes to this project will be documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.22] - 2026-12-11

### Clients: connection-status filter

Alex, live on the Clients page (2026-12-11, screenshot): "Hier fehlen Filter wie connected / disconnected" — Clients had only the search field; it now has the connection-status select next to it, same pattern as the Users online-status filter:

- **Connection status (All / Connected / Offline)** in the generic FilterBar with the shared `FilterSelect`, combined with the search (AND); the active-count badge counts both, changing either resets to page 0, pagination/count come from the filtered list. Matcher `matchClientStatus` in the shared `lib/tableFilters.ts` (node-checked, incl. search+status combination); a missing `connected` flag counts as offline. Client-side only — the list is already fully loaded, no API change.
- New i18n strings (de/en/ru) for the status label and the All option; the empty-state text now mentions search or filter. Table stays a table on mobile (DataTable unchanged).

## [0.2.21] - 2026-12-11

### List action buttons: left, below the filter bar, above the table

Alex tested 0.2.20 live on node1 on desktop (2026-12-11, screenshots with a red arrow): "der button refresh muss an die markierte stelle! genauso bei users."

- **Server Logs Refresh, Users Add user and Clients Add client** now render in ONE left-aligned action row below the FilterBar and directly above the table — the same spot on every list page, via `DataTable`'s new optional `actions` prop. No list action sits top-right in the page header anymore. Button style, labels and permissions are unchanged (Add client stays `clients:create`-gated).
- **Inventory:** the only top-right page actions left are not list actions and stay in the header — Server Sync/Start/Stop/Restart (lifecycle for the whole page) and ClientDetail Back/Revoke. Audit Apply/Reset live inside its FilterBar form; Dashboard "show all" is a card footer link; Account/Security/Settings buttons are form/card actions.

### Users: online-status and role filters

"auf der users seite nutzen wir scheinbar auch andere filter??? können wir dort noch zb online status filter?" — Users had only the search field; it now has the richer set, all in the generic FilterBar with the shared `FilterSelect`:

- **Online status (All / Online / Offline)** and **role (All / superadmin / developer / manager / user)**, next to the existing search; the active-count badge counts all three. Matchers `matchUserStatus` / `matchUserRole` live in the shared `lib/tableFilters.ts` (node-checked).
- **Online definition:** a GUI user is online with at least one active session — not expired and not revoked (token hash in the revocation list, or issued before the user's last password change/reset). The session registry is Express-side, so Express derives the boolean (`onlineUsernames` in `web/server/lib/sessions.js`, functionally checked in `tests/sessions-check.js`) and adds `online` to each user in the `GET /api/users` response. Only the boolean is exposed — no session details — and the `users:read` permission model is unchanged.
- New i18n strings (de/en/ru) for the status label/options and the All-roles option.

### Client detail: Details | History tabs

"Clients brauchen die tabs .." — `/clients/:name` no longer stacks Details + Client profile + History; it uses the shared `Tabs` component with `?tab=` persistence (`usePersistentTab`), stacked full-width pills on mobile like every tabbed page:

- **Details tab:** the details table + client profile/QR card, side by side on desktop as before.
- **History tab:** range selector (7/30/90 days), stats, traffic chart, last connections with their standalone FilterBar.
- Back/Revoke stay header actions; no content lost, no behaviour change beyond the tab presentation. Tab labels reuse the existing Details/History strings (no new i18n keys).

### Loading spinner: colored, centered, labeled, customizable

Alex, same desktop test (2026-12-11, Settings "Loading..." and Audit table spinner screenshots): "Die loading spinner bekommen wir auch schöner hin!" (Material Tailwind colored spinners as reference, "eventuell mit appareance setting unter app einstellungen!"), refined: "vorallem mittig und mit etwas info .. was versucht wird zu laden .. vielleicht sowas wie prozent innerhalb des spinners wenn möglich .. natürlich alles anpassbar".

- **ONE generic `Spinner`** (`components/ui/spinner.tsx`, reworked in place — no second component): a colored border ring, customizable per usage with `size` (sm/md/lg), `label`, `percent` and a per-usage `color` override. With a label it renders **centered** in its area, label below the ring.
- **Every loading state unified** (inventory suite-asserted: `animate-spin` exists only in the Spinner): app start, Settings, Audit, Users, Clients, ClientDetail + history, Dashboard, Server details, Account, Security, Sessions list, 2FA setup and Forgot-password are centered with a label saying WHAT is loading ("Loading settings…", "Loading audit log…", …, i18n de/en/ru); the login submit button uses the small inline variant. No page keeps its own spinner markup.
- **Percent inside the ring** renders as a determinate arc + percentage, but ONLY when a caller passes real progress — no current caller has any (plain API loads), so they show the indeterminate ring + label. Never a fake/animated percentage.
- **`SPINNER_COLOR` appearance setting** (Settings → Appearance, superadmin, live preview): fixed palette brand blue (default) / green / red / amber / violet / cyan, theme-safe in light + dark. Plumbed per the 0.2.13 lesson — agent EDITABLE validator, `PUBLIC_KEYS`, both config key lists, defaults `brand` — and exposed via public `/api/branding` (`spinner_color`) so it applies pre-login; applied as the `--spinner-color` CSS variable and cached in localStorage for the first paint. Unknown values are rejected on save (400) and fall back to brand in the frontend resolver if hand-edited. Round-trip suite-tested (save → settings read-back → branding).

**Not verifiable here:** no browser exists in the build VM, so the action-row placement, the Users filter bar, the client tabs at 390px and the spinner look/centering could not be seen rendered — only source-level assertions plus the node checks. Live verification on node1 stays owed.

## [0.2.20] - 2026-12-11

### Live console: filters in the generic FilterBar

Alex tested 0.2.19 live on node1 on his phone (2026-12-11, screenshot of the Server Live console tab) and asked: "Warum ist hier der Filter nicht einblendbar bzw ausblendbar ..? So wie auf den anderen Seiten? Filter soll nur am PC bzw auf grossen Displays offen sein." The console's filter controls were always expanded on mobile — the one place that did not use the generic collapsible `FilterBar`.

- **Services + Level + Apply/Reset now live in the SAME generic `FilterBar`** (`FilterSelect` fields, no new component): collapsed behind the "Filter" disclosure with an active-count badge (non-default pending service/level selections) on mobile, always open side-by-side in flex on desktop — exactly the behaviour of Audit/Clients/Logs/Users/Sessions. The toggle label reuses the existing Logs "Filter" string (de/en/ru, no new i18n keys).
- **Pause / Clear / Auto-scroll and the Connected badge stay always visible** below the FilterBar — they are stream controls, not filters, and are never hidden in the collapsible box.
- **Apply/Reset semantics unchanged:** pending selections, Apply disabled while nothing is pending, Reset restores gui,agent / info, applying clears the lines (and collapses the box on mobile, like Audit).
- **Filter-control inventory:** every list filter in the frontend now uses the generic FilterBar (Audit, Clients, Server Logs, Users, Sessions, ClientDetail history, Live console). All remaining `Select`/`Input` usages are form fields (settings, account, create/edit dialogs, login, language switcher), not list filters; no search input exists outside the generic `FilterSearch` (suite-asserted).
- **Not verifiable here:** no browser exists in the build VM, so the collapsed console filter at 390px and the open bar on desktop could not be seen rendered — only source-level assertions. Live verification on node1 stays owed.

### Mobile drawer: hamburger toggles open AND closed

Alex tested live on node1 (2026-12-11, screenshot of the open mobile drawer on /account): "Sidebar lässt sich über das Icon zwar öffnen aber nicht mehr schließen. Das muss genauso gehen wie klick außerhalb, der geht."

- **Root cause:** the mobile hamburger handler only ever set the drawer state to open (`setDrawerOpen(true)`); the header (`z-50`) already sat above the drawer backdrop (`z-40`), so the button was reachable — it just never closed anything.
- **Fix:** the hamburger now toggles (`toggleDrawer`, functional state flip), with the label following the state (Menü öffnen / Menü schließen) and `aria-expanded` exposed. The backdrop click still closes exactly as before; desktop collapse behaviour is unchanged.
- **Where the states live:** the mobile drawer open state is in-memory React state only (not persisted, resets closed on every load); only the desktop collapsed state persists in `localStorage` (`wg-sidebar-collapsed`).

## [0.2.19] - 2026-12-11

### Sidebar: TailAdmin icon-rail collapse on desktop

Alex clarified the sidebar point after the 0.2.18 audit (2026-12-11, reference screenshots of both TailAdmin states): in the TailAdmin preview the sidebar collapses on the PC to an icon-only rail — "diese sich auch am PC einklappen lässt und dann nur die Icons der Kategorien zeigt". The 0.2.18 audit had deliberately left the icon-collapse unimplemented; Alex explicitly wants it.

- **Desktop only (xl and up).** The header hamburger toggle collapses the 290px sidebar to the 90px icon-only rail and expands it again, with the template's width transition; the content padding follows. Collapsed: logo icon only (no wordmark), section headings become the template's "..." marker, category icons stacked vertically, the active category icon in a filled brand pill, all other icons plain muted, labels as tooltips. Expanded: logo + wordmark, section labels, icon + label items with the template's pale `menu-item` active state. Nav content (Menü / Verwaltung / Konto) and permission gating are identical in both modes; no submenus, no "NEU" badges (nothing to show). No new component — the one sidebar renders in two presentations.
- **Mobile unchanged** (Alex 2026-12-11: "Mobil ist es aber nach wie vor so wie es war! Das mit den Icons ist nur am PC .. bzw auf grossen Displays"): the slide-over drawer via the header hamburger always renders expanded. The collapse is gated behind the desktop breakpoint, so a persisted collapsed state can never appear at phone width — collapse on the PC, open on the phone, the drawer behaves normally.
- **Persistence:** the collapsed state is stored in `localStorage` (`wg-sidebar-collapsed`, new `lib/sidebarState.ts` with a node-checked round-trip) — a device/view preference, NOT one of the server-bound account settings like language/theme (0.2.16). Missing or unreadable storage means expanded.
- New i18n strings `collapseSidebar` / `expandSidebar` (de/en/ru) for the toggle label; tooltips reuse the existing nav labels.
- **Not verifiable here:** no browser exists in the build VM, so the collapsed rail on desktop and the drawer at 390px could not be seen rendered — only source-level assertions plus the persistence round-trip. Live verification on node1 stays owed.

## [0.2.18] - 2026-12-11

### Native date/time inputs match TailAdmin (app-wide `color-scheme`)

Alex tested 0.2.17 live on node1 in the desktop browser (2026-12-11, screenshots) and reported that the Audit From/To date/time inputs do not look like TailAdmin: the picker icons are black and barely visible on the dark inputs, and the popups do not look like the TailAdmin demo ("Date Picker Input" / "Time Select Input").

- **Root cause:** the app never told the browser its theme, so the native controls rendered with the light colour scheme — black calendar/clock indicator on a dark input, light popup in dark mode. The inputs themselves were already the shared TailAdmin `Input` (same background, border, radius, padding, focus ring as every text input); only the native indicator/popup was wrong.
- **Fix, in ONE place (`web/frontend/src/index.css`, `@layer base`):** `:root { color-scheme: light; }` and `:root.dark { color-scheme: dark; }`. The `.dark` class is toggled on `<html>` by `lib/theme.ts` (user theme, else `APP_THEME`, else light; "auto" follows the OS), so the scheme follows the resolved theme automatically — in light AND dark mode, app-wide, for date/time inputs and any future native control. The icon colours ALWAYS follow the theme, in BOTH directions (Alex 2026-12-11: "die icons farben müssen sich immer nach dem theme richten!!"): light mode renders dark icons, dark mode renders light icons, switching the theme flips them — never a fixed colour, never a one-way fix. No per-page rules: grep confirms no date/time styling exists outside `index.css`.
- **Deliberately NO `filter: invert()` on `::-webkit-calendar-picker-indicator`:** under `color-scheme: dark` Chromium already renders the indicator light; an invert would flip it back to black.
- **Not verifiable here:** no browser exists in the build VM, so the fix could not be seen rendered in either theme — only the built CSS was checked for the rules. Live verification on node1 (dark + light theme, phone + desktop) stays owed.

### Tabs: uniform spacing + subtle divider, owned by the shared component

Alex (2026-12-11, screenshots of the Settings and Server tabs with the gap marked): on some pages the gap between the tab row and the tab content is too big, on others it is good — and there should be a subtle border under the tabs.

- **Root cause:** the tab bar's own `mb-4` (16px) was the gap on Account/Security/Server — but on Settings the Tabs lived INSIDE the save form (`flex flex-col gap-4`), so the form gap stacked on top of the tab bar's margin: 32px there vs 16px everywhere else.
- **Fix, in ONE place (shared `Tabs` component):** the component now owns the whole tabs-to-content spacing — pill row, then a divider directly under it (`mt-2`, `border-b border-gray-200` in light mode, `dark:border-gray-800` in dark mode — the same TailAdmin border tokens as the sidebar and table row borders), then the content (`mb-2`). Uniform everywhere: 8px pills → divider + 8px divider → content = 16px total, the value the good pages already had.
- **Settings restructure:** the Settings `<Tabs>` moved OUT of the save `<form>` (it is navigation, not a form control; the form keeps the alerts, the tab Cards and the save button), so the form's flex gap can no longer double the spacing. No other page needed a change — all four tabbed pages (Settings, Account, Security, Server) render the shared `Tabs` with nothing between it and the content.

### Header, sidebar, user menu: TailAdmin layout as-is

Alex (2026-12-11, 5 screenshots: TailAdmin demo vs our GUI) noticed deviations in the user menu and the navigation — and his standing expectation is that the GUI uses EVERYTHING from the TailAdmin layout as-is, not custom lookalikes. Standing rule from now on (also in `docs/GUI.md`): use the template's layout components (header, sidebar, dropdowns) as they are; do not rebuild them custom.

- **Header theme toggle — aligned.** The header now has the template's sun/moon toggle (SunIcon in dark mode, MoonIcon in light mode, same as the login page). It cycles Hell -> Dunkel -> Automatisch (same cycle and labels as the login page) and saves the SERVER-bound user preference via `api.updatePreferences` — a shortcut for the same setting as Account > Darstellung, not a second one. Prefs are re-read when the user menu opens and before each cycle, so an Account-page change never leaves the header stale. (This partly reverses the 0.2.10 "Topbar ist mir zu voll" cleanup, on Alex's order.)
- **User menu — aligned.** The dropdown header shows name (display name, else username) + e-mail (was username + role), then "Profil bearbeiten" (`/account?tab=profile`), "Kontoeinstellungen" (`/account`), a "Sprache" submenu (the template's `DropdownMenuSub` + `RadioGroup` / `RadioItem`, Deutsch / English / Русский with a check on the current language — same server-bound preference, applied immediately, no localStorage write), and "Abmelden". New i18n keys `userMenu.editProfile` / `userMenu.accountSettings` (de/en/ru).
- **Sidebar — audited, no change.** Grouped nav with section labels, icons and the template's `menu-item` active state — already the template's structure. No collapsible submenus (no page has children), no "NEU" badges (nothing to badge), always expanded (the template's icon-collapse is intentionally not implemented).
- **Deliberately left out (no dead UI without a feature behind it):** no notification bell (no notification data, no notifications system in this version), no topbar search (no search feature behind the field), no "Support" item (no support target).

## [0.2.17] - 2026-12-11

### Audit filters: collapsible on mobile, split date + time, 12-hour defaults

Alex tested 0.2.16 live on node1 on his phone (2026-12-11, 8 screenshots) and reported that the Audit filter block takes most of the phone screen, and that the combined `datetime-local` wheel annoys him on Android.

- **Collapsible filter box:** the filters live in the generic `FilterBar` — on small screens the box starts COLLAPSED behind a "Filter" disclosure button (with the number of active filters as a badge when any are set) and expands on tap; from the `sm` breakpoint up it is ALWAYS OPEN, fields side-by-side in a flex row with wrapping. The expanded state does not break the table below.
- **From/To split into four native inputs:** From date (`type=date`), From time (`type=time`), To date, To time. The native pickers open separately (calendar for dates, clock for times). The API contract is unchanged — the frontend still sends ISO from/to to the existing endpoint.
- **Smart defaults (the rules, exactly):** the default window is the **last 12 hours** (From = now−12h, To = now, pre-filled when the page loads — "Statt 6 lieber 12 Stunden", Alex 2026-12-11). Editing ONLY a time keeps the current date (today) for that side. Editing ONLY a date keeps the 12-hour span (the times stay as they are, only the day moves). A partial edit never silently widens the window to a whole day and never jumps to a wrong date. The rules live as pure helpers in `web/frontend/src/lib/auditFilters.ts` and are unit-tested (`tests/audit-filters-check.js`, incl. the midnight crossing).
- **Filters apply on submit** (no request per keystroke), as before; Apply collapses the box on mobile. Reset restores fresh 12-hour defaults (not empty fields).

### Generic Filter + Pagination components (opt-in per table)

Alex (2026-12-11): "Filter Components und pagination Components generisch und table erbt das dann. So kann man Filter und pagination auch ohne Tabelle nutzen." — and: "Und vor allem sieht alles gleich gut aus :)".

- **New standalone components** (usable with or without a table): `FilterBar` (collapsible mobile behaviour, `FilterSearch` + `FilterSelect` field blocks) and `PaginationControls` (page controls + per-page select 25/50/100, the Audit pattern). Shared hooks `usePagination` + `useFilter`; pure helpers in `web/frontend/src/lib/pagination.ts` and `web/frontend/src/lib/tableFilters.ts` (unit-tested in `tests/table-helpers-check.js`).
- **`DataTable` composes them through optional `filters` / `pagination` props** — opt-in per table, never forced. A plain `DataTable` has neither. Pages must NOT restyle the shared components locally: same filter bar, same pagination controls, same spacing and behaviour everywhere.
- **Inventory — opted in (long, growing lists):** Audit (server-side, default 50/page), Clients (search by name/IP — the proof case: the old search-only page now has the same Filter box, Pagination and per-page select as Audit), Server Logs (search over time/source/message + source SELECT over the distinct parsed sources), Users (search by username/e-mail/role; the redundant outer Card with its duplicate title is gone), Sessions (search by device/browser/OS/IP, inside the shared `SessionList` — `idPrefix` keeps ids unique across instances), ClientDetail history (standalone `FilterBar` WITHOUT a table over the last connections, capped at 5, no pagination).
- **Left out, deliberately:** Server Details (fixed Eigenschaft | Wert property list — Alex 2026-12-11: "Nichts ändern"), ClientDetail details table (fixed property list), Dashboard summaries (bounded lists linking to the full pages).

### Live console: connecting + error states, Apply/Reset filters

- **Connect-on-open, honestly shown:** the console auto-connects when the tab opens (EventSource, as before — the "Disconnected" in Alex's screenshot was the misleading initial state, not a missing connect). The initial state is now "connecting" (warning badge) until the first `onopen`; a stream that never opens shows a visible error ("Der Stream konnte nicht geöffnet werden…") with a Retry button that creates a fresh EventSource. A drop after a successful connect goes back to "connecting" (EventSource retries by itself).
- **Apply + Reset for the console filters** (Alex approved 2026-12-11): Service and Level are PENDING selections — changing a select no longer restarts the stream immediately. "Apply filters" applies the pending values and restarts the stream; "Reset filters" restores the defaults (gui,agent / info) and restarts with those. Same button styling as the Audit page (Apply primary, Reset outline); Apply is disabled while nothing is pending. Applying clears the lines (a fresh stream replays its own backlog). Pause/Clear/Auto-scroll behaviour unchanged.

### Audit: actor "system", installer/updater/migrator rows, details modal

- **Empty actor renders as "system"** (was "—"). Rows written without a user (token actions, rejected identities, pre-fix server actions) are system rows, not nameless ones. The stored value is unchanged; only the display maps `""` → `system`.
- **Installer / updater / migrator are recognizable actors now:** `install.sh` writes an `install` row (actor `installer`, `version=<version>`) when an install finishes; `update.sh` writes an `update` row (actor `updater`, `from=<old> to=<new>`); `wireguard migrate` writes a `migrate` row (actor `migrator`, managed/unmanaged/skipped counts). They wrote no rows at all before (`cli_audit` in `lib/agent.sh` existed but was only used for token actions). All three are best-effort and never fail the install/update/migration. `update.sh` sources the freshly installed `lib/agent.sh` + `lib/common.sh` (pure function definitions) instead of duplicating the INSERT.
- **Agent calls pass the real username as client** where they used to pass `''` with `by=<user>` buried in the detail string: `settings-change`, `settings-restart-services`, `smtp-password-change`, `server-*`, `sync`. Rows where the client is the SUBJECT (user-create, user-delete, …) keep `by=` in the detail — the modal shows it as a pair.
- **Details column REMOVED from the table; per-row action button opens a modal** with the entry's details as a clean key/value list (Time / Actor / Action as a header, then the pairs) — not one long string. The audit logger was adapted for this: new rows MAY store a JSON object string (settings-change stores the changed keys as `{"APP_TITLE": "MX WG", …}`), legacy string rows parse best-effort (`key=value` tokens, spaces join the previous value) with a raw fallback — nothing is ever dropped. The modal works at 390px (scrollable content, close button). No token material is involved: the fingerprint rule is unchanged (stderr only, never the DB), and `updateSettings` cannot carry secrets (the SMTP password is rejected there and lives in its own file).

## [0.2.16] - 2026-12-11

### Audit-Log-Seite (GUI viewer for the existing audit data)

The data has existed since the beginning — `agent/lib/audit.js` writes every mutating action to `audit.db` (`audit_log`: id, action, client, detail, created_at) — but there was no API endpoint and no GUI page. The gap is closed now.

- **New page `/audit` (superadmin only):** real table (mobile-first, horizontally scrollable — never cards), columns Zeit / Akteur / Aktion / Details, filters (action dropdown with exactly the actions the backend reports, free-text search over actor/details, from/to dates), per-page 25/50/100, pagination. Sidebar entry in the admin group, visible only with the new `audit:read` permission.
- **Agent:** `GET /api/v1/audit` (`audit:read`, Dual-Check as usual). Reads `audit.db` read-only via the sqlite3 CLI, like the history reader. Pagination (`limit` default 50, clamped 1..200, `offset` ≥ 0) and filters are validated server-side: `action` must exactly match an action already in the table (the allowlist IS the data), dates must parse (from > to → 400), no SQL is ever built from raw client input. `created_at` is normalised to ISO — the table stores two formats (agent `'YYYY-MM-DD HH:MM:SS'` UTC, CLI ISO with `T`/`Z`) and range comparisons normalise with `REPLACE()`.
- **Display rule:** the stored `client` column is shown as-is; it contains no token material — the token fingerprint (5th argument of `audit()`) only ever goes to the agent's stderr line, never into the database (verified in `agent/lib/audit.js`).
- **Permission:** new canonical permission `audit:read` (28th — the list actually had 27 before it; the old "28" in the docs was wrong). Granted explicitly to superadmin in the role map (superadmin has `*` anyway; the explicit row makes it show in seeded `role_permissions` rows and role listings). Documented in `docs/SECURITY.md`.

### Live-Konsole (SSE live tail of the services)

Alex (2026-12-11): a real live view of `wireguard-gui` + `wireguard-agent` as a running stream, with level filter and pause — so the next EACCES crash is visible in the GUI instead of needing journalctl.

- **New "Live-Konsole" tab on the Server page** (persists via `?tab=` like the other tabs): service selector (both / GUI / Agent / wg-quick), level filter (all 8 syslog levels, default info), Pause/Fortsetzen, auto-scroll toggle (on by default; scrolling up pauses it until scrolled back to the bottom), Clear, 500-line cap (oldest lines dropped), connection badge (Verbunden / Getrennt / Beendet). Monospace scrollable view, mobile-first.
- **Agent:** `GET /api/v1/logs/stream` spawns `journalctl -f -u wireguard-gui -u wireguard-agent` (and `wg-quick@<iface>` when requested — the unit name comes from `config.WG_IF`, no invented names), with a ~100-line backlog on connect and a 25 s heartbeat. The journalctl child is killed on client disconnect (no orphaned processes); the per-client buffer is bounded. Level filter is `journalctl -p` against the syslog allowlist. Every streamed line is sanitised: lines containing `PrivateKey` are dropped, `password|passwd|secret|token|privatekey` key=value pairs are redacted to `key=***` (the `actor=` fingerprint is a hash prefix, not a secret, and is kept).
- **Express:** SSE proxy with cookie auth + the SAME permission the Server Logs tab uses (`server:logs` — no new permission). No timeout, chunks piped through, fetch aborted on browser disconnect.
- **Reconnect:** `EventSource` reconnects automatically after a drop; the badge shows the state. A reverse proxy in front of the GUI must not buffer this endpoint (`proxy_buffering off`) — see `docs/GUI.md`.
- **Not tested live:** the SSE stream itself was never run against a real journal in this build (no systemd journal in the sandbox) — the argument construction, query validation and line sanitising are unit-tested; the live stream is verified on node1 after deployment.

### Tabs restyled to pills (responsive)

Alex (2026-12-11 02:07–02:08 CET) did not like the underline tabs. The shared `Tabs` component is now pill-style: each tab is a rounded-full button, the active pill filled brand-500 with white text, inactive pills on a subtle muted background with gray text and a visible hover state, readable in light and dark themes. Same component API (no caller changes), same aria roles. Responsive: on wide screens the pills sit side by side in a row (wrapping, so a long tab list never gets cut off or forces page-level sideways scrolling); on a phone they stack vertically, each pill full width. All tabbed pages get the new look at once (Settings, Account, Security, Server — including the new Live-Konsole tab). The 390px phone check is owed live on Alex's phone after deployment.

### Language and theme: user preference vs app default (symmetric model)

Alex (2026-12-11 02:13–02:16 CET) found that Account > Appearance > Language and Settings > General > Language were THE SAME control — they are now two different things, and theme follows the same model as language.

- **USER language/theme:** per-user, stored with the user data in `users.db` (`language` / `theme` columns, added by migration — old rows gain them, '' = app default). Edited on Account > Appearance ("Deine Sprache" / "Dein Theme", each with an "App-Sprache" / "App-Theme" option). The hints say they apply only to this user's own account. Saved server-side through the own-account update path (agent validates against allowlists; no special permission beyond being logged in, for one's own prefs; Dual-Check as usual).
- **APP defaults:** new `installer.conf` keys `APP_LANGUAGE` (default `en`, de/en/ru) and `APP_THEME` (default `light`, light/dark/auto), superadmin only via the settings API. `APP_LANGUAGE` lives on Settings > General ("Standard-Sprache der App"), `APP_THEME` on Settings > Appearance ("Standard-Theme der App"). The hints say they are the app-wide default, NOT per-user (login page + users without their own setting).
- **Resolution order (same for both):** logged in → user value, else app default when the user chose app/empty; before login (login page) → app default; final fallback en / light. The unauthenticated `GET /api/branding` now also returns `app_language` + `app_theme` (app title + logo as before, nothing sensitive).
- **One-time adoption:** a user with a stored `wg-lang` / `wg-theme` in the browser and no server value yet gets the local value adopted into their user record on the first login after 0.2.16. An existing server value is never overwritten with a local one. `localStorage` is then only the adoption source — it is NOT the pre-login fallback anymore, and resolved values are deliberately NOT mirrored back into it (mirroring would re-adopt on the next login and silently turn "follow the app default" into a frozen personal value).
- **LanguageSwitcher:** kept only on the login / forgot-password pages as a temporary pre-login choice — it changes the language in memory and never persists (persist={false}). The theme toggle on the login page is likewise temporary (local state only).

## [0.2.15] - 2026-12-11

### Settings save broke the GUI's read access to installer.conf (TRUST_PROXY "not sticking" + restart leaving the GUI down)

Live incident on node1 (2026-12-11 ~00:24 CET, Alex): after updating to 0.2.14 he set TRUST_PROXY to "yes" in Settings → Server. The UI said "saved", but the value fell back to "no" on reload; after pressing "Apply restart" the GUI did not come back at all and had to be started manually with `wireguard gui on`.

- **Root cause (ONE bug, two symptoms):** `writeConfig` in `agent/lib/settings.js` rewrote `installer.conf` atomically with a fresh 0600 root-owned temp file (`fs.writeFileSync(tmp, ..., { mode: 0o600 }); fs.renameSync(tmp, file)`). The installer grants the unprivileged backend user read access (`root:wireguard-gui 0640`, `lib/web.sh` `_web_grant_secret_access`), and the rename destroyed that grant — after ANY GUI settings save, the Express backend could no longer read `installer.conf`. The save itself worked (the file really said `TRUST_PROXY=yes`): (1) GET `/api/settings` catches the read error and silently falls back to the startup config, so the form showed the old value; (2) the backend's STARTUP read has no fallback — `loadConfig()` throws and the process exits 1 — so after the restart the GUI crashed in a loop (`EACCES: permission denied, open '/etc/wireguard/installer.conf'`, 9x in the journal 23:24:46–23:25:28 UTC) until `wireguard gui on` re-granted the file (23:25:30 UTC). The restart flow itself (`systemctl restart wireguard-gui wireguard-agent`) was fine and needed no change. The suite missed it because every test runs as a single user, so a 0600 file stays readable.
- **Fix:** `writeConfig` now preserves the replaced file's mode and owner/group (stat before the rewrite, `chmod`/`chown` on the temp file before the rename); when the file does not exist yet it falls back to the install canonical 0640 `root:wireguard-gui`. A failed grant is logged loudly to stderr instead of failing the save. Audit of the agent's other atomic rewrites: `wg0.conf` (0600, holds the server private key; the GUI only reads it via the agent), the SMTP password, the TOTP key and the users.db marker are all agent-only and correctly 0600 — only `installer.conf` needed the fix.
- **No more silent fallback:** when the Express GET fresh-read of `installer.conf` fails, the backend now logs a warning with the error instead of silently serving stale startup values.
- **Regression test:** in `test_gui_api`, the install-time grant (`root:nogroup 0640`) is simulated and a settings save must preserve mode and group, an unprivileged read (user `nobody` standing in for `wireguard-gui`) must still see the saved value, the GET read-back must return it, and a GUI startup-style read (`loadConfig()` as the unprivileged user) must succeed. Same assertions for the `IP_FORWARDING` save (same `writeConfig` path). The test fails on the 0.2.14 tree (mode 600, group root, unprivileged read denied) and passes on 0.2.15.

### Tabs survive a reload (active tab in the URL)

Alex (2026-12-11 00:24 CET): reloading any tabbed page reset to the first tab. Two pages only read `?tab=` once on mount (deep links) and none of them wrote it back.

- **Fix:** new shared hook `usePersistentTab` (`web/frontend/src/lib/usePersistentTab.ts`): the active tab lives in the URL (`?tab=<id>`) on all four tabbed pages (Settings, Account, Security, Server) — a reload keeps the tab, the URL is shareable, and the existing deep links keep working. An unknown tab id, or an id of a tab the user cannot see (permission-gated Settings tabs), falls back to the default tab, never a blank page. Tab changes use `replace`, so switching tabs does not fill the browser history. Choice documented in `docs/GUI.md` (URL over localStorage: shareable + deep-linkable).
- **Tests:** new `test_tabs_persist_in_url` (hook + all four pages + old read-only deep-link effects removed + invalid/hidden-tab fallback).

### Readable labels for the yes/no selects

The TRUST_PROXY and IP_FORWARDING selects showed the raw "yes"/"no" in the trigger — they now show readable labels ("An"/"Aus", en/ru equivalents, same pattern as the 0.2.14 policy dropdown); the stored values stay `yes`/`no`.

## [0.2.14] - 2026-12-10

### Fix the 0.2.13 upgrade lockout: migrate users.db at agent startup

Live incident on node1 (2026-12-10 ~23:26 CET, Alex locked out of the GUI): after updating to 0.2.13, GUI login failed with "Invalid username or password" even though the password was correct, and `wireguard user reset-password superadmin` failed with `Error: in prepare, no such column: totp_secret`. The running agent was 0.2.13, but `/etc/wireguard/users.db` had no `totp_*` columns.

- **Root cause:** `migrateUsersSchema` only ran inside `ensureUsersDb`, which only write paths call (create/delete/update user, `ensureSuperadmin`, TOTP functions). It never ran at agent startup and never on read paths — so on an existing pre-0.2.13 database the first post-upgrade read (GUI login via `getUser`, CLI reset via `getUser`) failed, and since the login failed, `recordLoginAt` never ran either, so nothing ever healed it. The same latent flaw applied to every future column (and `is_master` from 0.2.5 only healed by luck via a later write path). The suite missed it because tests use fresh databases; no test ever exercised an upgrade from an old-schema database.
- **Fix:** the agent now migrates `users.db` at startup (`agent/server.js`, before listening), and the user read paths (`getUser`, `getUserById`, `getUserByEmail`, `listUsers`, `countUsers`) migrate as a safety net first — at most once per process, via a shared promise, so the per-request `getUserById` does not pay for a full ensure on every call. A failed startup migration is logged loudly and the agent still starts (health and non-user endpoints stay available); user reads retry the migration, so a transient failure heals without a restart. Logins fail closed until the migration succeeds.
- **Regression test `test_users_schema_upgrade`:** builds a 0.2.12 database (no `totp_*` columns/table, and no `is_master` either, to cover the 0.2.5 path), then proves all three migration triggers — agent startup migrates before the first login (200, full user record), the CLI migrates on a read path (`reset-password` prints a token, `2fa status` and `list` work), and a plain `getUser` migrates with no agent involved. The test fails on the 0.2.13 tree (login 401, reset-password "no such column", nothing healed) and passes on 0.2.14.

### Two-factor setup as a stepped modal + readable policy labels

Alex (2026-12-10 23:44 CET, phone screenshots of the live 0.2.13 2FA UI): the policy field showed the raw values "optional" / "required-all" / "required-roles", and the inline setup on the Security tab should become a stepped modal like the password-change modal.

- **Policy dropdown:** Settings → Security now shows readable labels ("Freiwillig (pro Benutzer)" / "Pflicht für alle Benutzer" / "Pflicht pro Rolle", en/ru equivalents); the stored values stay the raw `optional` / `required-all` / `required-roles`.
- **Setup modal (4 steps, like the password-change modal):** 1. current password — verified server-side by `setup/start` before any secret exists (missing → 400, wrong → 401), so a stolen session alone cannot enrol a second factor; 2. QR code + manual key, masked by default with a reveal toggle and a copy button; 3. 6-digit code from the app — confirm activates 2FA (existing server state machine unchanged: secret encrypted, backup codes minted, other sessions revoked); 4. backup codes with copy-all + .txt download and a required "I saved the backup codes" checkbox gating Finish. 2FA is activated at step 3, step 4 is the mandatory backup-code confirmation — closing the modal after step 3 leaves 2FA active (the codes were shown and can be regenerated). The login forced setup keeps the inline wizard (no password step — the pending login token proves the password was just verified).
- **Tests:** `test_twofa` / `test_twofa_gui` pass the current password to `setup/start` and assert the 400/401 gate; `test_twofa_gui` also asserts the modal source-level (dialog, step state, masked key, reveal/copy, checkbox gating the Finish button) and the policy dropdown label form.

## [0.2.13] - 2026-12-10

### Two-factor authentication (TOTP), optional per user, mandatory by policy

Alex (2026-12-10 22:16 CET): "optional pro nutzer aber ich möchte das man im gui einstellen kann das es auch pflicht ist für alle nutzer... oder zb pro rolle aktivierbar.." — plus TOTP via authenticator app, QR setup on the Security page, backup codes for emergencies, CLI reset if the device is lost.

- **TOTP setup (`/security` → Zwei-Faktor-Authentifizierung):** the "in Vorbereitung" tab is now the real 2FA tab — status (enabled/disabled, required by policy or optional), setup wizard (QR code + manual key, confirm with a code from the app), backup codes shown ONCE (10 codes), disable (current password + valid code) and backup-code regeneration (TOTP code only). Enabling or disabling revokes the user's other sessions (the current one stays).
- **Login second step:** password OK + 2FA enabled → the login page asks for the 6-digit code (or a backup code, consumed on use) before any session exists. Password OK + policy requires 2FA + none set up → the login forces the setup (QR + code confirm, backup codes shown once) with no skip. The login API signals the state machine clearly (`twofa_required` / `twofa_setup_required` + `pending_token`, all HTTP 200) so the Android app can implement the second step later — the contract is in `docs/AGENT.md`.
- **Policy (superadmin, Settings → Security):** `optional` (default — existing behaviour unchanged), `required-all` (every user must set up 2FA at their next login) or `required-roles` (per-role toggles for superadmin, developer, manager, user). Stored as `TWOFA_POLICY` / `TWOFA_REQUIRED_ROLES` in `installer.conf`, effective immediately, no restart. Enforcement is Dual-Check: Express checks first, the agent re-checks authoritatively on every login. A policy flip to required leaves existing sessions working until their next login (no forced re-auth).
- **Storage:** TOTP secret AES-256-GCM-encrypted in `users.db` (key file `<base>/totp-key`, mode 600, created on first use, never overwritten; a wrong-length key file fails closed). Backup codes stored only as SHA-256 hashes, one-time use. Secrets, codes and backup codes are never logged and never appear in audit log details (only `two-factor-enabled` / `two-factor-disabled` / `two-factor-backup-codes`).
- **Rate limiting:** failed TOTP codes share the failed-login limit (5 per username per 10 minutes → 429).
- **CLI recovery:** `wireguard user 2fa status <username>` and `wireguard user 2fa reset <username> --yes` (refuses without `--yes`).
- **New canonical permission `two-factor:update` (28 total):** held by every role, structural own-account scope — a user manages 2FA only for their own account.
- **i18n:** full de/en/ru strings for the 2FA tab, the policy tab and the login second step (`security.json`, `settings.json`, `auth.json`).

## [0.2.12] - 2026-12-10

### i18n interpolation fix, client detail label, logo preview hint

- **i18n placeholders fixed (live bug, Alex 2026-12-10, phone screenshot of the password modal):** the modal showed "Schritt (step) von 3" instead of "Schritt 1 von 3" — the app's i18n config uses i18next's default `{{var}}` placeholders, but four keys per language used single-brace `{var}`, which i18next renders literally. Fixed all 12 strings (de/en/ru): `security.sessions.revokeTitle` (`{device}`), `security.password.modal.stepOf` (`{step}` — the reported bug), `users.sessions.revoked` and `users.sessions.revokeTitle` (`{username}`). The suite now fails on any single-brace placeholder in any locale file (`tests/i18n-check.js`), so this class of bug cannot ship again.
- **Client detail description (Alex 2026-12-10: "WireGuard-Peer — kein GUI-Benutzer. Sinnloser Text. Ersetzen durch WireGuard Peer User"):** `clients.detail.description` is now "WireGuard Peer User" in all three languages.
- **Logo preview hint corrected:** `settings.appearance.previewHint` still said the "W" lettermark is shown when no logo URL is set — wrong since 0.2.11 retired the lettermark for the shield default logo. It now says the default logo (shield) is shown instead; `docs/CONFIGURATION.md` (`APP_LOGO_URL`) fixed the same way.

## [0.2.11] - 2026-12-10

### Account tabs and dedicated security page (sessions, password change)

Alex (2026-12-10, screenshots of `/account`): "Das gehört noch alles zu account aber mit tabs! .. Sitzungen ist Sicherheit für den User .. eine eigene seite .. auch mit tabs .. dort wird es auch noch 2 Faktor Authentifizierung geben!" and "also der password ändern button der das modal öffnet kann in Sicherheit mit rein meine ich".

- **Account tabs:** `/account` is split into tabs (Profil | E-Mail | Darstellung) with the shared `Tabs` bar — same content as before, only reorganised.
- **Dedicated Security page (`/security`):** own route + sidebar entry (shield icon) under "Konto", also with tabs — Sitzungen | Passwort | Zwei-Faktor-Authentifizierung. The own-sessions list (same `SessionList`, per-session logout) and the password-change trigger moved here from `/account`; the `/users` expandable session rows (manager/admin view) stay. The password button opens a stepped modal (0.2.11 amendment, Alex: "in sicherheit einen button .. der ein modal mit steps öffnet .. erster step current password .. 2ter stepp neues pw .. 3stepp neues password wiederholen!") — step 1 current password, step 2 new password, step 3 repeat, validated per step with the same rules as the `/change-password` page (current required, new min 8 chars, repeat must match), back/next navigation; on success the flow matches the page exactly (change API, logout, toast on the login page, redirect to `/login`). The `/change-password` page itself stays as the voluntary change route.
- **API-token plan cancelled:** the 0.2.11 token backend (personal API tokens, hash-only storage) was built locally and verified, then dropped on Alex's decision (2026-12-10: "Cookie-Login reicht, kein Token-Backend") — the app uses plain cookie login instead. The token code was reverted to the pushed 0.2.10 state before this version was built (tarball restore, verified whole-tree); nothing token-related ships in 0.2.11, and the 0.2.11 number is reused because it was never published.

- **First-login force removed, dashboard alert instead (0.2.11 amendment, Alex 2026-12-10: "den firstlogin zwang entfernen wir und blenden nach dem login nur einen alert ein der anzeigt das es besser wäre das passwort umgehend zu andern"):** no forced redirect to `/change-password` anymore — the agent gate, the Express `requirePasswordChanged` middleware and the frontend redirect are all gone, including the confirmed skip flow (`POST /api/v1/auth/skip-first-login`, audit event `first-login-skipped`) and the `skip*` keys in `auth.json`. A user with `must_change_password=1` and/or the placeholder e-mail `superadmin@local` logs in normally and lands on the dashboard, where a dismissible warning alert (`securityAlert.*` in `dashboard.json`, `securityReminder()` in `lib/auth.tsx`) says the password (and e-mail, when it applies) should be changed promptly, with actions to the password change (Security page, Passwort tab — the stepped modal, via `/security?tab=password`) and to the e-mail tab (`/account?tab=email`). Dismiss hides the alert for the current session only (sessionStorage, cleared on logout); it reappears on the next login until the password and e-mail are fixed. `must_change_password` still clears on a password change; the e-mail condition clears on an e-mail change. `?tab=` deep links work on both `/account` and `/security`.
- **Random initial superadmin password (0.2.11 amendment, Alex 2026-12-10, quoting the honest note that the default password stayed active):** fresh installs get a random initial password instead of the documented `superadmin`/`superadmin` — generated in `ensureSuperadmin` (CSPRNG, `crypto.randomBytes(12).toString('base64url')` = 16 chars), hashed into `users.db`, shown ONCE by the CLI and once in the installer's final summary (the exit handler prints it if the install aborts after the account was created, so a failed install never strands the account). Only when NO users exist yet — an existing superadmin is never regenerated, never overwritten, never touched; existing installs and `update.sh` are unaffected. The plaintext never lands in a log, the journal, the audit log or any file; the agent logs a reminder once at first start with no password in it. The documented default password is gone everywhere (README, docs, CLI help, first-login texts). `must_change_password=1` stays set, so the new dashboard alert fires until the password is changed.
- **Shield as default logo + favicon (0.2.11 amendment, Alex 2026-12-10: "Das hier muss das standart logo sein! .. bis man es ändert .. auch für favicon etc..!"):** the shield Alex sent (`web/frontend/public/logo.png`, 512x512 PNG) is bundled into the frontend and is the default logo (`DEFAULT_LOGO` in `AppLogo.tsx`) — shown whenever `APP_LOGO_URL` is empty/unset, and as the fallback when a custom image fails to load (the "W" lettermark is retired). A custom `APP_LOGO_URL` still wins as before. The same file is the favicon (`<link rel="icon">` in `index.html`). No hardcoded host/URL anywhere — the default works on any install.

## [0.2.10] - 2026-12-10

### Responsive icon action buttons, per-user sessions with revoke, theme and language moved to account

Alex (2026-12-10, phone screenshot of `/users`): "Mobile
fände ich Icons auf den action Buttons besser! Am Computer
bzw mit mehr Platz gerne Text!", "pro User Sessions zu sehen
die er aktuell eingeloggt ist im gui .. mit Geräten wenn
verfügbar" (with per-session logout: "Ja, mit Abmelden pro
Session"), and "Die DARK light toggle und sprach toggle bzw
select sollen auch in Account übergehen. Topbar ist mir zu
voll".

- **Responsive action buttons:** table row actions show
  icon-only on mobile and icon + text on desktop, via one
  shared `ActionButton` component (`hidden sm:inline` label,
  always `aria-label` + `title`). Applied to the Users table
  (Rolle ändern / Passwort zurücksetzen / Löschen), the
  Clients table (Details / Revoke) and the session lists
  (Abmelden). Behavior identical, only the presentation
  changes with the viewport width.
- **Per-user GUI sessions:** every login is recorded in
  `<base>/express-sessions.json` (mode 600, Express-side —
  only Express holds the session HMAC secret, so the agent
  owns no session data): user, device / browser / OS parsed
  from the User-Agent (dependency-free), IP, login time, last
  seen. Only the sha256 of the token signature is stored,
  never the token or the raw User-Agent. New canonical
  permissions `sessions:read` / `sessions:revoke` (27 total);
  scope is structural — a user sees and revokes only their
  own sessions, anyone else's needs `users:read` on top.
  Revoking a session removes its record and revokes its token
  hash, so the cookie stops working immediately; revoking
  your own current session logs you out. A re-issue
  (e-mail/username change, first-login skip) keeps the same
  session id and revokes the superseded cookie, so a later
  revoke really kills the session. UI: own sessions on
  `/account`, per-user expandable rows on `/users` (fetched
  lazily on expand). New agent endpoint
  `GET /api/v1/auth/me` returns the caller's fresh user +
  permissions for the Dual-Check. Sessions started before
  0.2.10 carry no session id and are not listed (expire
  within 8 hours).
- **Topbar cleanup:** the theme toggle and the language
  switcher moved from the header to `/account` (Appearance
  section: theme as a TailAdmin Select, Hell / Dunkel /
  Automatisch; language reuses the `LanguageSwitcher`).
  Both apply immediately and persist exactly as before
  (`localStorage` `wg-theme` / `wg-lang`). The topbar keeps
  only the hamburger, the title and the avatar user menu.
  The login page keeps its own theme toggle + language
  switcher (it sits outside `Layout` and has no topbar).

## [0.2.9] - 2026-12-10

### Server and client details as real tables

Alex (2026-12-10, phone screenshot of the Server page):
"Muss eine echte Tabelle sein!" — the definition-list card
rendered the Agent bind address row awkwardly on a phone
(label, value on its own line, then the long note below).
Both details cards are real tables now.

- **Server Details:** the 13 rows render as a real HTML
  `<table>` (Eigenschaft | Wert header) in the same
  `DataTable` wrapper as the Logs tab. Same rows, same
  values, same order. Values are `whitespace-nowrap`, so
  the endpoint (85.190.121.125:51820) never wraps letter
  by letter — the table scrolls horizontally on a phone
  instead of crushing. The agent-bind note stays as a
  second line inside the value cell, wrapping normally
  (capped at `max-w-72` so it does not make the table
  wider than it has to).
- **Client Detail:** the 7 rows (tunnel IP, status, last
  handshake, received, sent, endpoint, public key) render
  the same way, with the "Details" heading kept above the
  table (the `DataTable` takes an optional title for this).
  One exception: the public key is a single long token, so
  its cell keeps `break-all` wrapping instead of nowrap —
  nowrap would make the table ~600px wide on a phone for
  one value. The history card (stats, traffic graph, last
  connections) is untouched.

## [0.2.8] - 2026-12-10

### Move read-only server config from settings overview to server details, no duplicates

The Settings "Overview" tab showed a read-only config card
that mostly duplicated the Server page Details card (interface,
server IP, network, listen port, endpoint, base path). The tab
is gone; only its three unique rows moved to the Server page,
checked row by row — nothing is shown twice.

- **Settings:** the "Overview" tab is removed (tabs are now
  General, Network, Server, E-Mail, Appearance). The
  restart note ("settings are stored on the server, values
  marked as needing a restart take effect after Apply
  restart") applied to all settings, so it moved out of the
  tab and now sits as a footnote below the tabs, visible on
  every tab. The save button belongs to the editable tabs
  only — no read-only tab renders it under content it cannot
  save anymore.
- **Server Details:** three new rows at the end of the list,
  after the base path — agent bind address (127.0.0.1, with
  the note that it is always localhost-only and cannot be
  changed in the GUI), GUI enabled, and the agent (reachable
  badge with its version). Interface, server IP, network,
  listen port, endpoint and base path are NOT repeated — they
  already lived in Details. The agent adds its bind address
  and version to the server-show response itself (the CLI
  does not emit them); the badge needs no unreachable state,
  because the Details card only renders when server-show
  answered, which means the agent is reachable.
- **Also fixed:** the Settings "Server" tab description
  wrongly claimed its values were read-only — the tab is
  editable, the clause is dropped.

## [0.2.7] - 2026-12-10

### Client connection history with stats and traffic graph, remove placeholder texts from the GUI

The Client Detail page showed only live values (latest
handshake, cumulative counters). History is now recorded and
shown; and the GUI no longer shows placeholder copy (CLI
commands, internal file names, server paths).

- **Connection history:** the agent samples `wg show dump`
  every 5 minutes into `<base>/history.db` (one row per peer:
  sample time, handshake time, rx/tx counters; rows older
  than 90 days are pruned on every sample). History only
  accrues while the agent runs. Sampling runs on its own
  timer, never blocks an API call, and fails soft — a failed
  sample is skipped, never crashes the agent, never logs key
  material. Interval and retention are code constants, not
  settings.
- **Stats + graph on the Client Detail page:** sessions
  (maximal runs of samples with a handshake at most 3 minutes
  old — WireGuard rekeys while connected, so handshake
  advances would count rekeys, not sessions), total connected
  time (estimated as (last − first) + one 5-minute interval
  per session), last connections list, and a traffic graph
  (per-interval rx/tx deltas; a counter decrease is a reset,
  reported as the current value, never negative). 7/30/90-day
  selector. The graph is a dependency-free SVG area chart
  (`TrafficChart.tsx`) — no ApexCharts vendored for one small
  chart in an offline GUI; long ranges are bucket-averaged
  down to 240 points.
- **API:** new agent endpoint
  `GET /api/v1/clients/:name/history?days=N` (`clients:read`,
  Dual-Check like the other client routes) + Express route
  `GET /api/clients/:name/history` + frontend fetch. Returns
  samples, stats and the traffic series; never exposes
  private keys.
- **Placeholder texts removed:** no CLI command syntax, no
  internal file names (`installer.conf`, `users.db`,
  `wg0.conf`, `*.sh`) and no server paths in any user-visible
  locale string (de/en/ru). The login page's
  "no self-registration" note is gone entirely; the
  forgot-password, settings and users texts were reworded to
  say the same thing without the command or file name. The
  first-login security warnings (initial password and
  placeholder e-mail still active) are kept.

## [0.2.6] - 2026-12-10

### Frontend polish — Settings tabs, Appearance, Server tabs, split login, logs as a table, TailAdmin modals

Frontend-only release, no behavior changes. Built from Alex's
feedback in the 13:00 frontend session (2026-12-10): the
Settings page felt overloaded (every field with a hint
paragraph, all five cards at once), the login page did not
match the TailAdmin sign-in demo, and the export modal read as
a black wall.

- **Settings tabs:** `/settings` is split into tabs — General,
  Network, Server, E-Mail, Appearance, Overview — one section
  visible at a time. All fields, hints, validation, save
  buttons, SMTP actions and the read-only overview are exactly
  as they were; only the presentation changed. Shared `Tabs`
  component (TailAdmin-style underline tabs, active brand-500
  text/border, horizontally scrollable at 390px). The
  restart-required alert and the save bar work in every tab.
- **Appearance tab + `APP_LOGO_URL`:** new superadmin-only
  setting (`settings:write` through the agent, like
  `APP_TITLE`), validated like `APP_URL` (http(s) only, empty
  = no logo), stored in `installer.conf`. The tab has the logo
  URL field with a live preview — the image when it loads, the
  "W" lettermark when empty or when the image fails to load.
  The logo is used wherever the lettermark appears: the
  sidebar/header logo and the branded panel on the login page.
  The setting loads from the settings API; the login page uses
  the public `GET /api/branding` endpoint (no session, no
  secrets). No file-upload flow in this version — follow-up
  candidates are a file upload, a favicon URL and a
  server-side default theme.
- **Login split layout (TailAdmin sign-in):** split screen —
  form on the left on a plain background (no card), dark-navy
  branded panel on the right with a grid pattern, the app logo
  + `APP_TITLE` + a tagline. The panel is hidden below the `lg`
  breakpoint (form only on phones). The theme toggle is on the
  login page (same light/dark/auto logic as the header). All
  else identical: fields, labels, validation, error handling
  (401/429/502), forgot-password link, no-self-registration
  note, language switcher, first-login redirect, and the
  password-change toast still shows on `/login` (the toast
  viewport lives at the app root). Deliberately NOT copied
  from the demo: Google/X buttons (no OAuth), a "Sign Up" link
  (no self-registration), a "Back to dashboard" link, and a
  "Keep me logged in" checkbox — that would need a real longer
  session lifetime, a security decision that has not been
  approved, so no decorative checkbox that does nothing.
- **Server page tabs + Status card removed:** two tabs,
  Details | Logs; the action buttons (sync, start, stop,
  restart) stay above the tabs. The raw `wg show` Status card
  is gone — it duplicated the Details card and the Clients
  page. The server-show API endpoint still returns the data
  (the CLI `wireguard server show` uses it); only the frontend
  stopped rendering the card.
- **Logs as a table:** the monospace `<pre>` log block is a
  real table now — one row per journal line, columns Zeit |
  Quelle | Meldung. Journalctl short-format lines are parsed
  (timestamp, host + unit as the source, rest as the message);
  lines that do not match fall back gracefully (whole line in
  the message column, time/source empty) — never dropped,
  never a crash. The table stays a table on phones, inside a
  horizontally scrollable container. Refresh button, loading
  and empty states unchanged.
- **Modals aligned to TailAdmin:** form modals are wider
  (`sm:max-w-2xl`) with paired fields in a two-column grid
  (add-user: username | role, email | password; edit-user the
  same way; add-client: name | public key), the
  generated-password dialog has its own divider section, and
  the overlay is a light frosted scrim instead of a black wall
  — the vendored dialog overlay changed from `bg-black/50` +
  `backdrop-blur-xs` (`dark:bg-black/70`) to `bg-black/30` +
  `backdrop-blur-md` (`dark:bg-black/40`), documented as a
  deviation in `ui/README.md` (the demo site is newer than the
  free repo v2.5.1). The ConfirmDialog YES gate reads as a
  deliberate muted-red gate when disabled; the gate behavior
  itself is unchanged. All modal behavior (validation,
  generated-password flow, confirmations, toasts,
  permissions) is identical.

## [0.2.5] - 2026-12-10

### Fixed — change-password 500, username change, master-user immunity

- **Change-password 500 (live on node1, 0.2.4):** `POST
  /api/auth/change-password` answered 500 with a non-JSON body
  ("Request failed (500).") while login and every other page
  worked. Root cause, reproduced locally against a live-layout
  fixture: the password change itself SUCCEEDS in the agent —
  then Express revokes the sessions (`revokeSessionToken` +
  `revokeUserSessions` → `saveRevocations` writes
  `<base>/express-session-revocations.json`) and the write fails
  with EACCES, because BASE is mode 710 (group traverse-only)
  and the installer never created the file — so the backend
  could never create it. Logout failed the same way. The fix:
  the installer / GUI-on / update pre-create the file owned by
  the backend user, mode 600 (`_web_ensure_revocations_file`
  in `lib/web.sh`, mirrored in `update.sh` so the 0.2.5 update
  repairs existing installs). The 0.2.5 update also repairs
  node1, where the password from the failed attempt is already
  active (the change happened before the 500). Unhandled
  Express errors are now logged to stderr (journal) instead of
  failing silently, so a future 500 leaves a trace.
- **Username change:** there was no way to change a username
  at all — the Account page showed it read-only and no route
  existed. Added end to end: agent `PATCH
  /api/v1/account/username` (`profile:update`, own account
  only), `users.renameUser` with the same validation rules
  `createUser` uses plus a uniqueness check, Express `PATCH
  /api/account/username` (re-issues the session cookie with
  the new name, like the e-mail change), and an editable
  username field on `/account`. Other sessions of the renamed
  user fail closed on their next agent call (identity tokens
  are bound to the username) and have to log in again.
- **Master user ("quasi masteruser", Alex 2026-12-10):** there
  is exactly ONE superadmin — the initial superadmin, marked
  by a new `is_master` column on `users` (NOT by id: the id is
  1, AUTOINCREMENT, never 0 — and NOT by username, which is
  renamable). The master cannot be deleted by anyone
  (including another superadmin and himself), his role cannot
  be changed, no second superadmin can be created (neither by
  `createUser` nor by role change), and other admins cannot
  edit his profile — the master himself can still change his
  own password, username and e-mail. The rules are DATA rules
  in `agent/lib/users.js`, so the CLI enforces them exactly
  like the agent API. Existing databases are migrated by
  `ensureUsersDb` (new `migrateUsersSchema`: `ALTER TABLE ADD
  COLUMN` when missing, then the oldest superadmin becomes
  the master). The `/users` page shows a Master badge and
  disables edit/delete for the master row.
- **CI (0.2.4 run: 779 passed, 1 failed):** the one failure
  was `test_agent_resolves_real_wg` — the test restricts PATH
  and then calls bare `node`, which does not exist in
  `/usr/bin:/bin` on the GitHub runner (node lives in the
  hosted tool cache). All restricted-PATH `node` calls now
  resolve node to an absolute path first (the resolveWg test,
  the shadowed-path agent start, and the unprivileged backend
  start). Also removed the stale `$ROOT/scripts` references
  in `tests/run.sh` (the directory was deleted in 0.2.2).
- **Password-change toast on the login page (Alex 2026-12-10):**
  after a password change the user must log in again, and the
  GUI now actually tells them why: the "Password changed.
  Please log in again." toast is visible on the login page
  after the redirect. It fired all along, but `<ToastViewport
  />` only existed inside `Layout` — and `/login` sits outside
  it — so the toast was invisible. The viewport now lives
  exactly once at the app root in `App.tsx`, so toasts show on
  every page. Logout toasts "Logged out." the same way; login
  success deliberately gets no toast (landing on the dashboard
  is the confirmation).

## [0.2.4] - 2026-12-10

### Fixed — language switcher shows names, avatar comes from Gravatar

- **Language switcher:** the header trigger showed the raw ISO
  code ("de") instead of the language name. A bare
  `<SelectValue />` falls back to the raw value when the popup
  is closed, because Base UI only registers the items' labels
  while the popup is mounted. The trigger now resolves the
  label with a render function (`languageLabel()` in the new
  `src/lib/languages.ts`): Deutsch / English / Русский. The
  same defect is fixed the same way in the role selects (Users)
  and the SMTP secure select (Settings), which showed the raw
  "user" / "starttls" in their triggers; the yes/no selects
  already show their item text and are unchanged.
- **User avatar:** the header user menu showed an initials
  circle ("SU"). It now loads the avatar from Gravatar
  (`https://www.gravatar.com/avatar/<md5(lowercased, trimmed
  e-mail)>?d=404&s=72`, MD5 in the new `src/lib/gravatar.ts`,
  no new dependency). `?d=404` makes Gravatar answer 404 for
  addresses without an avatar, so the initials circle stays as
  the onError fallback — the placeholder superadmin@local never
  shows Gravatar's default silhouette. Loading the image sends
  the e-mail's MD5 hash to gravatar.com. The Account page shows
  no avatar and is unchanged.

## [0.2.3] - 2026-12-10

### Fixed — GUI matches the TailAdmin template again

- **Dropdown:** all five selects are the TailAdmin Base UI Select
  now (`src/components/ui/select.tsx` vendored verbatim), not
  native HTML `<select>`s. A native select's popup is rendered by
  the operating system in the device theme and ignores the page
  theme — on a phone in system dark mode the role dropdown came
  out dark on a light page. The themed popup follows the page
  theme (light panel, brand checkmark, focus ring, chevron that
  rotates when open). Replaced in Users (role, add + edit),
  Settings (yes/no, SMTP secure) and the language switcher.
  `@tailwindcss/forms` is now a devDependency.
- **Sidebar:** light in light mode (white background, dark text)
  instead of permanently dark, with an icon per nav item, grouped
  nav ("Menü": Dashboard/Clients/Server, "Verwaltung":
  Benutzer/Einstellungen, "Konto": Mein Konto), the TailAdmin
  active state (pale brand background + brand text, not a solid
  blue block), 290px wide, and the `xl` breakpoint for the
  sidebar/drawer. The icon-collapse from the template is
  deliberately not implemented; the sidebar stays expanded.
- **Header:** the theme toggle is a real Sun/Moon icon button
  (no more ☀/☾ text glyphs) and cycles light → dark → auto;
  `auto` follows the OS `prefers-color-scheme` and listens for
  changes, setting `data-color-scheme` like TailAdmin. The plain
  "Abmelden" text button is a user menu now (avatar with
  initials, Konto, Abmelden). The header is `z-50` with a solid
  background and no backdrop blur. No search or notifications
  (no feature behind them).
- **Layout shell:** content is `max-w-(--breakpoint-2xl)`
  (1536px), mobile padding `p-4 md:p-6`, and every page header
  shows a breadcrumb (Home › page). Scroll position resets on
  navigation (`ScrollToTop`). The `menu-*` utilities, custom
  breakpoints, title text sizes and the Tailwind v4 border-color
  compatibility layer are copied from the template into
  `index.css`; the brand palette and the system font stack
  (offline use) are unchanged. The vendored primitives were
  verified diff-clean against the template and are untouched.
- **Generated password, unmissable:** leaving the password empty
  still generates one, but the add-user modal now says so
  plainly — an explicit "Passwort automatisch erzeugen"
  checkbox (checked by default; the password field is disabled
  while it is on) with a note explaining what happens. After
  creation the generated password is shown in its own dedicated
  dialog with a copy button and a "shown only once" warning,
  instead of a small inline alert inside the still-open form
  that was easy to miss and lost on close.

### Fixed — update verification waits for the agent

- The verification step retries both checks once per second for
  up to 30 seconds (override with `WG_UPDATE_VERIFY_RETRIES`)
  instead of failing on the first miss. Live on 2026-12-10 the
  0.2.2 update reported failure because the agent health endpoint
  was checked once, right after the restart, before the agent was
  ready — minutes later the agent was healthy and the update had
  been fine. A "Waiting for agent health..." note is printed
  while retrying. Failure after the retries still reports the
  backup path, and files stay replaced (no silent rollback).

## [0.2.2] - 2026-12-10

### Changed — migration is now a CLI subcommand (BREAKING)

- `wireguard migrate` is a real subcommand now: the migration logic
  moved from `scripts/migrate.sh` into the CLI (`lib/migrate.sh`),
  with the same flags (`--base`, `--interface`, `--endpoint`,
  `--dns`, `--adopt`, `--regenerate-exports`, `--restart`,
  `--force`, `--dry-run`/`--check`, `--yes`) and the same
  behaviour (full backup first, never restart WireGuard by
  default, `--dry-run` writes nothing, dir-matching peers adopted
  by rewriting only the comment line, `--force` re-adopts on an
  already-migrated install, never import from backups).
  `scripts/migrate.sh` and its one-liner are DELETED — there is no
  standalone migrate script anymore. The subcommand runs without
  `installer.conf` existing yet (migration creates it).
- `install.sh` no longer hard-aborts on an existing `wg0.conf`
  with peers. It adopts the existing config instead: it installs
  the CLI/agent/GUI on top of it (installer.conf is created from
  the values parsed from `wg0.conf`), `wg0.conf` is never
  touched, `wg-quick` is never restarted, and the next step
  printed is `wireguard migrate` to adopt the peers into
  management. The fresh-install path is unchanged.
- "Already migrated" now means there is nothing left to adopt:
  plain `wireguard migrate` proceeds when `installer.conf`
  exists but peers still lack a `# Client:` marker (e.g. after
  install.sh's adopt path); it only refuses when every peer
  already carries a marker. `--force` still re-runs a migration
  that already adopted everything.

### Added — progress indicator for install/update/migrate

- install.sh, update.sh and `wireguard migrate` now show numbered
  step lines (`[n/N] <phase>...` / `[n/N] done (Ns)`) for every
  phase, so a silent stretch never looks like a crashed script
  again (live, this already caused two false "hangs" alarms
  during silent `npm ci` / frontend rebuild). Long commands
  (tarball download, `npm ci`, frontend build, apt) print a
  heartbeat line (`... still running (Ns)`) every 15 seconds.
  Plain text only, no carriage returns, no ANSI escapes — the
  output stays readable and grep-able when piped through a
  one-liner or captured to a log.

## [0.2.1] - 2026-12-09

### Changed — CLI renamed from `wg` to `wireguard` (BREAKING)

- The CLI is now `wireguard`, not `wg`. The old name shadowed
  the system `wg` binary in PATH (`/usr/local/bin` precedes
  `/usr/bin`): every bare `wg ...` call inside the CLI re-invoked
  the CLI script itself, and the child blocked forever on the
  flock held by its parent. Live on node1, `wg status` hung
  during `update.sh` verification, and a stuck `wg sync` then
  blocked every later `wg` command at the lock — even nonsense
  ones. Renaming kills the whole deadlock class instead of
  resolving around it: bare `wg` is the system binary again,
  everywhere. Update every alias, script and doc that called
  `wg <cmd>` to `wireguard <cmd>`; the interface stays `wg0`,
  `wg-quick` and diagnostic `wg show` keep their names.
- `update.sh` migrates a 0.2.0 install automatically: it
  installs `/usr/local/bin/wireguard` and DELETES the legacy
  `/usr/local/bin/wg` (only when it really is the CLI script —
  header marker checked; a file named `wg` that is not the CLI
  is left alone). No shim is left at the old path. `install.sh`
  refuses a reinstall when either binary exists; `uninstall.sh`
  removes both. The agent prefers `wireguard` and falls back to
  a marker-checked legacy `/usr/local/bin/wg` only.
- Defense in depth kept: the update verification `wireguard
  status` is bounded by `timeout 30`, and `acquire_lock` waits
  at most `WG_LOCK_TIMEOUT` seconds (default 10) instead of
  forever. The agent also logs a warning when its live
  `wg show dump` lookup fails instead of silently returning
  nothing (that silence made every client look Offline with no
  trace in the journal).

### Fixed — invisible confirmation prompts

- `update.sh` and `scripts/migrate.sh` asked their one
  confirmation with `read -r -p "..." ... 2>/dev/null`, but
  `read -p` prints the prompt to stderr — so the prompt was
  swallowed and the script waited for an answer to a question
  the user could not see. The `2>/dev/null` is removed from
  both reads, so the question is visible.

### Removed — certbot --nginx documentation

- The "If you used `certbot --nginx`" subsection is removed
  from `docs/REVERSE-PROXY.md`. The vhost example alone is the
  standard; `certonly --webroot` stays the documented path.

### Fixed — GUI paints raw translation keys on cold load

- On the first (cold) load the GUI showed raw translation keys
  (e.g. `clients.title`) instead of translated text: the lazy
  JSON backend with `useSuspense: false` plus a fire-and-forget
  `i18n.init()` let `main.tsx` render before any translations
  were loaded. The first render is now gated on the init
  promise (`i18nReady` in `src/lib/i18n.ts`): no raw keys are
  ever painted. The app still renders if init somehow rejects.

### Changed — GUI default language is English

- When the user has not chosen a language, the GUI now defaults
  to English instead of German (`DEFAULT_LANGUAGE` in
  `src/lib/i18n.ts`). A stored `wg-lang` choice still wins, and
  the fallback for missing keys stays English.

## [0.2.0] - 2026-12-09

### Removed — SQLite client storage

- File storage is now the ONLY WireGuard client storage:
  `wg0.conf` + `<base>/clients/` are the truth. SQLite is NEVER
  used for WireGuard clients anymore: `clients.db`,
  `wg migrate-to-sqlite`, `wg migrate-to-file`,
  `lib/storage_sqlite.sh` and `STORAGE_MODE=sqlite` are gone, and
  `docs/STORAGE.md` is deleted. SQLite remains ONLY where the GUI
  needs it: `users.db` (GUI logins/roles/permissions) and
  `audit.db` (audit log, `audit_log` table), both mode 600, both
  via the `sqlite3` CLI, always separate. The GUI works with file
  storage. Old `installer.conf` files may still contain a
  `STORAGE_MODE=file` line; the parser ignores unknown keys.

### Added — automatic peer adoption in scripts/migrate.sh

- A peer whose public key matches an existing client directory is
  now adopted AUTOMATICALLY as a managed client named after the
  client directory (e.g. `android-s22`, `laptop`), in interactive
  AND non-interactive runs. Adoption rewrites ONLY the comment
  line above the peer block in `wg0.conf` from `# <whatever>` to
  `# Client: <name>` (comment-only, tunnels unaffected, full
  backup exists before any write); the original comment is
  preserved as an extra line directly below the marker (a later
  `wg sync` rebuilds peer blocks and drops that preserved line).
  The client directory is kept as-is (keys, `.conf`, extra
  `AllowedIPs` preserved); an export profile is generated only if
  missing. Peers WITHOUT a matching client directory stay
  unmanaged and verbatim unless adopted via `--adopt` or
  interactively. `scripts/migrate.sh --force` on an
  already-migrated install re-adopts peers that are still
  unmanaged — no re-install needed. After adoption `wg list`
  shows them as managed clients.

### Added — update.sh: the only way to update an installed host

- New `update.sh` (repo root) with the one-liner
  `curl -fsSL
  https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/update.sh
  | sudo bash`. It refuses when no installation exists (needs
  `<base>/installer.conf` AND `/usr/local/bin/wg`) and points at
  `install.sh`. Version check installed `VERSION` vs new `VERSION`
  (`sort -V`): equal means "already up to date", exit 0, nothing
  changed, no backup; a downgrade is refused unless
  `--allow-downgrade`. Flags: `--ref`, `--allow-downgrade`,
  `--yes`, `--help`; ref override via `WG_UPDATE_REF` (default
  `main`). It shows the plan first (old → new version, what is
  replaced, what is preserved, which services restart) and asks
  once (Enter = proceed, `--yes` skips). Backup first to
  `<base>/backups/update-<timestamp>/` (`installer.conf`,
  `wg0.conf`, `clients/`, previous installed tree). Preserved:
  `installer.conf`, `users.db`, agent token (+ hash),
  agent-identity-secret, express-session-secret, smtp-password,
  all client data. Only code is replaced (`/usr/local/bin/wg`,
  `lib/`, `agent/`, `web/`, `VERSION`, `update.sh` itself,
  systemd units when changed). `wireguard-agent` and
  `wireguard-gui` restart ONLY if enabled/running (GUI on);
  `wg-quick@<interface>` and `wg0.conf` are never touched —
  tunnels stay up. Verification afterwards with a real check
  (`wg status` must succeed; with the GUI on, the agent health
  endpoint `localhost:51822/health` must answer ok). On failure
  the backup path is reported; NO automatic rollback — the user
  decides. Full procedure: `docs/UPDATE.md`.

### Changed — install.sh and migrate.sh are separate one-liners, one job each

- `install.sh` is first-time install ONLY: it never migrates and
  never overwrites a `wg0.conf` with peers. The peer guard is a
  hard abort (exit 1) in both guard positions, printing the error
  and pointing at the migrate one-liner (remote mode) or
  `scripts/migrate.sh` (local clone). The old A/B flow (dry run
  first, then automatic real migration + installation) is gone:
  no question, no automatic migration inside `install.sh`.
- `scripts/migrate.sh` has its own one-liner
  (`curl -fsSL
  https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/scripts/migrate.sh
  | sudo bash`, same remote bootstrap as `install.sh`). When run
  interactively with no `--dry-run`/`--yes` flags, the dry-run
  preview runs FIRST, then ONE question asks whether to migrate
  for real (default NO). `--dry-run` alone previews only, exit 0;
  `--yes` migrates without asking; without a terminal and without
  `--yes` it aborts safely. On success it prints the next step:
  install CLI/agent/GUI with the install one-liner.
- After a standalone migrate, `installer.conf` exists, and a
  subsequent `install.sh` run detects the adopted install
  (installer.conf present, no installed CLI yet) and skips the
  peer guard + fresh `wg0.conf` rewrite, installing CLI/agent/GUI
  on top. An installation that already has the CLI installed is
  refused — updates go through `update.sh`.
- Three one-liners, one job each: install / migrate / update.
  See the README (Installation, Updating, Migration sections),
  `docs/UPDATE.md` and the rewritten `docs/LIVE-TEST.md`
  (migrate one-liner → install one-liner).

### Changed — remote bootstrap extracts to ./wireguard-installer

- The remote one-liner no longer extracts the repo tarball to a
  temp directory under `/tmp`: the extracted tree now lands in
  `./wireguard-installer` in the directory where the one-liner
  runs, and it is always kept there — on success and on every
  abort path — so the user always has a copy of the repo,
  including `scripts/migrate.sh`. Only the tarball itself still
  goes to a temp directory (removed by the EXIT trap). The
  `KEEP_TEMP_DIR` mechanism and the "cleaned up after success"
  behaviour are gone. A re-run replaces a previous download,
  recognised by the `.wireguard-installer-downloaded` marker file
  written at extract time; a directory of that name without the
  marker is never touched (clear error, abort before
  downloading), and a non-writable working directory aborts with
  a clear error before downloading.
- The guard message no longer prints manual `migrate.sh` paths
  before the interactive A/B question: `abort_on_existing_peers`
  prints only the error itself, and the manual hint moved into
  the abort paths that do not ask (local mode, remote non-TTY, N
  choice, read failure).
- The A/B question now says unmistakably what happens: A is a
  preview only (dry run, changes nothing), and if the preview
  succeeds the REAL migration and the REAL installation run
  automatically afterwards; B is the real migration plus the
  real installation directly.

### Fixed — docs: SQLite is not the basis for the web GUI

- README.md and docs/ARCHITECTURE.md still claimed SQLite storage
  was "the basis for a future web interface". The GUI as built
  docks on the privileged agent API (which delegates to the CLI
  storage layer) and works with file storage and SQLite alike.
  SQLite is optional storage, nothing more.

### Fixed — `wg` failed after installation (`/usr/local/lib/common.sh` not found)

- `resolve_lib_dir()` in `bin/wg` checked `[[ -d "$here/lib" ]]` to
  detect a checkout layout. Installed, `wg` lives in
  `/usr/local/bin`, so `$here` is `/usr/local` — and
  `/usr/local/lib` exists on every system. The check resolved the
  lib dir to `/usr/local/lib` instead of
  `/usr/local/lib/wireguard-installer/lib`, so every `wg` command
  died at `source "$LIB_DIR/common.sh"` (found live on node1
  2026-12-09, right after a successful install). The check now
  looks for the file (`[[ -f "$here/lib/common.sh" ]]`), with a
  regression test that reproduces the installed layout including
  a bare `lib/` directory.

### Added — CI manual trigger

- `.github/workflows/ci.yml` now also runs on `workflow_dispatch`, so
  the test suite can be started manually from the Actions tab.
  (Not yet on GitHub: the file must be uploaded by the maintainer,
  the Muse GitHub App cannot write workflow files.)

### Fixed — CI permission denied (executable bits lost in snapshot push)

- `tests/run.sh` restores the executable bit on the entry points
  (`install.sh`, `uninstall.sh`, `bin/wg`, `scripts/migrate.sh`,
  itself, `tests/mocks/*`) at startup, so the suite also runs from
  a plain 0644 checkout as delivered by the GitHub snapshot push.
  The workflow now runs `bash tests/run.sh` instead of
  `tests/run.sh`, so it no longer depends on the bit at all.

### Fixed — install.sh root check ignored WG_SKIP_ROOT_CHECK

- The inline root check in `install.sh` exited 1 for any non-root
  user, even with `WG_SKIP_ROOT_CHECK=1` set — the escape hatch
  `lib/common.sh` already honours. GitHub Actions runs as a
  non-root user, so every installer test died at the first line
  (58 failures, all installer tests) while the same suite was
  green locally as root. The check now honours the variable, and
  the suite has a regression test that runs the dry-run install
  as UID 1000 with and without the variable.
- Follow-up: honouring the variable alone was not enough — the
  installer tests run with `WG_INSTALL_DRY_RUN=1` but never set
  `WG_SKIP_ROOT_CHECK`, so CI still failed with the same 58
  errors. A dry run changes nothing on the system (no apt, no
  sysctl, no systemd), so the root check now also skips in dry-run
  mode; a real install still requires root. The regression test
  covers the dry-run-without-skip case as well.
- Follow-up 2: the non-root simulation still showed 16 remote
  A/B failures — `migrate.sh` calls `require_root`, which only
  honours `WG_SKIP_ROOT_CHECK`, and the remote tests never set
  it. Those tests now export the variable (the same mocked-run
  declaration `setup_env` already makes for every other test).

### Fixed — install.sh existing-config guard + Address prefix

- `install.sh` no longer overwrites a WireGuard config that
  already has peers: if `<base>/wg0.conf` is non-empty and
  contains a `[Peer]` section, it stops before any prompt,
  package install or write. With a terminal it asks how to
  proceed: **A)** dry run first (recommended) — on success the
  migration runs for real and the installation (agent + GUI)
  continues automatically, no second question; **B)** migrate
  directly, after a warning and one literal `YES` confirmation,
  then continue automatically; **N)** abort (default). If the
  dry run fails, everything stops and nothing is changed.
  Without a terminal it aborts with exit 1 and prints the path
  of the downloaded repo (remote one-liner), so `migrate.sh`
  can be run from there by hand; the downloaded tree is kept on
  abort and cleaned up only after a complete run. In a local
  clone the abort just points at `scripts/migrate.sh`. The
  guard runs twice (before the prompts, from the env/default
  base, and after the base path was entered). A missing, empty
  or interface-only config still proceeds; an interface-only
  config keeps its `PrivateKey`. Live-test procedure in
  `docs/LIVE-TEST.md`.
- Fresh installs now write the server address with the CIDR
  prefix (`Address = 10.66.66.1/24`) instead of the wrong `/32`.

### Added — remote one-liner bootstrap for install.sh

- `install.sh` is its own bootstrap (same pattern as
  docker-watchdog): `curl -fsSL
  https://raw.githubusercontent.com/maralexofficial/wireguard-installer/main/install.sh
  | sudo bash` downloads the repo tarball
  (`WG_INSTALL_REF`, default `main`), extracts it to a temp
  directory and runs the installer from there. One tarball = one
  consistent snapshot; nothing is fetched per-file afterwards.
  Order: download → existing-config guard → prompts/apt/writes.
  `WG_INSTALL_ARCHIVE_URL` overrides the tarball URL (used by
  the tests with a local `file://` tarball). The one-liner only
  works once the repo is pushed to GitHub — the repo is still
  empty there.


### Changed — roles/permissions model rewritten (no migration)

- The agent now checks **permissions, never roles**: roles are
  only bundles of permissions. `users.db` has new `roles` and
  `role_permissions` tables, resolved fresh on every request;
  the identity token carries only the user id. `superadmin` is
  not a code special-case: it is the role holding the wildcard
  permission `*`. Roles are data — `wg user create-role <role>
  --permissions <p1,p2,...>` registers a new role and
  `wg user list-roles` lists them; no agent code change is
  needed for a new role. No migration: there is no productive
  installation yet, so the schema was rewritten directly (old
  roles `admin`/`viewer` are gone, the users table has `email`
  and `display_name` from the start).
- New standard roles (only four by default): `user` (`auth:login`,
  `dashboard:read`, `account:read`, `profile:update`, `email:update`,
  `password:update` — own account only), `manager` (everything
  `user` has, plus `users:read/create/update/delete/reset-password`
  and `clients:read/create/delete/export`), `developer` (everything
  `user` has, plus `server:read/start/stop/restart/logs/sync/doctor`
  — server only), `superadmin` (`*`).
- Granular permissions (25, canonical list in `docs/SECURITY.md`):
  `auth:login`, `dashboard:read`, `account:read`, `profile:update`,
  `email:update`, `password:update`, `users:read`, `users:create`,
  `users:update`, `users:delete`, `users:reset-password`,
  `clients:read`, `clients:create`, `clients:delete`, `clients:export`,
  `server:read`, `server:start`, `server:stop`, `server:restart`,
  `server:logs`, `server:sync`, `server:doctor`, `settings:read`,
  `settings:write`. Every agent route declares the one permission
  it needs (map in `agent/lib/router.js`); every Express route
  checks the same permission before calling the agent (UX only —
  the agent decides). `clients:export` is now its own permission
  (was `clients:read`); server start/stop/restart are split
  (`server:start`/`server:stop`/`server:restart`); `server:sync`
  moved from `settings:write` to `server:sync`; the settings page
  stays superadmin-only via `settings:read`/`settings:write`.
- Users now have an optional `email` field (unique when set,
  validated format) and a `display_name`. New account endpoints
  `GET /api/v1/account`, `PATCH /api/v1/account/profile`,
  `PATCH /api/v1/account/email` — own account only, enforced by
  the agent (a user can never read/update another user's account).
  New `GET /api/v1/dashboard` (`dashboard:read`) summary so a
  plain `user` can see the dashboard without `clients:read` /
  `server:read`. New GUI page `/account` (profile, e-mail,
  password change); `/users` is now manager + superadmin and
  shows/changes e-mail. Peers and users stay strictly separate:
  creating a peer creates no login (tested).
- CLI: `wg user create --role` accepts only
  `superadmin`/`developer`/`manager`/`user`; new `wg user
  set-email <username> <email>` (empty string clears the e-mail),
  `wg user create-role <role> --permissions ...` and
  `wg user list-roles`; `wg user create` accepts `--email` /
  `--display-name`; `wg user list` shows an EMAIL column.

### Changed — e-mail is required for every user + SMTP via GUI (no migration)

- `users.email` is now NOT NULL + unique (case-insensitive,
  stored lower-cased). Every creation path requires a valid
  e-mail: `wg user create --email` (missing `--email` prints
  usage and fails), `POST /api/v1/users` and the GUI `/users`
  form. An empty e-mail is rejected everywhere — an address can
  never be cleared. Duplicates are rejected ignoring case.
  `wg user set-email` with an empty string now fails instead of
  clearing. No migration: there is no productive installation
  yet, so the schema was rewritten directly (same rule as the
  roles rewrite).
- Initial superadmin is the one documented exception: fixed
  example data (username `superadmin`, e-mail `superadmin@local`
  (placeholder, not a real address), and the then-documented
  initial password), created by `ensure-superadmin` on first GUI
  activation. The credentials are documented in the README,
  `docs/GUI.md` and `docs/SECURITY.md`, and printed once in the
  agent/GUI log at the first GUI start (marker file
  `<base>/.initial-superadmin-notice`, never repeated).
- First-login change page (`/change-password`, no modal): shown
  once, after the first login with the example credentials,
  until BOTH the password and the e-mail (away from
  `superadmin@local`) are changed — the gate now blocks while
  `must_change_password=1` OR the e-mail is still
  `superadmin@local`. The page has a "Skip" button; skipping
  needs an explicit confirmation (warning dialog) and is
  audit-logged as `first-login-skipped` — after a confirmed skip
  the page never comes back and the initial password stays
  deliberately active. New agent endpoint
  `POST /api/v1/auth/skip-first-login` (`password:update`) and
  Express `POST /api/auth/skip-first-login` (re-issues the
  session with the cleared gate). Changing your e-mail
  (`PATCH /api/account/email` and `PATCH /api/users/:username`
  for your own account) now also re-issues the session cookie
  with the new address — the old cookie kept the previous
  e-mail and the gate kept blocking (found by the test suite).
- SMTP settings via the GUI (superadmin, `settings:write`,
  agent-side like all other settings): `SMTP_HOST`,
  `SMTP_PORT` (default 587), `SMTP_USER`, `SMTP_FROM`,
  `SMTP_SECURE` (`none`/`STARTTLS`/`TLS`). Validated (host
  format, port range, from-address format); invalid values are
  rejected and the running config is not broken (atomic save
  with backup). The SMTP password is a secret: it lives in the
  separate file `<base>/smtp-password` (mode 600, same pattern
  as the agent token / identity secret), never in
  `installer.conf`, never in any API response or log. New agent
  endpoints `GET /api/v1/settings/smtp`,
  `POST /api/v1/settings/smtp-password` and
  `POST /api/v1/settings/test-email` (superadmin, confirm,
  rate-limited 5/10 min, audit-logged; sends a test mail to the
  superadmin's own e-mail).
- Forgot password by e-mail: when SMTP is configured,
  `POST /api/v1/auth/forgot-password-request {email}` sends the
  same one-time, 1-hour, single-use reset token as the CLI flow
  (no second token type) and always answers the same generic
  response for known and unknown addresses — no user
  enumeration. When SMTP is not configured, the GUI says so and
  falls back to the CLI-token path (`wg user reset-password`).
  New Express endpoints `POST /api/auth/forgot-password-request`
  and `GET /api/auth/smtp-configured`; `/forgot-password` now
  offers both paths. New stdlib-only SMTP client
  (`agent/lib/mail.js`, `net` + `tls`: EHLO, STARTTLS, AUTH
  LOGIN, MAIL FROM/RCPT TO/DATA/QUIT).

### Added

- GUI user management page (`/users`, manager + superadmin): list
  users (username, role, e-mail, created, must-change-password
  flag, last login), create (generated password shown once),
  change role and e-mail, delete (confirm; never yourself, never
  the last superadmin) and reset password (one-time token via the
  same agent flow as `wg user reset-password`, shown once).
  Sidebar link visible only to roles with `users:read`; other
  roles get a 403 page. All actions go Express → agent with the
  Dual-Check and are audit-logged. `wg user set-role` added to
  the CLI as the fallback; `wg user list` now shows the last
  login and e-mail.
- GUI settings are editable (`/settings`, superadmin only):
  `APP_TITLE`, `APP_URL`, `TRUST_PROXY`, `IP_FORWARDING`,
  `ENDPOINT`, `CLIENT_DNS`, `GUI_BIND`, `GUI_PORT`, `AGENT_PORT`.
  The agent validates every value, writes `installer.conf`
  atomically (backup first), applies IP forwarding live
  (`sysctl` + `sysctl.d` file + NAT rules in `wg0.conf`, same
  path as `install.sh`), and reports what needs a restart
  (GUI backend / agent / WireGuard interface). A confirmed
  "Apply restart" button schedules `systemctl restart
  wireguard-gui wireguard-agent`. `AGENT_BIND` stays localhost
  (locked in the GUI), `BASE`/`STORAGE_MODE` stay server-side
  operations.
- GUI languages (i18n, react-i18next + i18next): German
  (default), English (fallback) and Russian, in
  `web/frontend/src/locales/<lang>/<namespace>.json`, lazy-loaded
  per language and namespace, switchable in the header and
  persisted in `localStorage`. All user-visible strings come
  from the locale files; `tests/i18n-check.js` fails the suite
  on a de/en key mismatch.

- `scripts/migrate.sh`: migrate a v1 installation (original
  monolithic script) to the Phase 1 layout. Detects server IP,
  network CIDR and listen port from the existing `wg0.conf`,
  preserves the server private key, creates `installer.conf`
  and per-client `tunnel-ip` files, generates missing export
  profiles, and optionally imports clients into SQLite (with
  the same activation check and file fallback as `install.sh`).
  Hand-made peers (plain `# Name` comments, no `# Client:`
  markers) are recognised via their client directory; peers
  without a directory stay unmanaged unless adopted with
  `--adopt <ip>=<name>`. Full backup before any write, no
  WireGuard restart by default (`--restart` only), `--dry-run` /
  `--check`, idempotent (second run reports "already migrated").
- SQLite `clients.private_key` is now nullable, for adopted
  device-held clients (no key pair is invented for them);
  `sqlite_init` migrates an existing Phase 1 database with a
  `NOT NULL` column. Export profiles for such clients are
  templates (`# PrivateKey = <device private key>`).
- Per-client `allowed-ips` files preserve extra `AllowedIPs`
  from a v1 client profile (e.g. `192.168.99.1/32`) through
  export generation.
- **Phase 2 — privileged agent** (`agent/`, Node.js stdlib only, zero
  dependencies): the only component that performs privileged
  WireGuard operations, calling the existing `wg` CLI — it never
  re-implements client add/revoke/config generation. API (local
  only, `127.0.0.1:51822`): `GET /health`, `GET/POST/DELETE
  /api/v1/clients`, `GET /api/v1/clients/:name/export`,
  `GET /api/v1/server/status|show`, `POST
  /api/v1/server/start|stop|restart`, `GET /api/v1/logs`,
  `POST /api/v1/sync`, `GET /api/v1/doctor`, `GET/POST/DELETE
  /api/v1/users`, `POST /api/v1/auth/login|change-password|
  reset-password`. Every response is JSON, never HTML.
- **Agent always installed, runs only with the GUI:** `install.sh`
  always installs the agent files and the systemd unit, and asks
  "Use the web GUI? [y/N]" (default no, stored as
  `GUI_ENABLED=yes/no`). GUI off → service installed but disabled
  and stopped; GUI on → enabled and started. `wg gui on|off|status`
  toggles afterwards; `wg agent
  status|start|stop|restart|token-create|token-rotate|
  identity-secret-rotate` manages the agent and its credentials.
- **Dual-Check authorisation** (Alex's decision, 2026-12-09, same
  principle as docker-watchdog): Express checks first (UX, early
  403); the agent checks authoritatively. The agent gets no
  boolean — it gets a signed user identity (short-lived HMAC
  token, shared secret in `<base>/agent-identity-secret`, mode
  600), verifies the signature itself, then loads the user and
  permissions from `users.db` and checks the permission for
  exactly that action. Forged flags, wrong roles and expired or
  revoked identities are rejected with 403 + audit log.
- **Permission system foundation:** roles `superadmin` / `admin` /
  `viewer` and permissions (`clients:read/create/delete`,
  `server:read/restart`, `logs:read`, `users:manage`,
  `settings:read/write`) in the separate `<base>/users.db`.
  Peers and users are strictly separate. No self-registration;
  users only via `wg user create|list|reset-password|delete`
  (root, GUI on) or the API with `users:manage`. Passwords hashed
  with scrypt; initial superadmin `superadmin` / `superadmin`
  with `must_change_password=1`; forgot-password via one-time
  CLI reset token (no e-mail).
- `wg list --json`, `wg add [name] [--public-key <key>]`,
  `wg server show --json` (JSON output for the agent).
- Agent tests in `tests/run.sh`: `node --check`, mocked
  `journalctl`, systemctl service-state tracking, installer
  dry-run for GUI on/off, `wg gui on/off` toggling, and the agent
  API end to end (401/403/404/405, forged booleans/signatures,
  expired identities, claimed-role rejection, must-change
  gate, password-change revocation, reset-token single use,
  token rotation, missing identity secret failing closed,
  private keys never in responses or logs).
- **Phase 3 — web GUI** (`web/server/` Express backend,
  `web/frontend/` React 19 + TypeScript + Vite + Tailwind v4
  app on a trimmed TailAdmin React template — only the UI
  components actually used were vendored, see
  `web/frontend/src/components/ui/README.md`). Pages: login,
  forgot-password, forced first-login password change,
  dashboard, clients (+ add/revoke/export, search, pagination),
  client detail (+ profile export, QR code, download), server
  (details, start/stop/restart, sync, logs, doctor), settings
  (read-only config, agent health, user management for
  superadmin). Mobile-first: tables stay tables on phones,
  horizontally scrollable, verified at 390px with a real
  browser login. The backend runs unprivileged as
  `wireguard-gui`, talks to the agent only, and serves the
  frontend build itself. `wg web status|start|stop|restart`
  manages the backend; `wg gui on/off` starts/stops agent and
  backend together.
- **Session revocation** (`<base>/express-session-revocations.json`):
  logout revokes that session, password change/reset revokes
  every session of the user — a self-contained session cookie
  alone can no longer outlive a password change.
- The agent token is now also stored in `<base>/agent-token`
  (mode 600) when created/rotated, so the Express backend can
  authenticate to the agent; the hash file is unchanged. Group
  `wireguard-gui` gets read access (640) to the token and the
  identity secret at install / `wg gui on` time.
- `GUI_BIND` / `GUI_PORT` settings (default `127.0.0.1:51823`)
  for the Express backend.

### Changed

- Migration preserves all `AllowedIPs` verbatim, including the
  extra `10.255.250.1/32` in the Samsung S22 client (stored
  profile, `allowed-ips` file and export profile). Migration
  migrates everything as-is and never removes anything; Alex
  deletes the dead `10.255.250.1/32` entry himself as a separate
  manual step.
- `file_client_add` no longer creates an empty `private.key`
  for a device-held client; `wg migrate-to-sqlite` no longer
  skips a client only because its private key is missing.

## [0.1.0] - 2026-12-09

### Added

- Interactive `install.sh`: interface, private network CIDR, server IP,
  listen port, endpoint, client DNS, IP forwarding, base install path
  (default `/etc/wireguard`) and storage mode (file or SQLite).
- Modular `wg` CLI: `clients`, `list`, `add`, `revoke`, `export`, `status`,
  `server start|stop|restart|status|show`, `doctor`, `sync`, `--help`,
  `--version`, interactive menu.
- File storage backend (default) and optional SQLite storage backend.
  In SQLite mode the database is the source of truth for the CLI and
  `wg0.conf` plus client profiles are generated from it.
- `wg doctor` and `wg sync` regenerate `wg0.conf` from the current storage.
- Storage migration helpers: file to SQLite import, SQLite to file export,
  both with a backup taken first.
- Backup of `wg0.conf` before every change, file locking, config
  validation with `wg-quick strip` before applying.
- Documentation: README, `docs/ARCHITECTURE.md`, `docs/CONFIGURATION.md`,
  `docs/SECURITY.md`, `docs/CLI.md`, `docs/STORAGE.md`.
- Test suite `tests/run.sh` with mocked `wg` / `wg-quick` / `systemctl`.

### Fixed

- Duplicate `rm -rf "$dir"` in the original `add_client` failure path
  (now a single rollback path).
