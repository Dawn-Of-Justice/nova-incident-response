// What is posted in a thread under the briefing once the incident resolves: a DRAFT postmortem
// (brief B8.4) and the conversation transcript. One place to come back to later, never mixed
// up with another incident. The content is built by agent/postmortem.ts, only from what
// Earshot recorded (the alert, the briefing, the conversation, the timestamps); this file lays
// it out within Discord's limits.

import { NO_OWNER, type PostmortemDraft, type TimelineEntry } from "./agent/postmortem.ts";
import type { EmbedJson, MessageJson } from "./discord/format.ts";
import type { Incident, StoredTurn } from "./intake/store.ts";

const GREEN = 0x3b6d11;
const MESSAGE_LIMIT = 1900;
const LIMITS = { fieldValue: 1024, embedTotal: 5000, messageTotal: 5800, embedsPerMessage: 10, timelineChunk: 3800 };

const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);
/** Shows in each reader's own time zone. */
const at = (iso: string) => `<t:${unix(iso)}:t>`;
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

export function duration(fromIso: string, toIso: string): string {
  const s = Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Bullet lines as one or more fields: a long list continues in another field, never loses lines. */
function bulletFields(name: string, lines: string[]): EmbedJson["fields"] {
  const fields: EmbedJson["fields"] = [];
  let current: string[] = [];
  let used = 0;
  const flush = () => {
    fields.push({ name: fields.length ? `${name} (continued)` : name, value: current.join("\n") });
    current = [];
    used = 0;
  };
  for (const line of lines.length ? lines : ["—"]) {
    const item = clip(`• ${line}`, LIMITS.fieldValue);
    if (current.length && used + item.length + 1 > LIMITS.fieldValue) flush();
    current.push(item);
    used += item.length + 1;
  }
  flush();
  return fields;
}

function timelineLine(e: TimelineEntry, i: number): string {
  return clip(`**${i + 1}.** ${e.at ? at(e.at) : "—"} ${e.text} · ${e.source}`, 600);
}

/** Lines in chunks that each fit an embed description. */
function chunkLines(lines: string[], max: number): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const line of lines) {
    if (current && current.length + line.length + 1 > max) {
      chunks.push(current);
      current = "";
    }
    current = current ? `${current}\n${line}` : line;
  }
  if (current) chunks.push(current);
  return chunks;
}

function embedSize(e: EmbedJson): number {
  return e.title.length + e.description.length + e.footer.text.length + e.fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
}

/** Embeds into messages that respect Discord's per-message limits (10 embeds, 6,000 characters in all). */
function packMessages(embeds: EmbedJson[]): MessageJson[] {
  const messages: MessageJson[] = [];
  let current: EmbedJson[] = [];
  let used = 0;
  const flush = () => {
    if (current.length) messages.push({ content: "", embeds: current, allowedMentions: { parse: [] } });
    current = [];
    used = 0;
  };
  for (const e of embeds) {
    const size = embedSize(e);
    if (current.length >= LIMITS.embedsPerMessage || (current.length && used + size > LIMITS.messageTotal)) flush();
    current.push(e);
    used += size;
  }
  flush();
  return messages;
}

/**
 * The postmortem draft as messages: a summary embed (signals, what the records said, stale
 * runbooks, suggested follow-ups, what stayed open), then the cited timeline. Everything is
 * labelled a DRAFT: Earshot wrote it from what it recorded, and a person finishes it.
 */
