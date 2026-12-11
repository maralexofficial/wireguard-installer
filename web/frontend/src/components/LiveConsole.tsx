import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../lib/api";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Alert, AlertDescription } from "./ui/alert";
import { FilterBar, FilterSelect } from "./FilterBar";

// LiveConsole (0.2.16, reworked 0.2.17 + 0.2.20): the live tail of the
// service journals on the Server page ("Live-Konsole" tab). The
// browser opens an EventSource to /api/server/logs/stream
// (Express proxies the agent's SSE stream, permission
// server:logs — same as the Logs tab). EventSource reconnects
// automatically after a drop; the connection state is shown as
// a badge.
//
// Behaviour, decided and documented:
// - The filter controls (Services + Level + Apply/Reset) live
//   in the SAME generic FilterBar as Audit/Clients/Logs/Users/
//   Sessions (0.2.20, Alex 2026-12-11: "Warum ist hier der
//   Filter nicht einblendbar bzw ausblendbar ..? So wie auf
//   den anderen Seiten? Filter soll nur am PC bzw auf grossen
//   Displays offen sein."): collapsed behind the "Filter"
//   disclosure (active-count badge for non-default pending
//   selections) on mobile, always open side-by-side on
//   desktop. Pause / Clear / Auto-scroll / the connection
//   badge are STREAM controls, not filters — they stay always
//   visible below the FilterBar.
// - The stream connects ON OPEN (mount, or when the tab
//   opens): the initial state is "connecting", never the
//   misleading "disconnected" the 0.2.16 screenshot showed. A
//   stream that never opens shows a visible error with a Retry
//   button instead of sitting on "Disconnected" with no lines.
//   A drop AFTER a successful connect goes back to
//   "connecting" (EventSource retries by itself).
// - Service + Level are PENDING selections (0.2.17, Alex
//   2026-12-11): changing a select no longer restarts the
//   stream immediately. "Apply filters" applies the pending
//   values and restarts the stream; "Reset filters" restores
//   the defaults (gui,agent / info) and restarts with those.
//   Same button styling as the Audit page (Apply primary,
//   Reset outline). While a selection differs from the applied
//   one, Apply is enabled (it is disabled when nothing is
//   pending); Reset is disabled when pending and applied are
//   already the defaults. Applying clears the lines: a fresh
//   stream replays its own backlog, so no stale lines from the
//   previous service/level mix in.
// - Pause closes the EventSource (the agent then kills its
//   journalctl child — a stream never outlives its viewer).
//   Fortsetzen opens a fresh stream, which replays the backlog
//   (last 100 lines), so nothing is silently missed while paused.
// - Auto-scroll is on by default; scrolling up pauses it until
//   the user scrolls back to the bottom (standard behaviour).
// - At most 500 lines are kept; older lines are dropped.
// - The level filter is journalctl -p: the chosen level AND
//   more severe (info shows info, notice, warning, err, ...).
// - A reverse proxy in front of the GUI must not buffer this
//   endpoint (proxy_buffering off) — see docs/GUI.md.
const MAX_LINES = 500;
const BACKLOG = 100;

const DEFAULT_SERVICES = "gui,agent";
const DEFAULT_LEVEL = "info";

const SERVICE_OPTIONS = [
  { id: "gui,agent", labelKey: "console.serviceBoth" },
  { id: "gui", labelKey: "console.serviceGui" },
  { id: "agent", labelKey: "console.serviceAgent" },
  { id: "wg-quick", labelKey: "console.serviceWgQuick" },
] as const;

const LEVEL_OPTIONS = ["emerg", "alert", "crit", "err", "warning", "notice", "info", "debug"] as const;

type ConnectionState = "connecting" | "connected" | "disconnected" | "ended";

interface ConsoleLine {
  id: number;
  text: string;
}

