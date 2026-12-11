// src/lib/auditDetails.ts - pure helpers for the Audit details
// modal (0.2.17). The Details column is gone from the table —
// one action button per row opens a modal with the entry's
// details as a clean key/value list, not one long string.
//
// Detail storage (see agent/lib/audit.js): new rows MAY store a
// JSON object string (e.g. settings-change stores the changed
// keys as {"APP_TITLE": "MX WG", ...}); every older row stores
// a plain "key=value key2=value2" string. Both render here:
// JSON parses to pairs directly, legacy strings parse
// best-effort, anything unparseable falls back to the raw
// string shown as-is. Nothing is ever dropped.
//
// Pure and node-testable (see tests/audit-details-check.js).

export interface AuditDetailPair {
  key: string;
  value: string;
}

export interface ParsedAuditDetail {
  pairs: AuditDetailPair[];
  // The remainder that did not parse as key=value pairs, or the
  // whole detail when nothing parsed at all. Null when the
  // detail parsed cleanly (or was empty).
  raw: string | null;
}

// displayAuditActor: an empty stored actor renders as
// "system" (0.2.17, Alex 2026-12-11) — rows written without a
// user (server actions before the fix, token actions, rejected
// identities) are system rows, not nameless ones. The stored
// value itself is unchanged; only the display maps "" -> system.
export function displayAuditActor(client: string | null | undefined): string {
  const trimmed = (client || "").trim();
  return trimmed || "system";
}

// parseAuditDetail: detail string -> { pairs, raw }.
export function parseAuditDetail(detail: string | null | undefined): ParsedAuditDetail {
  const text = (detail || "").trim();
  if (!text) return { pairs: [], raw: null };

  // Structured rows: a JSON object string. Values must be
  // scalars — a nested object/array value renders as its JSON
  // text instead of "[object Object]".
  if (text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const pairs = Object.entries(parsed as Record<string, unknown>).map(([key, value]) => ({
          key,
          value: value !== null && typeof value === "object" ? JSON.stringify(value) : String(value ?? ""),
        }));
        return { pairs, raw: null };
      }
    } catch {
      // Not valid JSON after all — fall through to the
      // best-effort key=value parse below.
    }
  }

  // Legacy rows: best-effort "key=value" tokens separated by
  // whitespace. A token without "=" belongs to the previous
  // pair's value (values may contain spaces, e.g. a free-text
  // detail); leading tokens without a pair go to `raw`.
  const pairs: AuditDetailPair[] = [];
  const rawParts: string[] = [];
  for (const token of text.split(/\s+/)) {
    const eq = token.indexOf("=");
    if (eq > 0) {
      pairs.push({ key: token.slice(0, eq), value: token.slice(eq + 1) });
    } else if (pairs.length > 0) {
      pairs[pairs.length - 1].value += ` ${token}`;
    } else {
      rawParts.push(token);
    }
  }
  return { pairs, raw: rawParts.length > 0 ? rawParts.join(" ") : null };
}
