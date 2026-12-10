import { useMemo } from "react";
import { formatBytes } from "../lib/api";

// TrafficChart: a dependency-free SVG area chart (0.2.7).
//
// The TailAdmin demo charts use ApexCharts; vendoring that
// library would add a dependency (and its CSS/JS weight) for
// one small chart, and the GUI is meant to work offline with
// the smallest possible footprint. This chart is plain SVG:
// two series (received / sent, per-interval bytes from the
// agent's traffic series), a shared y scale, grid lines and
// a legend. It scales to any width (viewBox, height auto), so
// it renders at 390px without overflow — the page itself
// never scrolls sideways because of it.
//
// Points are bucket-averaged down to at most 240 when the
// range is long (90 days at 5-minute samples is ~26k
// points); the average keeps the shape honest instead of
// dropping samples.
const MAX_POINTS = 240;
const WIDTH = 600;
const HEIGHT = 220;
const MARGIN = { top: 8, right: 8, bottom: 24, left: 52 };
const RX_COLOR = "#465fff";
const TX_COLOR = "#22c55e";

export interface TrafficPoint {
  sampled_at: string;
  rx_bytes: number;
  tx_bytes: number;
}

function downsample(points: TrafficPoint[]): TrafficPoint[] {
  if (points.length <= MAX_POINTS) return points;
  const bucket = Math.ceil(points.length / MAX_POINTS);
  const out: TrafficPoint[] = [];
  for (let i = 0; i < points.length; i += bucket) {
    const slice = points.slice(i, i + bucket);
    const rx = slice.reduce((s, p) => s + p.rx_bytes, 0) / slice.length;
    const tx = slice.reduce((s, p) => s + p.tx_bytes, 0) / slice.length;
    out.push({ sampled_at: slice[slice.length - 1].sampled_at, rx_bytes: rx, tx_bytes: tx });
  }
  return out;
}

function niceMax(value: number): number {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  const scaled = value / power;
  const nice = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10;
  return nice * power;
}

function shortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export function TrafficChart({
  points,
  receivedLabel,
  sentLabel,
}: {
  points: TrafficPoint[];
  receivedLabel: string;
  sentLabel: string;
}) {
  const data = useMemo(() => downsample(points), [points]);
  const chartW = WIDTH - MARGIN.left - MARGIN.right;
  const chartH = HEIGHT - MARGIN.top - MARGIN.bottom;
  const max = useMemo(
    () => niceMax(Math.max(0, ...data.map((p) => Math.max(p.rx_bytes, p.tx_bytes)))),
    [data],
  );

  function x(i: number): number {
    if (data.length <= 1) return MARGIN.left;
    return MARGIN.left + (i / (data.length - 1)) * chartW;
  }
  function y(value: number): number {
    return MARGIN.top + chartH - (value / max) * chartH;
  }
  function line(values: number[]): string {
    return values.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  }
  function area(values: number[]): string {
    if (values.length === 0) return "";
    const base = MARGIN.top + chartH;
    return `${line(values)} L${x(values.length - 1).toFixed(1)},${base} L${x(0).toFixed(1)},${base} Z`;
  }

  const rxValues = data.map((p) => p.rx_bytes);
  const txValues = data.map((p) => p.tx_bytes);
  const grid = [0, 0.25, 0.5, 0.75, 1];
  const xTicks = data.length > 0 ? [0, Math.floor(data.length / 2), data.length - 1] : [];

  return (
    <div className="w-full">
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="h-auto w-full" role="img" aria-label={receivedLabel}>
        {grid.map((f) => (
          <g key={f}>
            <line
              x1={MARGIN.left}
              x2={WIDTH - MARGIN.right}
              y1={MARGIN.top + chartH - f * chartH}
              y2={MARGIN.top + chartH - f * chartH}
              stroke="currentColor"
              className="text-gray-200 dark:text-gray-800"
              strokeWidth="1"
            />
            <text
              x={MARGIN.left - 6}
              y={MARGIN.top + chartH - f * chartH + 4}
              textAnchor="end"
              fontSize="11"
              className="fill-gray-500 dark:fill-gray-400"
            >
              {formatBytes(f * max)}
            </text>
          </g>
        ))}
        {data.length > 1 && (
          <>
            <path d={area(rxValues)} fill={RX_COLOR} fillOpacity="0.12" />
            <path d={area(txValues)} fill={TX_COLOR} fillOpacity="0.12" />
            <path d={line(rxValues)} fill="none" stroke={RX_COLOR} strokeWidth="2" strokeLinejoin="round" />
            <path d={line(txValues)} fill="none" stroke={TX_COLOR} strokeWidth="2" strokeLinejoin="round" />
          </>
        )}
        {xTicks.map((i) => (
          <text
            key={i}
            x={x(i)}
            y={HEIGHT - 6}
            textAnchor={i === 0 ? "start" : i === data.length - 1 ? "end" : "middle"}
            fontSize="11"
            className="fill-gray-500 dark:fill-gray-400"
          >
            {shortDate(data[i].sampled_at)}
          </text>
        ))}
      </svg>
      <div className="mt-1 flex flex-wrap gap-4 text-xs text-gray-500 dark:text-gray-400">
        <span className="flex items-center gap-1.5">
          <span className="inline-block size-2.5 rounded-full" style={{ backgroundColor: RX_COLOR }} />
          {receivedLabel}
        </span>
        <span className="flex items-center gap-1.5">
          <span className="inline-block size-2.5 rounded-full" style={{ backgroundColor: TX_COLOR }} />
          {sentLabel}
        </span>
      </div>
    </div>
  );
}
