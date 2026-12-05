// The incident report, posted in a thread under the briefing once the incident resolves: one
// place to come back to later, never mixed up with another incident. Written only from what
// Earshot recorded (the alert, the briefing, the conversation, the timestamps); a cited
// postmortem draft (brief B8.4) can build on it later.

import type { Briefing } from "./agent/briefing.ts";
import type { EmbedJson, MessageJson } from "./discord/format.ts";
import type { Incident, StoredTurn } from "./intake/store.ts";

const GREEN = 0x3b6d11;
const MESSAGE_LIMIT = 1900;

const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);
/** Shows in each reader's own time zone. */
const at = (iso: string) => `<t:${unix(iso)}:t>`;

export function duration(fromIso: string, toIso: string): string {
  const s = Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

function bullets(lines: string[], max = 1024): string {
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    const item = `• ${line}`;
    if (used + item.length + 1 > max - 16) {
      out.push(`…and ${lines.length - out.length} more`);
      break;
    }
    out.push(item);
    used += item.length + 1;
  }
  return out.join("\n") || "—";
}

function timeline(incident: Incident, turns: StoredTurn[]): string[] {
  const lines = [`${at(incident.startedAt)} Alert fired: ${incident.alertname} on ${incident.service}`];
  if (incident.briefingPostedAt) {
    lines.push(`${at(incident.briefingPostedAt)} Briefing posted, ${duration(incident.alertReceivedAt, incident.briefingPostedAt)} after the alert reached Earshot`);
  }
  if (incident.firstResponderSeenAt) {
    lines.push(`${at(incident.firstResponderSeenAt)} First responder arrived, ${duration(incident.startedAt, incident.firstResponderSeenAt)} after the alert`);
  }
  const firstTurn = turns[0];
  if (firstTurn) lines.push(`${at(firstTurn.at)} First question to Earshot (${firstTurn.kind === "voice" ? "spoken" : "typed"})`);
  if (incident.resolvedAt) {
    lines.push(`${at(incident.resolvedAt)} Resolved, ${duration(incident.startedAt, incident.resolvedAt)} after it fired`);
  }
  return lines;
}

/** The report embed: timeline, what the signals showed, the conversation in short, what stayed open. */
export function buildReport(incident: Incident, briefing: Briefing | null, turns: StoredTurn[]): MessageJson {
  const spoken = turns.filter((t) => t.kind === "voice").length;
  const typed = turns.filter((t) => t.kind === "typed").length;
  const conversation =
    turns.length === 0
      ? "Nobody asked Earshot anything during this incident."
      : `${spoken} spoken exchange${spoken === 1 ? "" : "s"} and ${typed} typed question${typed === 1 ? "" : "s"}. The full transcript follows.`;

  const fields: EmbedJson["fields"] = [
    { name: "Timeline", value: bullets(timeline(incident, turns)) },
    { name: "What the signals showed", value: bullets(briefing?.sections["What is happening"] ?? ["No briefing was recorded."]) },
    { name: "Conversation", value: conversation },
  ];
  if (briefing?.stillOpen.length) fields.push({ name: "Still open when it was briefed", value: bullets(briefing.stillOpen) });

  const embed: EmbedJson = {
    title: `Incident report · #${incident.id} ${incident.alertname} on ${incident.service}`.slice(0, 256),
    description: incident.resolvedAt
      ? `Fired ${at(incident.startedAt)}, resolved ${at(incident.resolvedAt)}: **${duration(incident.startedAt, incident.resolvedAt)}**.`
      : `Fired ${at(incident.startedAt)}.`,
    color: GREEN,
    fields,
    footer: { text: `Earshot · incident #${incident.id} report` },
    timestamp: incident.resolvedAt ?? incident.startedAt,
  };
  return { content: "", embeds: [embed], allowedMentions: { parse: [] } };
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
