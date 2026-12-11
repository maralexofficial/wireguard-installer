// src/components/Pagination.tsx - the generic, standalone
// Pagination component (0.2.17, Alex 2026-12-11: "Filter
// Components und pagination Components generisch ... So kann
// man Filter und pagination auch ohne Tabelle nutzen").
//
// Page controls + per-page select (25/50/100), usable anywhere
// — with or without a table. DataTable composes it through its
// optional `pagination` prop, so every paginated table gets
// exactly this look; pages must NOT restyle it locally (see
// docs/GUI.md, "one shared look"). The per-page select is a
// real <select> (shared Select); `idPrefix` keeps its id unique
// when several instances share one page (e.g. two SessionLists).
import { useTranslation } from "react-i18next";
import { PER_PAGE_OPTIONS } from "../lib/pagination";
import { Button } from "./ui/button";
import { Field, FieldLabel } from "./ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

export interface PaginationControlsProps {
  page: number;
  pageCount: number;
  total: number;
  perPage: number;
  onPageChange: (page: number) => void;
  onPerPageChange: (perPage: number) => void;
  idPrefix?: string;
  disabled?: boolean;
}

export function PaginationControls({
  page,
  pageCount,
  total,
  perPage,
  onPageChange,
  onPerPageChange,
  idPrefix = "pagination",
  disabled = false,
}: PaginationControlsProps) {
  const { t } = useTranslation("common");
  return (
    <div className="flex flex-col items-start justify-between gap-2 sm:flex-row sm:items-center">
      <p className="text-sm text-gray-500 dark:text-gray-400">
        {t("pagination.pageOf", { page: page + 1, pages: pageCount })} ·{" "}
        {t("pagination.totalEntries", { count: total })}
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <Field className="w-28">
          <FieldLabel htmlFor={`${idPrefix}-per-page`}>{t("pagination.perPage")}</FieldLabel>
          <Select
            value={String(perPage)}
            onValueChange={(v) => onPerPageChange(Number(v))}
            disabled={disabled}
          >
            <SelectTrigger id={`${idPrefix}-per-page`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PER_PAGE_OPTIONS.map((n) => (
                <SelectItem key={n} value={String(n)}>
                  {n}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Button
          variant="outline"
          size="sm"
          disabled={disabled || page === 0}
          onClick={() => onPageChange(page - 1)}
        >
          {t("pagination.previous")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={disabled || page + 1 >= pageCount}
          onClick={() => onPageChange(page + 1)}
        >
          {t("pagination.next")}
        </Button>
      </div>
    </div>
  );
}
