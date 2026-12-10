// src/lib/logparse.ts - parse journalctl short-format log lines
// into table rows (Zeit | Quelle | Meldung), one row per line.
//
// journalctl's default short format is:
//   Dec 10 15:30:01 node1.maralexno.de wg-quick[87220]: [#] ip link add ...
//   Dec 10 15:30:01 node1.maralexno.de systemd[1]: Started WireGuard ...
// i.e. timestamp, host, unit[pid]: message. The Quelle column
// shows host + unit, the Zeit column the timestamp.
//
// Lines that do not match (an odd line, a wrapped line, a
// different format) fall back gracefully: the whole line goes
// into the Meldung column, Zeit/Quelle stay empty. A line is
// never dropped and parsing never throws.
export interface ParsedLogLine {
  time: string;
  source: string;
  message: string;
}

const JOURNAL_RE =
  /^([A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})\s+(\S+)\s+(\S+?):\s?(.*)$/;

export function parseLogLine(line: string): ParsedLogLine {
  const m = JOURNAL_RE.exec(line);
  if (!m) return { time: "", source: "", message: line };
  return { time: m[1], source: `${m[2]} ${m[3]}`, message: m[4] };
}
