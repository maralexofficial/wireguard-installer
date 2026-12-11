import type { ReactNode } from "react";
import { Card } from "./ui/card";
import { Table } from "./ui/table";

// DataTable: the mobile-first table wrapper (Alex's binding rule).
// Tables STAY tables on mobile — no card layout substitute.
// The table itself scrolls horizontally inside a clean container
// (overflow-x-auto) with sensible per-column min-widths, so buttons
// are never cut off and long values wrap only at sensible points.
// The page itself never scrolls sideways.
// The optional title renders a heading inside the card above the
// table (0.2.9: the Client Detail details table keeps its
// "Details" heading next to the titled Profile card); pages
// whose tab already names the table (Server Details, Logs)
// pass no title.
//
// Filter + pagination (0.2.17) are OPTIONAL and opt-in: pass
// `filters` (usually a <FilterBar>) and/or `pagination` (a
// <PaginationControls>) and they render above/below the table
// with the same spacing everywhere. A plain <DataTable> has
// neither — small fixed tables (Server Details Eigenschaft |
// Wert, ClientDetail details, Dashboard summaries) stay exactly
// as they are; only long, growing lists opt in (Audit, Clients,
// Server Logs, Users, Sessions, ClientDetail history). See
// docs/GUI.md, "Filter + Pagination: generic, opt-in".
//
// Page-level list actions (0.2.21, Alex 2026-12-11: the Refresh
// / Add buttons sat top-right — they belong at the marked spot):
// pass `actions` and they render as ONE left-aligned row BELOW
// the FilterBar and directly ABOVE the table — the same spot on
// every list page (Server Logs Refresh, Users Add user, Clients
// Add client), never top-right in the page header. Header
// actions that are not list actions (Server start/stop/restart/
// sync, ClientDetail Back/Revoke) stay in the PageHeader.
export function DataTable({
  children,
  labelledBy,
  title,
  filters,
  actions,
  pagination,
}: {
  children: ReactNode;
  labelledBy?: string;
  title?: string;
  filters?: ReactNode;
  actions?: ReactNode;
  pagination?: ReactNode;
}) {
  return (
    <>
      {filters && <div className="mb-4">{filters}</div>}
      {actions && <div className="mb-4 flex flex-wrap justify-start gap-2">{actions}</div>}
      <Card className="p-0! overflow-hidden">
        {title && (
          <div className="border-b border-gray-200 px-4 py-3 dark:border-gray-800">
            <div className="text-theme-xl font-medium text-gray-800 dark:text-white/90">{title}</div>
          </div>
        )}
        <div className="overflow-x-auto" aria-label={labelledBy}>
          <Table className="text-sm">{children}</Table>
        </div>
      </Card>
      {pagination && <div className="mt-4">{pagination}</div>}
    </>
  );
}

export function EmptyRow({ colSpan, children }: { colSpan: number; children: ReactNode }) {
  return (
    <tr>
      <td colSpan={colSpan} className="px-4 py-8 text-center text-sm text-gray-500 dark:text-gray-400">
        {children}
      </td>
    </tr>
  );
}
