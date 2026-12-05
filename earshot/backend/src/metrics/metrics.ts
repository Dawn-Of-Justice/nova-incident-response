// Measurement (brief B7): per-incident timings and the overall numbers, computed from the
// timestamps the store already records. Pure functions: nothing here reads the clock or a database.
//
// Honesty rules:
// - Every duration starts at `alertReceivedAt`, the moment Earshot's webhook accepted the
//   alert (Earshot's own clock, so all the durations are comparable).
// - A missing or unreadable timestamp gives null, never 0 and never a guess. A duration that
//   would be negative (clocks disagree) is null too, and the incident carries a warning.
// - There is no timestamp for "first verified check". The proxy is the first follow-up
//   (`firstFollowupAt`: the first typed or spoken question put to Earshot, which is answered
//   with live signal numbers). It is labelled as a proxy everywhere it is shown.
// - The manual-triage baseline is hand-timed and does not exist yet: it is "not measured"
//   unless the operator supplies a value, and no comparison is made without one.

import type { Incident } from "../intake/store.ts";

export interface IncidentTimings {
  incidentId: number;
  alertAt: string;
  briefingPostedAt: string | null;
  firstResponderSeenAt: string | null;
  firstFollowupAt: string | null;
  resolvedAt: string | null;
  alertToBriefingMs: number | null;
  alertToFirstResponderMs: number | null;
  alertToFirstFollowupMs: number | null;
  /** Same number as alertToFirstFollowupMs, named for what it stands in for. A proxy. */
  alertToFirstVerifiedCheckMs: number | null;
  alertToResolvedMs: number | null;
  /**
   * true: briefing posted at or before the first responder was seen. false: the responder
   * came first, or came and there was no briefing. null: no responder seen yet, or a
   * timestamp could not be read.
   */
  briefingBeforeResponder: boolean | null;
  warnings: string[];
}

export interface DurationStats {
  n: number;
  medianMs: number | null;
  meanMs: number | null;
  minMs: number | null;
  maxMs: number | null;
}

export interface MetricsSummary {
  incidents: { total: number; open: number; resolved: number };
  briefingBeforeResponder: {
    /** Incidents where a first responder was seen: the ones this share can be judged on. */
    eligible: number;
    before: number;
    /** The responder came first (including when no briefing was ever posted). */
    notBefore: number;
    /** Of `notBefore`: no briefing was posted at all. */
    noBriefing: number;
    /** Incidents with no responder seen yet: left out of the share. */
    noResponderYet: number;
    /** before / eligible, or null when eligible is 0 (not "0%"). */
    share: number | null;
  };
  alertToBriefing: DurationStats;
  alertToFirstResponder: DurationStats;
  alertToFirstFollowup: DurationStats;
  firstVerifiedCheck: {
    basis: "first-followup-proxy";
    basisNote: string;
    earshot: DurationStats;
    baseline: { measured: boolean; seconds: number | null; source: string };
    /** baseline - Earshot median, in ms; positive means Earshot was faster. Null unless both exist. */
    medianImprovementMs: number | null;
  };
  notes: string[];
}

const PROXY_NOTE =
  "No timestamp records a first verified check. The proxy is the first follow-up: the first question put to Earshot, which it answers with live signal numbers. It is when a responder first asked for evidence, not proof that they checked it.";