export function LiveConsole() {
  const { t } = useTranslation("server");
  const { t: ta } = useTranslation("audit");
  const [services, setServices] = useState(DEFAULT_SERVICES);
  const [level, setLevel] = useState(DEFAULT_LEVEL);
  const [pendingServices, setPendingServices] = useState(DEFAULT_SERVICES);
  const [pendingLevel, setPendingLevel] = useState(DEFAULT_LEVEL);
  const [paused, setPaused] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  // streamFailed is a boolean on purpose: the translated text
  // renders at render time, so the effect below never depends
  // on `t` — a language change must not restart the stream
  // (the reconnect would replay the backlog as duplicates).
  const [streamFailed, setStreamFailed] = useState(false);
  const [streamKey, setStreamKey] = useState(0);
  const [userScrolledUp, setUserScrolledUp] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const nextId = useRef(0);
  const hasConnected = useRef(false);

  useEffect(() => {
    if (paused) {
      setConnection("disconnected");
      return;
    }
    setConnection("connecting");
    const source = new EventSource(api.serverLogsStreamUrl(services, level, BACKLOG));
    source.onopen = () => {
      hasConnected.current = true;
      setStreamFailed(false);
      setConnection("connected");
    };
    source.onmessage = (event) => {
      const id = nextId.current;
      nextId.current += 1;
      setLines((current) => [...current, { id, text: event.data }].slice(-MAX_LINES));
    };
    source.addEventListener("end", () => {
      setConnection("ended");
      source.close();
    });
    source.onerror = () => {
      // Never connected at all: the stream failed to open —
      // show a real error, do not sit on "Disconnected" with
      // no lines. Connected before: EventSource retries by
      // itself, so this is a reconnect attempt.
      if (!hasConnected.current) {
        setStreamFailed(true);
        setConnection("disconnected");
      } else {
        setConnection("connecting");
      }
    };
    return () => source.close();
  }, [services, level, paused, streamKey]);

  useEffect(() => {
    const box = boxRef.current;
    if (box && autoScroll && !userScrolledUp) {
      box.scrollTop = box.scrollHeight;
    }
  }, [lines, autoScroll, userScrolledUp]);

  function onScroll() {
    const box = boxRef.current;
    if (!box) return;
    // Within 40 px of the bottom counts as "at the bottom":
    // auto-scroll resumes by itself when the user scrolls back.
    setUserScrolledUp(box.scrollHeight - box.scrollTop - box.clientHeight > 40);
  }

  const isDirty = pendingServices !== services || pendingLevel !== level;
  const isDefault =
    pendingServices === DEFAULT_SERVICES &&
    pendingLevel === DEFAULT_LEVEL &&
    services === DEFAULT_SERVICES &&
    level === DEFAULT_LEVEL;

  const activeCount =
    (pendingServices !== DEFAULT_SERVICES ? 1 : 0) + (pendingLevel !== DEFAULT_LEVEL ? 1 : 0);

  function onApply() {
    setServices(pendingServices);
    setLevel(pendingLevel);
    setLines([]);
    // Same as Audit: Apply collapses the box on mobile.
    setFiltersOpen(false);
  }

  function onReset() {
    setPendingServices(DEFAULT_SERVICES);
    setPendingLevel(DEFAULT_LEVEL);
    setServices(DEFAULT_SERVICES);
    setLevel(DEFAULT_LEVEL);
    setLines([]);
  }

  function onRetry() {
    hasConnected.current = false;
    setStreamFailed(false);
    setConnection("connecting");
    setStreamKey((k) => k + 1);
  }

  return (
    <div className="flex flex-col gap-3">
      <FilterBar
        toggleLabel={t("logsFilterToggle")}
        activeCount={activeCount}
        open={filtersOpen}
        onToggle={() => setFiltersOpen(!filtersOpen)}
        onSubmit={(e) => {
          e.preventDefault();
          onApply();
        }}
      >
        <FilterSelect
          id="console-services"
          label={t("console.services")}
          value={pendingServices}
          onValueChange={(v) => setPendingServices(v || DEFAULT_SERVICES)}
          options={SERVICE_OPTIONS.map((option) => ({ value: option.id, label: t(option.labelKey) }))}
        />
        <FilterSelect
          id="console-level"
          label={t("console.level")}
          value={pendingLevel}
          onValueChange={(v) => setPendingLevel(v || DEFAULT_LEVEL)}
          options={LEVEL_OPTIONS.map((l) => ({ value: l, label: l }))}
          className="sm:w-40"
        />
        <div className="flex gap-2">
          <Button type="submit" disabled={!isDirty}>
            {ta("applyFilters")}
          </Button>
          <Button type="button" variant="outline" disabled={isDefault} onClick={onReset}>
            {ta("resetFilters")}
          </Button>
        </div>
      </FilterBar>
      {/* Stream controls, not filters: always visible. */}
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => setPaused(!paused)}>
            {paused ? t("console.resume") : t("console.pause")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setLines([])}
          >
            {t("console.clear")}
          </Button>
        </div>
        <label className="flex cursor-pointer items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
          <input
            type="checkbox"
            checked={autoScroll}
            onChange={(e) => setAutoScroll(e.target.checked)}
            className="h-4 w-4 accent-brand-500"
          />
          {t("console.autoScroll")}
        </label>
        <Badge
          variant="light"
          color={connection === "connected" ? "success" : connection === "connecting" ? "warning" : "gray"}
        >
          {connection === "connected"
            ? t("console.connected")
            : connection === "connecting"
              ? t("console.connecting")
              : connection === "ended"
                ? t("console.ended")
                : t("console.disconnected")}
        </Badge>
      </div>
      {streamFailed && (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span>{t("console.streamFailed")}</span>
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              {t("console.retry")}
            </Button>
          </AlertDescription>
        </Alert>
      )}
      <p className="text-xs text-gray-500 dark:text-gray-400">{t("console.pauseHint")}</p>
      <div
        ref={boxRef}
        onScroll={onScroll}
        className="h-96 overflow-y-auto rounded-lg border border-gray-200 bg-gray-950 p-3 font-mono text-xs leading-5 text-gray-100 dark:border-gray-800"
        aria-live="polite"
      >
        {lines.length === 0 ? (
          <p className="text-gray-400">{paused ? t("console.paused") : t("console.waiting")}</p>
        ) : (
          lines.map((line) => (
            <p key={line.id} className="break-words whitespace-pre-wrap">
              {line.text}
            </p>
          ))
        )}
      </div>
      <p className="text-xs text-gray-500 dark:text-gray-400">
        {t("console.lineCount", { count: lines.length, max: MAX_LINES })}
      </p>
    </div>
  );
}
