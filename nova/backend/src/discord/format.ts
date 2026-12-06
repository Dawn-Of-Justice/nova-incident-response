// Briefing -> Discord message. Pure functions, no discord.js imports, so they are tested
// without a bot. The result is plain JSON that discord.js accepts as-is.
//
// Discord limits: embed title 256, description 4096, field value 1024, total 6000 characters.

import { publicUrl } from "../links.ts";
import { SECTION_HEADINGS, type Briefing } from "../agent/briefing.ts";
import type { Incident } from "../intake/store.ts";
import { hhmm } from "../evidence/summarise.ts";

export interface EmbedJson {
  title: string;
  url?: string;
  description: string;
  color: number;
  fields: { name: string; value: string; inline?: boolean }[];
  footer: { text: string };
  timestamp: string;
}

export interface MessageJson {
  content: string;
  embeds: EmbedJson[];
  allowedMentions: { parse: never[] };
}

export const COLORS = {
  firing: 0xe24b4a,
  unavailable: 0xba7517,
  resolved: 0x3b6d11,
} as const;

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function bullets(lines: string[], max = 1024): string {
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    const item = `• ${line}`;
    if (used + item.length + 1 > max - 12) {
      out.push(`…and ${lines.length - out.length} more`);
      break;
    }
    out.push(item);
    used += item.length + 1;
  }
  return out.join("\n");
}

function seconds(fromIso: string, toIso: string): number {
  return Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 1000));
}

function minutes(fromIso: string, toIso: string): string {
  const m = Math.round(seconds(fromIso, toIso) / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function toMessage(incident: Incident, briefing: Briefing, alertLink = ""): MessageJson {
  const resolved = incident.status === "resolved";
  const startedS = Date.parse(incident.startedAt) / 1000;

  // <t:unix:t> renders in each reader's own time zone; <t:unix:R> as "5 minutes ago".
  const local = (s: number, relative = false) =>
    `<t:${Math.floor(s)}:t>${relative ? `, <t:${Math.floor(s)}:R>` : ""}`;
  const resolvedS = resolved ? Date.parse(incident.resolvedAt!) / 1000 : 0;
  const status = resolved
    ? `**Resolved** at ${hhmm(resolvedS)} (${local(resolvedS)}), after ${minutes(incident.startedAt, incident.resolvedAt!)}.`
    : `**Firing** since ${hhmm(startedS)} (${local(startedS, true)}).`;
  const note = briefing.consulting
    ? "\nFirst briefing from the alert and the metrics. *Consulting past incidents and runbooks…*"
    : briefing.kind === "evidence-only"
      ? "\nBriefing from the alert and the metrics. Past incidents and runbooks were not consulted."
      : briefing.kind === "unavailable"
        ? "\nThe full briefing could not be built; these are the alert's own facts."
        : "\nFrom the alert, the metrics and TinkerCart's incident records and runbooks.";

  const fields: EmbedJson["fields"] = [];
  for (const heading of SECTION_HEADINGS) {
    const lines = briefing.sections[heading];
    if (lines?.length) fields.push({ name: heading, value: bullets(lines) });
  }
  if (briefing.stillOpen.length) fields.push({ name: "Still open", value: bullets(briefing.stillOpen) });
  if (briefing.sources.length) {
    fields.push({
      name: "Sources",
      value: bullets(
        briefing.sources.map((s) => {
          const url = publicUrl(s.url);
          return url ? `${s.tag} [${s.title}](${url})` : `${s.tag} ${s.title}`;
        }),
      ),
    });
  }

  const briefedAfter = incident.briefingPostedAt ? seconds(incident.alertReceivedAt, incident.briefingPostedAt) : null;
  const footer = [`Nova · incident #${incident.id}`, briefedAfter !== null ? `briefed ${briefedAfter}s after the alert` : ""]
    .filter(Boolean)
    .join(" · ");

  const color = resolved ? COLORS.resolved : briefing.kind === "unavailable" ? COLORS.unavailable : COLORS.firing;
  const embed: EmbedJson = {
    title: clip(`${resolved ? "Resolved: " : ""}${incident.alertname} on ${incident.service}`, 256),
    description: clip(status + note, 4096),
    color,
    fields,
    footer: { text: footer },
    timestamp: resolved ? incident.resolvedAt! : incident.alertReceivedAt,
  };
  const link = publicUrl(alertLink);
  if (link) embed.url = link;

  return {
    content: resolved
      ? `Resolved: ${incident.alertname} on ${incident.service}`
      : `Page: ${incident.alertname} on ${incident.service}`,
    embeds: [embed],
    // Never ping anyone from a briefing.
    allowedMentions: { parse: [] },
  };
}

/** A plain-text answer to a follow-up, kept under Discord's 2,000-character message limit. */
export function toAnswer(lines: string[]): string {
  return clip(lines.join("\n"), 2000);
}