export function buildPostmortem(incident: Incident, draft: PostmortemDraft, turns: StoredTurn[]): MessageJson[] {
  const base = (title: string) => ({
    title: clip(title, 256),
    color: GREEN,
    footer: { text: `Earshot · incident #${incident.id} · draft postmortem` },
    timestamp: incident.resolvedAt ?? incident.startedAt,
  });
  const heading = `DRAFT postmortem · #${incident.id} ${incident.alertname} on ${incident.service}`;

  const spoken = turns.filter((t) => t.kind === "voice").length;
  const typed = turns.filter((t) => t.kind === "typed").length;
  const conversation =
    turns.length === 0
      ? "Nobody asked Earshot anything during this incident."
      : `${spoken} spoken exchange${spoken === 1 ? "" : "s"} and ${typed} typed question${typed === 1 ? "" : "s"}. The full transcript follows.`;

  const stale = draft.stale.map((s) => `**${s.title}** [${s.docId}] — owner: ${s.owner === NO_OWNER ? `_${NO_OWNER}_` : `**${s.owner}**`}. ${s.reason}`);
  if (draft.staleNote) stale.push(draft.staleNote);
  if (!stale.length) stale.push("None found: the briefing cited no superseded runbook and no responder contradicted the current one.");

  const followUps = draft.followUps.map((f) => `${f.text} _(timeline line ${f.line})_`);
  if (draft.followUpsNote) followUps.push(draft.followUpsNote);
  else if (!draft.followUps.length) followUps.push("None: nothing in the timeline or briefing supported a follow-up.");
  if (draft.dropped) {
    const n = draft.dropped;
    followUps.push(`${n} drafted suggestion${n === 1 ? " was" : "s were"} dropped: the timeline and briefing did not support ${n === 1 ? "it" : "them"}.`);
  }

  const sections: { name: string; lines: string[] }[] = [
    { name: "What the signals showed", lines: draft.signals },
    { name: "What the records said", lines: draft.records },
    { name: "Stale runbooks", lines: stale },
    { name: "Suggested follow-ups", lines: followUps },
    { name: "Still open when it was briefed", lines: draft.stillOpen },
    { name: "Conversation", lines: [conversation] },
  ];
  const description =
    "**Draft.** Earshot wrote this from what it recorded; check it before it is filed. " +
    (incident.resolvedAt
      ? `Fired ${at(incident.startedAt)}, resolved ${at(incident.resolvedAt)}: **${duration(incident.startedAt, incident.resolvedAt)}**.`
      : `Fired ${at(incident.startedAt)}.`);

  // Fields fill an embed up to its character budget; the rest continue in the next one.
  const embeds: EmbedJson[] = [];
  let embed: EmbedJson = { ...base(heading), description, fields: [] };
  for (const field of sections.filter((s) => s.lines.length).flatMap((s) => bulletFields(s.name, s.lines))) {
    if (embed.fields.length && embedSize(embed) + field.name.length + field.value.length > LIMITS.embedTotal) {
      embeds.push(embed);
      embed = { ...base(`${heading} (continued)`), description: "—", fields: [] };
    }
    embed.fields.push(field);
  }
  embeds.push(embed);

  chunkLines(draft.timeline.map(timelineLine), LIMITS.timelineChunk).forEach((chunk, i) => {
    embeds.push({ ...base(i === 0 ? "Timeline (every line cited)" : "Timeline (continued)"), description: chunk, fields: [] });
  });
  return packMessages(embeds);
}

function turnText(t: StoredTurn): string {
  if (t.kind === "typed") return `${at(t.at)} **Asked (typed):** “${t.heard}”`;
  const lines = [`${at(t.at)} **Heard:** “${t.heard || "…"}”`, `**Earshot:** ${t.said}${t.interrupted ? " _(interrupted)_" : ""}`];
  if (t.sources.length) lines.push(`-# Sources: ${t.sources.join(" ")}`);
  return lines.join("\n");
}

/** The transcript as messages under Discord's 2,000-character limit, oldest first. */
export function buildTranscript(turns: StoredTurn[]): string[] {
  if (turns.length === 0) return [];
  const messages: string[] = [];
  let current = "**Transcript**";
  for (const t of turns) {
    const piece = turnText(t).slice(0, MESSAGE_LIMIT - 20);
    if (current.length + piece.length + 2 > MESSAGE_LIMIT) {
      messages.push(current);
      current = piece;
    } else {
      current += `\n\n${piece}`;
    }
  }
  messages.push(current);
  return messages;
}
