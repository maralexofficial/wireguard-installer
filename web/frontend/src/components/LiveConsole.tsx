import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../lib/api";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Field, FieldLabel } from "./ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

// LiveConsole (0.2.16): the live tail of the service journals
// on the Server page ("Live-Konsole" tab). The browser opens an
// EventSource to /api/server/logs/stream (Express proxies the
// agent's SSE stream, permission server:logs — same as the Logs
// tab). EventSource reconnects automatically after a drop; the
// connection state is shown as a badge.
//
// Behaviour, decided and documented:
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

const SERVICE_OPTIONS = [
  { id: "gui,agent", labelKey: "console.serviceBoth" },
  { id: "gui", labelKey: "console.serviceGui" },
  { id: "agent", labelKey: "console.serviceAgent" },
  { id: "wg-quick", labelKey: "console.serviceWgQuick" },
] as const;

const LEVEL_OPTIONS = ["emerg", "alert", "crit", "err", "warning", "notice", "info", "debug"] as const;

type ConnectionState = "connected" | "disconnected" | "ended";

interface ConsoleLine {
  id: number;
  text: string;
}

export function LiveConsole() {
  const { t } = useTranslation("server");
  const [services, setServices] = useState("gui,agent");
  const [level, setLevel] = useState("info");
  const [paused, setPaused] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [connection, setConnection] = useState<ConnectionState>("disconnected");
  const [userScrolledUp, setUserScrolledUp] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const nextId = useRef(0);

  useEffect(() => {
    if (paused) {
      setConnection("disconnected");
      return;
    }
    setConnection("disconnected");
    const source = new EventSource(api.serverLogsStreamUrl(services, level, BACKLOG));
    source.onopen = () => setConnection("connected");
    source.onmessage = (event) => {
      const id = nextId.current;
      nextId.current += 1;
      setLines((current) => [...current, { id, text: event.data }].slice(-MAX_LINES));
    };
    source.addEventListener("end", () => {
      setConnection("ended");
      source.close();
    });
    source.onerror = () => setConnection("disconnected");
    return () => source.close();
  }, [services, level, paused]);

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

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
        <Field className="sm:w-56">
          <FieldLabel htmlFor="console-services">{t("console.services")}</FieldLabel>
          <Select value={services} onValueChange={(v) => setServices(v ?? "gui,agent")}>
            <SelectTrigger id="console-services">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SERVICE_OPTIONS.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  {t(option.labelKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field className="sm:w-40">
          <FieldLabel htmlFor="console-level">{t("console.level")}</FieldLabel>
          <Select value={level} onValueChange={(v) => setLevel(v ?? "info")}>
            <SelectTrigger id="console-level">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {LEVEL_OPTIONS.map((l) => (
                <SelectItem key={l} value={l}>
                  {l}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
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
          color={connection === "connected" ? "success" : connection === "ended" ? "gray" : "gray"}
        >
          {connection === "connected"
            ? t("console.connected")
            : connection === "ended"
              ? t("console.ended")
              : t("console.disconnected")}
        </Badge>
      </div>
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