function parse(iso: string | null): number | null {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** `to - from` in ms; null if either is missing/unreadable, or if it would be negative. */
function between(from: string | null, to: string | null, label: string, warnings: string[]): number | null {
  const a = parse(from);
  const b = parse(to);
  if (to !== null && b === null) warnings.push(`${label}: timestamp could not be read`);
  if (a === null || b === null) return null;
  if (b < a) {
    warnings.push(`${label}: happened before the alert was received, so it is not counted`);
    return null;
  }
  return b - a;
}

export function timingsFor(incident: Incident): IncidentTimings {
  const warnings: string[] = [];
  const alertAt = incident.alertReceivedAt;
  if (parse(alertAt) === null) warnings.push("alert time could not be read");

  const alertToFirstFollowupMs = between(alertAt, incident.firstFollowupAt, "first follow-up", warnings);
  const briefing = parse(incident.briefingPostedAt);
  const responder = parse(incident.firstResponderSeenAt);

  let briefingBeforeResponder: boolean | null = null;
  if (incident.firstResponderSeenAt !== null && responder !== null) {
    briefingBeforeResponder = incident.briefingPostedAt === null ? false : briefing === null ? null : briefing <= responder;
  }

  return {
    incidentId: incident.id,
    alertAt,
    briefingPostedAt: incident.briefingPostedAt,
    firstResponderSeenAt: incident.firstResponderSeenAt,
    firstFollowupAt: incident.firstFollowupAt,
    resolvedAt: incident.resolvedAt,
    alertToBriefingMs: between(alertAt, incident.briefingPostedAt, "briefing", warnings),
    alertToFirstResponderMs: between(alertAt, incident.firstResponderSeenAt, "first responder", warnings),
    alertToFirstFollowupMs,
    alertToFirstVerifiedCheckMs: alertToFirstFollowupMs,
    alertToResolvedMs: between(alertAt, incident.resolvedAt, "resolved", warnings),
    briefingBeforeResponder,
    warnings,
  };
}

export function stats(values: Array<number | null>): DurationStats {
  const xs = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
  if (xs.length === 0) return { n: 0, medianMs: null, meanMs: null, minMs: null, maxMs: null };
  const mid = Math.floor(xs.length / 2);
  const median = xs.length % 2 ? xs[mid]! : (xs[mid - 1]! + xs[mid]!) / 2;
  return {
    n: xs.length,
    medianMs: median,
    meanMs: xs.reduce((s, v) => s + v, 0) / xs.length,
    minMs: xs[0]!,
    maxMs: xs[xs.length - 1]!,
  };
}

export interface BaselineInput {
  /** Hand-timed manual triage, in seconds. Null: not measured. */
  seconds: number | null;
  source: string;
}

/** MANUAL_TRIAGE_BASELINE_S: a positive number of seconds, or nothing. Anything else is ignored, not guessed at. */
export function baselineFromEnv(env: Record<string, string | undefined>): BaselineInput {
  const raw = env.MANUAL_TRIAGE_BASELINE_S?.trim();
  if (!raw) return { seconds: null, source: "not measured" };
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    return { seconds: null, source: `not measured (MANUAL_TRIAGE_BASELINE_S="${raw}" is not a positive number of seconds)` };
  }
  return { seconds: n, source: "MANUAL_TRIAGE_BASELINE_S" };
}

export function summarise(incidents: Incident[], baseline: BaselineInput = { seconds: null, source: "not measured" }): MetricsSummary {
  const timings = incidents.map(timingsFor);

  const eligible = timings.filter((t) => t.firstResponderSeenAt !== null && t.briefingBeforeResponder !== null);
  const before = eligible.filter((t) => t.briefingBeforeResponder === true).length;
  const noBriefing = eligible.filter((t) => t.briefingPostedAt === null).length;

  const earshot = stats(timings.map((t) => t.alertToFirstVerifiedCheckMs));
  const baselineMs = baseline.seconds === null ? null : baseline.seconds * 1000;

  const notes: string[] = [
    "Durations run from the moment Earshot received the alert.",
    "\"Briefing posted\" is the first post (from the signals alone). The fuller briefing with past incidents and runbooks edits that message about 30 seconds later and has no timestamp of its own.",
  ];
  const warned = timings.filter((t) => t.warnings.length > 0).length;
  if (warned) {
    notes.push(`${warned} incident${warned === 1 ? " has" : "s have"} a timestamp that was missing, unreadable or out of order; those values are left out.`);
  }

  return {
    incidents: {
      total: incidents.length,
      open: incidents.filter((i) => i.status === "firing").length,
      resolved: incidents.filter((i) => i.status === "resolved").length,
    },
    briefingBeforeResponder: {
      eligible: eligible.length,
      before,
      notBefore: eligible.length - before,
      noBriefing,
      noResponderYet: timings.filter((t) => t.firstResponderSeenAt === null).length,
      share: eligible.length === 0 ? null : before / eligible.length,
    },
    alertToBriefing: stats(timings.map((t) => t.alertToBriefingMs)),
    alertToFirstResponder: stats(timings.map((t) => t.alertToFirstResponderMs)),
    alertToFirstFollowup: stats(timings.map((t) => t.alertToFirstFollowupMs)),
    firstVerifiedCheck: {
      basis: "first-followup-proxy",
      basisNote: PROXY_NOTE,
      earshot,
      baseline: { measured: baseline.seconds !== null, seconds: baseline.seconds, source: baseline.source },
      medianImprovementMs: baselineMs !== null && earshot.medianMs !== null ? baselineMs - earshot.medianMs : null,
    },
    notes,
  };
}
