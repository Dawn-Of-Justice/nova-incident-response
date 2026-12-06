// The briefing agent (brief B3): retrieve, compare, respond, with every claim cited.
//
// Nova asks Gemini Enterprise one question built from the alert and the signals, and asks
// for five labelled lines with [doc-id] citations. Then it verifies in code, because a model's
// answer is not evidence by itself:
// - a cited id must exist in the corpus (metadata.jsonl); unknown ids are dropped;
// - a line left with no valid source moves to "Still open" (no unsourced claims);
// - "First check now" must cite a runbook whose status is "current"; a step that only a
//   superseded runbook gives is never shown as the thing to do;
// - "none found" is said plainly: no similar incident means the cause stays open
//   (the novel-disk-full case).

import type { Evidence } from "../evidence/gather.ts";
import type { Briefing, Source } from "./briefing.ts";
import type { Corpus, CorpusDoc, CorpusIndex } from "./corpus.ts";
import type { Enterprise } from "./enterprise.ts";

export const LABELS = ["SEEN_BEFORE", "WHAT_HELPED", "FIRST_CHECK", "CONFLICT", "STILL_OPEN"] as const;
export type Label = (typeof LABELS)[number];
export type Lines = Partial<Record<Label, string>>;

const NOT_CONSULTED = "Past incidents and the current runbook were not consulted";
const DOC_ID = /\b((?:inc|rb|own|dep)-[a-z0-9]+(?:-[a-z0-9]+)*)\b/g;

const stripTags = (s: string) => s.replace(/\s*\[(?:Alert|Signal [\d–-]+)\]/g, "").trim();

export function buildQuery(evidence: Evidence, runbookId: string | undefined): string {
  const facts = [
    stripTags(evidence.alert.short),
    ...evidence.signals.filter((s) => s.summary.status !== "no-data").map((s) => stripTags(s.text)),
  ];
  return [
    "You are Nova, briefing TinkerCart's on-call engineer about a live alert. Search TinkerCart's incident records and runbooks.",
    "",
    "What is happening now (verified live facts; they are not documents, do not cite them):",
    ...facts.map((f) => `- ${f}`),
    "",
    runbookId
      ? `The alert's runbook is ${runbookId}. Use its version marked current; a superseded version may only be mentioned as outdated.`
      : "Use only runbook versions marked current; a superseded version may only be mentioned as outdated.",
    "",
    "Reply with exactly these five lines and nothing else. Plain text in English, no markdown, no headings.",
    "End every line with the ids of the documents it comes from, in square brackets. Example:",
    "WHAT_HELPED: Restarting the order workers restored service; the current runbook now allows that only after checking payments latency. [inc-2026-014] [rb-checkout-timeouts-v3]",
    "SEEN_BEFORE: the most similar past incident: its id, its date and how it resembles now. Write \"none found\" if nothing is similar.",
    "WHAT_HELPED: what resolved that incident, and whether the current runbook still advises it.",
    "FIRST_CHECK: the single first check the current runbook gives for this situation, as one concrete step.",
    "CONFLICT: where a past fix and the current runbook disagree, or \"none\".",
    "STILL_OPEN: what the records and these facts do not establish.",
  ].join("\n");
}

/** Reads the labelled lines, tolerating markdown, numbering and wrapped lines. */
export function parseLines(text: string): Lines {
  const lines: Lines = {};
  let current: Label | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\*\*/g, "").trim();
    const m = /^[\s\-*#\d.)]*\b(SEEN_BEFORE|WHAT_HELPED|FIRST_CHECK|CONFLICT|STILL_OPEN)\b\s*[:：-]\s*(.*)$/i.exec(line);
    if (m) {
      current = m[1]!.toUpperCase() as Label;
      lines[current] = m[2]!.trim();
    } else if (current && line) {
      lines[current] = `${lines[current]} ${line}`.trim();
    }
  }
  return lines;
}

