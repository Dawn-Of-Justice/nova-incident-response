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

export interface ButtonJson {
  type: 2;
  /** 1 primary, 2 secondary, 3 success, 4 danger, 5 link */
  style: 1 | 2 | 3 | 4 | 5;
  label: string;
  custom_id?: string;
  url?: string;
}

export interface MessageJson {
  content: string;
  embeds: EmbedJson[];
  /** Action rows of buttons; an empty list removes them */
  components?: { type: 1; components: ButtonJson[] }[];
  allowedMentions: { parse: never[] };
}

/** The buttons under a firing incident's briefing (the bot adds "Join voice"); none once resolved. */
export function incidentButtons(incident: Incident, briefing: Briefing): NonNullable<MessageJson["components"]> {
  if (incident.status === "resolved") return [];
  const r = briefing.rollback;
  const rollback = r && `inc:rollback:${incident.id}:${r.service}:${r.from}:${r.to}`;
  return [
    {
      type: 1,
      components: [
        { type: 2, style: 1, label: "Fix this", custom_id: `inc:fix:${incident.id}` },
        rollback && rollback.length <= 100
          ? { type: 2, style: 2, label: clip(`Roll back to ${r!.to}`, 80), custom_id: rollback }
          : { type: 2, style: 2, label: "Raise a CR", custom_id: `inc:cr:${incident.id}` },
        { type: 2, style: 3, label: "Resolve", custom_id: `inc:resolve:${incident.id}` },
      ],
    },
  ];
}

const STEADY = /^(.+?) is steady at about (.+?)\.\s*(\[Signal \d+\])$/;
const CHANGE_TAG = /\[(Deploy|Logs)\]$/;
const SIGNAL_TAG = /\[Signal \d+\]$/;

/**
 * "What is happening" in reading order: the alert, then what changed and what the logs say, then
 * the signals that moved, then one "Normal:" line for the steady ones (they rule causes out, but
 * need not take a line each), then anything else.
 */
export function happeningForDisplay(lines: string[]): string[] {
  if (!lines.length) return lines;
  const [first, ...rest] = lines;
  const changes = rest.filter((l) => CHANGE_TAG.test(l));
  const steady = rest.map((l) => l.match(STEADY)).filter((m): m is RegExpMatchArray => !!m);
  const others = rest.filter((l) => !CHANGE_TAG.test(l) && !STEADY.test(l));
  const moved = others.filter((l) => SIGNAL_TAG.test(l));
  const tail = others.filter((l) => !SIGNAL_TAG.test(l));
  const normal = steady.length
    ? [`Normal: ${steady.map((m) => `${m[1]![0]!.toLowerCase()}${m[1]!.slice(1)} (about ${m[2]}) ${m[3]}`).join("; ")}.`]
    : [];
  return [first!, ...changes, ...moved, ...normal, ...tail];
}

/** With a next step already shown, a runbook step that only says "check recent deploys" says it is done. */
function firstCheckForDisplay(lines: string[], briefing: Briefing): string[] {
  if (!briefing.nextStep) return lines;
  return lines.map((l) => (/\bdeploy/i.test(l) && !/roll ?back/i.test(l) ? `Recent deploys: listed above. ${(l.match(/\[[^\]]+\]$/) ?? [""])[0]}`.trim() : l));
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
    let lines = briefing.sections[heading];
    if (!lines?.length) continue;
    if (heading === "What is happening") lines = happeningForDisplay(lines);
    if (heading === "First check now") lines = firstCheckForDisplay(lines, briefing);
    fields.push({ name: heading, value: bullets(lines) });
    if (heading === "What is happening" && briefing.nextStep && !resolved) fields.push({ name: "Suggested next step", value: clip(briefing.nextStep, 1024) });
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
    components: incidentButtons(incident, briefing),
    // Never ping anyone from a briefing.
    allowedMentions: { parse: [] },
  };
}

/** A plain-text answer to a follow-up, kept under Discord's 2,000-character message limit. */
export function toAnswer(lines: string[]): string {
  return clip(lines.join("\n"), 2000);
}
