// src/components/SessionList.tsx - one user's GUI sessions
// (0.2.10): which browsers are logged in as this user, from
// where, since when, last active — with a per-session logout.
// Shared by /users (expandable row, manager/superadmin) and
// /account (own sessions). A table, like every table in this
// GUI — it stays a table on mobile inside DataTable's
// horizontal scroll container.
//
// The backend sends device/browser/os as display strings. Brand
// and OS names (Windows, Chrome, macOS) are language-neutral;
// only the three "Unknown …" fallbacks are English, so they are
// mapped to the translated strings here — the backend stays
// free of i18n.
import { useTranslation } from "react-i18next";
import { formatDateTime, type GuiSession } from "../lib/api";
import { DataTable, EmptyRow } from "./DataTable";
import { ActionButton } from "./ActionButton";
import { Badge } from "./ui/badge";
import { Spinner } from "./ui/spinner";
import { TableBody, TableCell, TableHeader, TableRow } from "./ui/table";
import { LogOutIcon } from "../icons";

const headerCell = "min-w-28 px-4 py-3 text-left font-medium text-gray-500";
const bodyCell = "px-4 py-3 whitespace-nowrap";

export function SessionList({
  sessions,
  revokingId,
  onRevoke,
}: {
  sessions: GuiSession[] | null;
  revokingId?: string | null;
  onRevoke: (session: GuiSession) => void;
}) {
  const { t } = useTranslation("common");
  const { i18n } = useTranslation();

  function display(value: string, unknownKey: string): string {
    if (value === "Unknown device" || value === "Unknown browser" || value === "Unknown OS") {
      return t(`sessions.${unknownKey}`);
    }
    return value;
  }

  return (
    <DataTable labelledBy={t("sessions.title")}>
      <TableHeader>
        <TableRow className="border-b border-gray-200 dark:border-gray-800">
          <TableCell isHeader className={headerCell}>{t("sessions.device")}</TableCell>
          <TableCell isHeader className={headerCell}>{t("sessions.ip")}</TableCell>
          <TableCell isHeader className={headerCell}>{t("sessions.since")}</TableCell>
          <TableCell isHeader className={headerCell}>{t("sessions.lastActive")}</TableCell>
          <TableCell isHeader className={headerCell}>{t("sessions.actions")}</TableCell>
        </TableRow>
      </TableHeader>
      <TableBody>
        {sessions === null && (
          <TableRow>
            <TableCell colSpan={5} className="px-4 py-8 text-center text-sm text-gray-500">
              <Spinner /> {t("loading")}
            </TableCell>
          </TableRow>
        )}
        {sessions !== null && sessions.length === 0 && <EmptyRow colSpan={5}>{t("sessions.none")}</EmptyRow>}
        {sessions?.map((s) => (
          <TableRow key={s.id} className="border-b border-gray-100 last:border-0 dark:border-gray-800">
            <TableCell className="min-w-40 px-4 py-3">
              <span className="font-medium">{display(s.device, "unknownDevice")}</span>
              {s.current && (
                <Badge variant="light" color="info" className="ml-2">
                  {t("sessions.current")}
                </Badge>
              )}
              <span className="block text-xs text-gray-500 dark:text-gray-400">
                {display(s.browser, "unknownBrowser")} · {display(s.os, "unknownOs")}
              </span>
            </TableCell>
            <TableCell className={bodyCell}>{s.ip ?? "—"}</TableCell>
            <TableCell className={bodyCell}>{formatDateTime(s.created_at, i18n.language)}</TableCell>
            <TableCell className={bodyCell}>{formatDateTime(s.last_seen_at, i18n.language)}</TableCell>
            <TableCell className="px-4 py-3">
              <ActionButton
                icon={LogOutIcon}
                label={t("sessions.revoke")}
                variant="outline"
                disabled={revokingId === s.id}
                onClick={() => onRevoke(s)}
              />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </DataTable>
  );
}
