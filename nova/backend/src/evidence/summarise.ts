// Turns one metric series into one plain sentence with times (brief B2: "reduce to a few
// facts"). Deterministic on purpose: these sentences are what the briefing cites as
// [Signal n], so they must say only what the numbers show.
//
// - baseline: median of the points up to 10 minutes before the alert started firing
//   (the alert rule's "for" window means symptoms begin minutes before that);
// - onset: the first point where the value leaves the baseline band and stays out for a
//   minute (four 15-second points), so one noisy sample does not count;
// - the band is 50% of the baseline or the signal's absolute tolerance, whichever is larger.

import type { Point } from "./prometheus.ts";
import { formatValue, type SignalSpec } from "./signals.ts";

export interface Summary {
  status: "changed" | "steady" | "no-data";
  direction: "up" | "down" | "none";
  baseline: number | null;
  current: number | null;
  /** Highest point after the onset when rising, lowest when falling */
  extreme: number | null;
  extremeAt: number | null;
  onsetAt: number | null;
  /** Fell to zero and stayed there: the strongest kind of signal (e.g. workers stopped) */
  zeroSince: number | null;
  /** Left the band, then came back inside it */
  recovered: boolean;
}

const PERSIST_POINTS = 4;
const BASELINE_GAP_S = 600;

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function hhmm(tS: number): string {
  return `${new Date(tS * 1000).toISOString().slice(11, 16)} UTC`;
}

const NO_DATA: Summary = {
  status: "no-data",
  direction: "none",
  baseline: null,
  current: null,
  extreme: null,
  extremeAt: null,
  onsetAt: null,
  zeroSince: null,
  recovered: false,
};

export function summarise(points: Point[], alertStartS: number, spec: SignalSpec): Summary {
  if (points.length === 0) return NO_DATA;

  const early = points.filter((p) => p.t <= alertStartS - BASELINE_GAP_S);
  const basePoints = early.length >= PERSIST_POINTS ? early : points.slice(0, Math.max(1, Math.floor(points.length / 4)));
  const baseline = median(basePoints.map((p) => p.v));
  const band = Math.max(0.5 * Math.abs(baseline), spec.absTolerance);
  const side = (v: number) => (v - baseline > band ? 1 : baseline - v > band ? -1 : 0);
  const current = points.at(-1)!.v;

  let onsetIndex = -1;
  for (let i = 0; i < points.length && onsetIndex < 0; i++) {
    const s = side(points[i]!.v);
    if (s === 0) continue;
    const run = points.slice(i, i + PERSIST_POINTS);
    // Near the end of the window, accept a shorter run rather than miss a fresh change.
    if (run.length >= Math.min(PERSIST_POINTS, 2) && run.every((p) => side(p.v) === s)) onsetIndex = i;
  }

  if (onsetIndex < 0) {
    return { ...NO_DATA, status: "steady", baseline, current };
  }

  const direction = side(points[onsetIndex]!.v) > 0 ? "up" : "down";
  const after = points.slice(onsetIndex);
  const extremePoint = after.reduce((best, p) => (direction === "up" ? (p.v > best.v ? p : best) : p.v < best.v ? p : best));

  let zeroSince: number | null = null;
  const nearZero = (v: number) => Math.abs(v) < spec.absTolerance / 4;
  if (direction === "down" && nearZero(current) && !nearZero(baseline)) {
    let i = points.length - 1;
    while (i > 0 && nearZero(points[i - 1]!.v)) i--;
    zeroSince = points[i]!.t;
  }

  return {
    status: "changed",
    direction,
    baseline,
    current,
    extreme: extremePoint.v,
    extremeAt: extremePoint.t,
    onsetAt: points[onsetIndex]!.t,
    zeroSince,
    recovered: side(current) === 0,
  };
}

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

export function describe(spec: SignalSpec, s: Summary): string {
  const f = (v: number | null) => formatValue(v ?? 0, spec.unit);
  if (s.status === "no-data") return `No data for ${lowerFirst(spec.label)} in this window.`;
  if (s.status === "steady") return `${spec.label} is steady at about ${f(s.current)}.`;

  if (s.zeroSince !== null) {
    return `${spec.label} fell from ${f(s.baseline)} to zero at ${hhmm(s.zeroSince)} and has stayed there.`;
  }
  if (s.recovered) {
    return `${spec.label} ${s.direction === "up" ? "spiked to" : "dipped to"} ${f(s.extreme)} at ${hhmm(s.extremeAt!)} and is back to ${f(s.current)}.`;
  }
  const verb = s.direction === "up" ? "rose" : "fell";
  let text = `${spec.label} ${verb} from ${f(s.baseline)} to ${f(s.current)}, starting around ${hhmm(s.onsetAt!)}`;
  // Mention the peak only when the value has come down by a quarter of the rise or more;
  // smaller gaps are wobble, not a peak.
  if (s.direction === "up" && s.extreme! - s.current! > 0.25 * (s.extreme! - s.baseline!)) {
    text += ` (peak ${f(s.extreme)} at ${hhmm(s.extremeAt!)})`;
  }
  return `${text}.`;
}
