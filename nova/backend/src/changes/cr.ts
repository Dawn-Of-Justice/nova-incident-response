// Change requests (CRs): when an incident needs a change to TinkerCart (a rollback, a config
// change, a code fix), an on-call engineer asks Nova to raise one. Nova drafts it from the
// request and the incident's own facts; a SECOND on-call engineer approves or rejects it in
// Discord; an approved CR is filed as an issue on TinkerCart's repository. Nova never makes the
// change itself.
//
// The draft is held to the briefing's rules: the "why" uses only facts Nova was given, each with
// its source tag ([Alert], [Signal n], a record id); nothing is presented as a confirmed cause.

import type { Briefing } from "../agent/briefing.ts";
import type { TextModel } from "../agent/postmortem.ts";
import type { Incident } from "../intake/store.ts";
import type { PullRequestStatus } from "./github.ts";

export interface CrReason {
  text: string;
  /** [Alert], [Signal 2], [inc-2026-014] ... : always one the incident's facts carry */
  source: string;
}

export interface CrDraft {
  title: string;
  /** What to change, in a sentence or two */
  change: string;
  why: CrReason[];
  risk: string;
  rollback: string;
  verify: string;
  /** "model" when Gemini drafted the free-text parts, "template" when it could not */
  drafter: "model" | "template";
}

export type CrStatus = "pending" | "approved" | "rejected" | "filed" | "failed";

export interface ChangeRequest {
  id: number;
  incidentId: number | null;
  requestedBy: string;
  request: string;
  draft: CrDraft;
  status: CrStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  issueUrl: string | null;
  messageId: string | null;
  /** For a code-fix pull request: where it stood when Nova last looked (null before the first look) */
  prState: PullRequestStatus | null;
  createdAt: string;
}

const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const TAG = /\[(Alert|Signal \d+|Deploy|Logs|(?:inc|rb|own|dep)-[a-z0-9-]+)\]/g;

/** The incident's facts, one per line, each ending in its source tag: what the draft may use. */
export function incidentFacts(briefing: Briefing | null): { text: string; source: string }[] {
  if (!briefing) return [];
  const facts: { text: string; source: string }[] = [];
  for (const heading of ["What is happening", "Seen before?", "What helped then", "First check now"] as const) {
    for (const line of briefing.sections[heading] ?? []) {
      const tags = [...line.matchAll(TAG)].map((m) => `[${m[1]}]`);
      if (!tags.length) continue;
      facts.push({ text: oneLine(line.replace(TAG, "")), source: tags[0]! });
    }
  }
  return facts.slice(0, 14);
}

const SYSTEM = `You draft change requests (CRs) for TinkerCart's on-call engineers during an incident. An engineer asked for a change; a second engineer will approve or reject it, and a person will make it.
Use ONLY the request and the numbered facts given. Never invent numbers, versions, causes, owners or commands that are not in them. Do not state a cause as confirmed.
Answer as JSON: {"title": string (under 80 characters, imperative, e.g. "Roll back checkout-api to v41"), "change": string (what to change, one or two sentences), "why": [{"fact": number, "text": string}] (one to four facts that motivate the change, text in your words but only what that fact says), "risk": string (one or two sentences: what could go wrong doing it), "rollback": string (how to undo it), "verify": string (how to tell it worked, using the signals in the facts)}.`;

/** Drafts the CR. A model failure, timeout or unusable answer falls back to a plain template. */
export async function draftChangeRequest(input: {
  request: string;
  incident: Incident | null;
  facts: { text: string; source: string }[];
  model?: TextModel;
  timeoutMs?: number;
}): Promise<CrDraft> {
  const { request, incident, facts } = input;
  const template: CrDraft = {
    title: clip(`CR: ${oneLine(request)}`, 90),
    change: oneLine(request),
    why: facts.slice(0, 3).map((f) => ({ text: f.text, source: f.source })),
    risk: "To be assessed by the approver before making the change.",
    rollback: "Undo the change the same way it was made; the author confirms the steps before starting.",
    verify: incident ? `The ${incident.alertname} alert resolves and the signals in this CR return to their baseline.` : "The symptoms that motivated the change are gone.",
    drafter: "template",
  };
  if (!input.model) return template;
  const prompt = [
    `Request from the on-call engineer: ${oneLine(request)}`,
    incident ? `Incident #${incident.id}: ${incident.alertname} on ${incident.service}, ${incident.status}.` : "No incident is open.",
    "Facts:",
    ...facts.map((f, i) => `${i + 1}. ${f.text}`),
  ].join("\n");
  try {
    const raw = await input.model.generate(SYSTEM, prompt, AbortSignal.timeout(input.timeoutMs ?? 25_000));
    const j = JSON.parse(raw) as Record<string, unknown>;
    const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? clip(oneLine(v), max) : null);
    const title = str(j.title, 90);
    const change = str(j.change, 500);
    if (!title || !change) return template;
    const why: CrReason[] = [];
    for (const w of Array.isArray(j.why) ? j.why : []) {
      const n = Number((w as { fact?: unknown }).fact);
      const text = str((w as { text?: unknown }).text, 300);
      const fact = facts[n - 1];
      if (fact && text && !why.some((x) => x.source === fact.source && x.text === text)) why.push({ text, source: fact.source });
    }
    return {
      title,
      change,
      why: why.length ? why.slice(0, 4) : template.why,
      risk: str(j.risk, 400) ?? template.risk,
      rollback: str(j.rollback, 400) ?? template.rollback,
      verify: str(j.verify, 400) ?? template.verify,
      drafter: "model",
    };
  } catch {
    return template;
  }
}

/** The GitHub issue an approved CR becomes. */
export function issueBody(cr: ChangeRequest, incident: Incident | null, links: { briefing?: string; records?: (id: string) => string | null }): string {
  const d = cr.draft;
  const source = (tag: string) => {
    const id = tag.slice(1, -1);
    const url = /^(inc|rb|own|dep)-/.test(id) ? links.records?.(id) : null;
    return url ? `[${tag}](${url})` : tag;
  };
  return [
    `**Change request CR-${cr.id}**${incident ? ` for incident #${incident.id}, \`${incident.alertname}\` on \`${incident.service}\`` : ""}.`,
    `Requested by <discord:${cr.requestedBy}>, approved by <discord:${cr.decidedBy}>${cr.decidedBy === cr.requestedBy ? "" : " (a second on-call engineer)"} at ${cr.decidedAt}.`,
    "",
    "### Change",
    d.change,
    "",
    "### Why (from the incident's evidence)",
    ...(d.why.length ? d.why.map((w) => `- ${w.text} ${source(w.source)}`) : ["- No incident evidence attached."]),
    "",
    "### Risk",
    d.risk,
    "",
    "### Rollback",
    d.rollback,
    "",
    "### How to verify",
    d.verify,
    "",
    "---",
    `_Drafted by Nova${d.drafter === "model" ? " (Gemini, from the incident's facts only)" : " (template)"} from the request "${clip(oneLine(cr.request), 200)}". Nova does not make changes: a person does, after review.${links.briefing ? ` Briefing: ${links.briefing}` : ""}_`,
  ].join("\n");
}
