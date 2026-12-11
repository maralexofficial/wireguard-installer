// src/components/FilterBar.tsx - the generic, standalone
// filter components (0.2.17, Alex 2026-12-11: "Filter
// Components und pagination Components generisch ... So kann
// man Filter und pagination auch ohne Tabelle nutzen").
//
// FilterBar is a collapsible filter box, usable anywhere —
// with or without a table. DataTable composes it through its
// optional `filters` prop, so every filtered table gets
// exactly this look; pages must NOT restyle it locally (see
// docs/GUI.md, "one shared look").
//
// Behaviour (the Audit page is the reference implementation):
// - On small screens the box starts COLLAPSED: a "Filter"
//   disclosure button (with the number of active filters as a
//   badge when any are set) expands it on tap.
// - From the sm breakpoint up it is ALWAYS OPEN, the fields
//   laid out side-by-side in a flex row with wrapping — never
//   stacked full-width.
// - FilterSearch / FilterSelect are the shared field building
//   blocks (label + input/select, same widths everywhere).
// - With `onSubmit` the bar renders a <form> (Apply/Reset
//   buttons live inside, as on the Audit page); without it a
//   plain <div> — the search applies on every keystroke.
import type { ReactNode } from "react";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Field, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { ChevronDownIcon, ChevronUpIcon } from "../icons";

export interface FilterBarProps {
  toggleLabel: string;
  activeCount?: number;
  open: boolean;
  onToggle: () => void;
  onSubmit?: (e: React.FormEvent) => void;
  children: ReactNode;
}

export function FilterBar({ toggleLabel, activeCount = 0, open, onToggle, onSubmit, children }: FilterBarProps) {
  const content = (
    <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">{children}</div>
  );
  return (
    <div className="flex flex-col gap-3">
      <div className="sm:hidden">
        <Button type="button" variant="outline" onClick={onToggle} aria-expanded={open}>
          {toggleLabel}
          {activeCount > 0 && (
            <Badge variant="light" color="info" className="ml-2">
              {activeCount}
            </Badge>
          )}
          {open ? <ChevronUpIcon className="ml-2" /> : <ChevronDownIcon className="ml-2" />}
        </Button>
      </div>
      <div className={open ? "block" : "hidden sm:block"}>
        {onSubmit ? (
          <form onSubmit={onSubmit}>{content}</form>
        ) : (
          <div>{content}</div>
        )}
      </div>
    </div>
  );
}

export interface FilterSearchProps {
  id: string;
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
}

export function FilterSearch({ id, label, placeholder, value, onChange, className }: FilterSearchProps) {
  return (
    <Field className={className ?? "sm:w-64"}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input
        id={id}
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        autoComplete="off"
      />
    </Field>
  );
}

export interface FilterSelectOption {
  value: string;
  label: string;
}

export interface FilterSelectProps {
  id: string;
  label: string;
  value: string;
  onValueChange: (value: string) => void;
  options: FilterSelectOption[];
  className?: string;
}

export function FilterSelect({ id, label, value, onValueChange, options, className }: FilterSelectProps) {
  return (
    <Field className={className ?? "sm:w-56"}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select value={value} onValueChange={(v) => onValueChange(v ?? "")}>
        <SelectTrigger id={id}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}
