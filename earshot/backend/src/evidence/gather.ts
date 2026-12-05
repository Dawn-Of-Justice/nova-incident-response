// Collects the evidence for one incident (brief B2): one [Alert] fact from the stored alert,
// and one [Signal n] fact per metric, ordered by when each one started to move. The order is
// itself evidence: it is what tells a stalled worker from a slow payment provider.
//
// The tags are Earshot's own citations. Gemini Enterprise can only cite documents in the
// data store; alert and metric facts are not in it (brief B3, "Two kinds of source").
//
// Deploys (`GET /deploys`) join here once the world serves them.

import type { Incident, StoredAlert } from "../intake/store.ts";
import type { PrometheusClient } from "./prometheus.ts";
import { SIGNALS, type SignalSpec } from "./signals.ts";
import { describe, hhmm, summarise, type Summary } from "./summarise.ts";

export interface AlertFact {
  tag: "[Alert]";
  /** Everything the alert says, description included: for the agent */
  text: string;
  /** Name, summary and start only: for the briefing, where space is short */
  short: string;
  link: string;
}

export interface SignalFact {
  tag: string;
  id: string;
  label: string;
  text: string;
  summary: Summary;
  error?: string;
}

export interface Evidence {
  incidentId: number;
  window: { startS: number; endS: number; stepS: number };
  alert: AlertFact;
  signals: SignalFact[];
  /** Which signals moved first, grouping ones within a minute; null if fewer than two moved */
  sequence: string | null;
}

export interface GatherInput {
  incident: Incident;
  alerts: StoredAlert[];
  prometheus: PrometheusClient;
  nowMs?: number;
  specs?: SignalSpec[];
}

const LOOKBACK_S = 30 * 60; // contract section 4: the 30 minutes before startsAt
const MAX_POINTS = 1000;

function sentence(s: string): string {
  const t = s.trim();
  return t === "" || /[.!?]$/.test(t) ? t : `${t}.`;
}

function alertFact(incident: Incident, alerts: StoredAlert[], alertStartS: number): AlertFact {
  const first = alerts[0];
  const summary = first?.annotations.summary ?? "";
  const description = first?.annotations.description ?? "";
  const parts = [
    `${incident.alertname} on ${incident.service}: ${sentence(summary || "no summary given")}`,
    description ? sentence(description) : "",
    `Firing since ${hhmm(alertStartS)}.`,
    alerts.length > 1 ? `${alerts.length} alerts in this group.` : "",
  ];
  return {
    tag: "[Alert]",
    text: parts.filter(Boolean).join(" "),
    short: [parts[0], parts[2], parts[3]].filter(Boolean).join(" "),
    link: first?.generatorUrl || first?.dashboardUrl || "",
  };
}

// Signals that started within this long of each other are reported as starting together:
// at a 15-second step, a smaller gap is not a reliable order.
const TOGETHER_S = 60;

function describeSequence(moved: SignalFact[]): string | null {
  if (moved.length < 2) return null;
  const groups: SignalFact[][] = [];
  for (const f of moved) {
    const group = groups.at(-1);
    if (group && f.summary.onsetAt! - group[0]!.summary.onsetAt! <= TOGETHER_S) group.push(f);
    else groups.push([f]);
  }
  const name = (f: SignalFact) => `${f.label.toLowerCase()} ${f.tag}`;
  const list = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
  const part = (g: SignalFact[]) =>
    g.length === 1
      ? `${name(g[0]!)} at ${hhmm(g[0]!.summary.onsetAt!)}`
      : `${list(g.map(name))} together at ${hhmm(g[0]!.summary.onsetAt!)}`;
  if (groups.length === 1) return `All moved within a minute of each other: ${part(groups[0]!)}.`;
  return `First to move: ${groups.map(part).join("; then ")}.`;
}

function rank(f: SignalFact): number {
  if (f.summary.status === "changed") return f.summary.onsetAt!;
  return f.summary.status === "steady" ? Number.MAX_SAFE_INTEGER - 1 : Number.MAX_SAFE_INTEGER;
}

export async function gatherEvidence(input: GatherInput): Promise<Evidence> {
  const { incident, alerts, prometheus } = input;
  const specs = input.specs ?? SIGNALS;
  const nowS = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const alertStartS = Math.floor(Date.parse(incident.startedAt) / 1000);

  const startS = alertStartS - LOOKBACK_S;
  // A resolved incident: look a little past the end, so the recovery shows.
  const resolvedS = incident.resolvedAt ? Math.floor(Date.parse(incident.resolvedAt) / 1000) + 300 : nowS;
  const endS = Math.max(Math.min(nowS, resolvedS), startS + 60);
  const stepS = Math.max(15, Math.ceil((endS - startS) / MAX_POINTS));

  const results = await Promise.allSettled(specs.map((spec) => prometheus.queryRange(spec.query, startS, endS, stepS)));

  const facts: SignalFact[] = specs.map((spec, i) => {
    const result = results[i]!;
    if (result.status === "rejected") {
      const error = result.reason instanceof Error ? result.reason.message : String(result.reason);
      const summary = summarise([], alertStartS, spec);
      return { tag: "", id: spec.id, label: spec.label, text: `Could not read ${spec.label.toLowerCase()}: ${error}.`, summary, error };
    }
    const summary = summarise(result.value, alertStartS, spec);
    return { tag: "", id: spec.id, label: spec.label, text: describe(spec, summary), summary };
  });

  facts.sort((a, b) => rank(a) - rank(b));
  facts.forEach((f, i) => (f.tag = `[Signal ${i + 1}]`));

  const sequence = describeSequence(facts.filter((f) => f.summary.status === "changed"));

  return {
    incidentId: incident.id,
    window: { startS, endS, stepS },
    alert: alertFact(incident, alerts, alertStartS),
    signals: facts,
    sequence,
  };
}

/** The evidence as tagged lines: for logs now, and the agent's input next. */
export function renderEvidence(e: Evidence): string {
  return [
    `${e.alert.tag} ${e.alert.text}`,
    ...e.signals.map((f) => `${f.tag} ${f.text}`),
    ...(e.sequence ? [e.sequence] : []),
  ].join("\n");
}
