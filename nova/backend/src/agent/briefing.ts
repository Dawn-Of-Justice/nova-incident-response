// The briefing: the fixed five-part shape from brief B3, as data. Every line carries its
// source tag; anything without a source goes under "Still open".
//
// Until the Gemini Enterprise agent is connected, `fromEvidence` builds the briefing from the
// alert and the signals alone. It never guesses what past incidents or runbooks say: it lists
// them as not consulted, so the parts the agent will add are visibly missing, not invented.

import type { Evidence, SignalFact } from "../evidence/gather.ts";
import type { Incident, StoredAlert } from "../intake/store.ts";

export const SECTION_HEADINGS = [
  "What is happening",
  "Seen before?",
  "What helped then",
  "First check now",
] as const;

export type SectionHeading = (typeof SECTION_HEADINGS)[number];

export interface Source {
  tag: string;
  title: string;
  url?: string;
}

export interface Briefing {
  kind: "evidence-only" | "full" | "unavailable";
  /** Set while Gemini Enterprise is being asked; the message says so until the full briefing lands. */
  consulting?: boolean;
  sections: Partial<Record<SectionHeading, string[]>>;
  stillOpen: string[];
  sources: Source[];
  /** When a release of the alert's service looks like the trigger: what to do next, shown above the rest */
  nextStep?: string;
  /** The rollback the Roll back button proposes (as a change request) */
  rollback?: { service: string; from: string; to: string };
}

const MAX_CHANGED = 4;
const MAX_STEADY = 3;

const tagged = (f: SignalFact) => `${f.text} ${f.tag}`;

/** Signals with no data, said once per cause: six "cannot reach Prometheus" lines become one. */
function missingLines(missing: SignalFact[]): string[] {
  const byError = new Map<string, SignalFact[]>();
  const lines: string[] = [];
  for (const f of missing) {
    if (!f.error) {
      lines.push(f.text);
      continue;
    }
    byError.set(f.error, [...(byError.get(f.error) ?? []), f]);
  }
  for (const [error, facts] of byError) {
    lines.push(facts.length === 1 ? facts[0]!.text : `Could not read ${facts.length} of the signals: ${error}.`);
  }
  return lines;
}

export function fromEvidence(evidence: Evidence, dashboardUrl = ""): Briefing {
  const changed = evidence.signals.filter((s) => s.summary.status === "changed");
  const steady = evidence.signals.filter((s) => s.summary.status === "steady");
  const missing = evidence.signals.filter((s) => s.summary.status === "no-data");

  const happening = [
    `${evidence.alert.short} ${evidence.alert.tag}`,
    ...changed.slice(0, MAX_CHANGED).map(tagged),
    // Steady signals matter: "payments are fine" is what rules a cause out. They come before
    // the sequence line, so if Discord's field limit cuts anything, it cuts that.
    ...steady.slice(0, MAX_STEADY).map(tagged),
    ...(evidence.sequence ? [evidence.sequence] : []),
  ];

  const stillOpen = [
    "Past incidents and the current runbook were not consulted: the corpus search is not connected yet.",
    ...missingLines(missing),
    "The cause is not established.",
  ];

  const signalTags = evidence.signals.map((s) => s.tag);
  const sources: Source[] = [
    { tag: evidence.alert.tag, title: "Grafana alert rule", ...(evidence.alert.link ? { url: evidence.alert.link } : {}) },
  ];
  if (signalTags.length) {
    const n = (tag: string) => tag.replace(/\D/g, "");
    sources.push({
      tag: signalTags.length > 1 ? `[Signal ${n(signalTags[0]!)}–${n(signalTags.at(-1)!)}]` : signalTags[0]!,
      title: "Prometheus, from 30 minutes before the alert",
      ...(dashboardUrl ? { url: dashboardUrl } : {}),
    });
  }

  return { kind: "evidence-only", sections: { "What is happening": happening }, stillOpen, sources };
}

/** When the briefing could not be built: the alert's own facts rather than nothing (brief B1). */
export function unavailable(incident: Incident, alerts: StoredAlert[], reason: string): Briefing {
  const first = alerts[0];
  const summary = first?.annotations.summary ?? `${incident.alertname} on ${incident.service}`;
  return {
    kind: "unavailable",
    sections: { "What is happening": [`${summary} [Alert]`] },
    stillOpen: [`Briefing unavailable: ${reason}`, "The cause is not established."],
    sources: [{ tag: "[Alert]", title: "Grafana alert rule", ...(first?.generatorUrl ? { url: first.generatorUrl } : {}) }],
  };
}