const isNone = (s: string) => /^(none|none found|nothing|no (similar|matching|past|such)|n\/a)\b/i.test(s.replace(/^["']/, ""));

function citedIds(text: string): string[] {
  return [...new Set([...text.matchAll(DOC_ID)].map((m) => m[1]!))];
}

/** The line's text without its id citations, and its ids rendered as tags. */
function render(text: string, ids: string[]): string {
  const clean = text
    .replace(/\s*[\[(]\s*(?:(?:inc|rb|own|dep)-[a-z0-9-]+\s*[,;]?\s*)+[\])]/g, "")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();
  return `${clean} ${ids.map((id) => `[${id}]`).join(" ")}`.trim();
}

export interface Verified {
  sections: Briefing["sections"];
  stillOpen: string[];
  cited: CorpusDoc[];
  dropped: string[];
}

/** The current version of a runbook, by its id without version (e.g. rb-checkout-timeouts). */
function currentRunbook(index: CorpusIndex, runbookId: string | undefined): CorpusDoc | undefined {
  if (!runbookId) return undefined;
  return [...index.values()].find((d) => d.docType === "runbook" && d.runbookId === runbookId && d.status === "current");
}

export function verify(lines: Lines, index: CorpusIndex, runbookId?: string): Verified {
  const sections: Briefing["sections"] = {};
  const stillOpen: string[] = [];
  const cited = new Map<string, CorpusDoc>();
  const dropped: string[] = [];

  const valid = (text: string): CorpusDoc[] => {
    const docs: CorpusDoc[] = [];
    for (const id of citedIds(text)) {
      const doc = index.get(id);
      if (doc) docs.push(doc);
      else dropped.push(id);
    }
    return docs;
  };
  const keep = (heading: keyof Briefing["sections"], text: string, docs: CorpusDoc[]) => {
    (sections[heading] ??= []).push(render(text, docs.map((d) => d.id)));
    for (const d of docs) cited.set(d.id, d);
  };

  const runbook = currentRunbook(index, runbookId);
  let seenIncidents: CorpusDoc[] = [];

  const seen = lines.SEEN_BEFORE?.trim();
  if (seen) {
    const docs = valid(seen);
    seenIncidents = docs.filter((d) => d.docType === "incident");
    if (isNone(seen) && docs.length === 0) stillOpen.push("No similar past incident was found in TinkerCart's records.");
    else if (docs.length) keep("Seen before?", seen, docs);
    else stillOpen.push(`Not confirmed by a cited record: ${render(seen, [])}`);
  }

  const helped = lines.WHAT_HELPED?.trim();
  if (helped && !isNone(helped)) {
    let docs = valid(helped);
    // "What resolved that incident": uncited, it is about the incident named just before
    // (and the current runbook, if it says so).
    if (docs.length === 0 && seenIncidents.length) {
      docs = [...seenIncidents, ...(runbook && /runbook/i.test(helped) ? [runbook] : [])];
    }
    if (docs.length) keep("What helped then", helped, docs);
    else stillOpen.push(`Not confirmed by a cited record: ${render(helped, [])}`);
  }

  const conflict = lines.CONFLICT?.trim();
  if (conflict && !isNone(conflict)) {
    const docs = valid(conflict);
    if (docs.length) keep("What helped then", `Conflict: ${conflict}`, docs);
    else stillOpen.push(`Possible conflict, not confirmed by a cited record: ${render(conflict, [])}`);
  }

  const first = lines.FIRST_CHECK?.trim();
  if (first && !isNone(first)) {
    let docs = valid(first);
    // The question asked for the first check of the alert's own current runbook: uncited, it
    // is attributed to that runbook (and only if the corpus has a current version of it).
    if (docs.length === 0 && runbook) docs = [runbook];
    const runbooks = docs.filter((d) => d.docType === "runbook");
    const current = runbooks.filter((d) => d.status === "current");
    if (current.length) keep("First check now", first, docs.filter((d) => d.docType !== "runbook" || d.status === "current"));
    else if (runbooks.length) stillOpen.push("The first check found came only from a superseded runbook version, so it is not shown. Use the current runbook.");
    else stillOpen.push("No first check could be confirmed from the current runbook.");
  }

  const open = lines.STILL_OPEN?.trim();
  if (open && !isNone(open)) {
    for (const d of valid(open)) cited.set(d.id, d);
    stillOpen.push(render(open, []));
  }

  return { sections, stillOpen, cited: [...cited.values()], dropped: [...new Set(dropped)] };
}

/** Combines the evidence-only briefing with what the records say. */
export function withRecords(base: Briefing, verified: Verified): Briefing {
  const docSources: Source[] = verified.cited.map((d) => ({ tag: `[${d.id}]`, title: d.title, ...(d.url ? { url: d.url } : {}) }));
  const stillOpen = [
    ...base.stillOpen.filter((l) => !l.startsWith(NOT_CONSULTED) && l !== "The cause is not established."),
    ...verified.stillOpen,
    "The cause is not established.",
  ];
  return {
    kind: "full",
    sections: { "What is happening": base.sections["What is happening"] ?? [], ...verified.sections },
    stillOpen: [...new Set(stillOpen)],
    sources: [...base.sources, ...docSources],
    ...(base.nextStep ? { nextStep: base.nextStep } : {}),
    ...(base.rollback ? { rollback: base.rollback } : {}),
  };
}

export interface AgentDeps {
  enterprise: Enterprise;
  corpus: Corpus;
  log: (message: string, fields?: Record<string, unknown>) => void;
}

export interface Consulted {
  briefing: Briefing;
  session: string | null;
}

export interface BriefingAgent {
  consult(evidence: Evidence, base: Briefing, runbookId: string | undefined): Promise<Consulted>;
}

export function createAgent(deps: AgentDeps): BriefingAgent {
  return {
    async consult(evidence, base, runbookId) {
      const started = Date.now();
      const [answer, index] = await Promise.all([deps.enterprise.assist(buildQuery(evidence, runbookId)), deps.corpus.index()]);
      const verified = verify(parseLines(answer.text), index, runbookId);
      deps.log("agent: records consulted", {
        ms: Date.now() - started,
        cited: verified.cited.map((d) => d.id),
        dropped: verified.dropped,
        movedToStillOpen: verified.stillOpen.length,
      });
      return { briefing: withRecords(base, verified), session: answer.session };
    },
  };
}
