import type { ReactNode } from "react";
import { Card } from "./ui/card";
import { Table } from "./ui/table";

// DataTable: the mobile-first table wrapper (Alex's binding rule).
// Tables STAY tables on mobile — no card layout substitute.
// The table itself scrolls horizontally inside a clean container
// (overflow-x-auto) with sensible per-column min-widths, so buttons
// are never cut off and long values wrap only at sensible points.
// The page itself never scrolls sideways.
export function DataTable({ children, labelledBy }: { children: ReactNode; labelledBy?: string }) {
  return (
    <Card className="p-0! overflow-hidden">
      <div className="overflow-x-auto" aria-label={labelledBy}>
        <Table className="text-sm">{children}</Table>
      </div>
    </Card>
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
