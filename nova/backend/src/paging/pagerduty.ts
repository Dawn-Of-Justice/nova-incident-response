// Paging the on-call engineer through PagerDuty (Events API v2). Nova sends the page itself,
// so it carries Nova's links (the briefing, the voice bridge where Nova waits), and it needs
// only outbound HTTPS: the Nova VM has no public address. PagerDuty does the rest: push,
// phone call or SMS, escalation, and acknowledgement in its app.
//
// One page per incident: the dedup key is the incident's id, so a repeat trigger updates the
// open page instead of opening another, and the resolve closes it.

import { publicUrl } from "../links.ts";
import type { Incident, StoredAlert } from "../intake/store.ts";

export const EVENTS_URL = "https://events.pagerduty.com/v2/enqueue";

export interface PagerLinks {
  guildId: string;
  incidentChannelId: string;
  voiceChannelId: string;
}

export interface Pager {
  /** Opens (or updates) the page for an incident. */
  trigger(incident: Incident, alerts: StoredAlert[]): Promise<void>;
  /** Closes the page for an incident. Safe to call for one that was never paged. */
  resolve(incident: Incident): Promise<void>;
}

export interface PagerDutyOptions {
  routingKey: string;
  links: PagerLinks;
  fetch?: typeof fetch;
  /** Per request; PagerDuty answers in well under a second normally. */
  timeoutMs?: number;
}

/** Grafana's read-only public dashboard, when one is configured (its own links are private). */
function grafanaLink(alert: StoredAlert | undefined): { href: string; text: string }[] {
  const href = publicUrl(alert?.dashboardUrl) ?? publicUrl(alert?.generatorUrl);
  return href ? [{ href, text: "Grafana dashboard (read-only)" }] : [];
}

export const dedupKey =(incident: Incident) => `nova-incident-${incident.id}`;

const discord = (guildId: string, channelId: string, messageId?: string | null) =>
  `https://discord.com/channels/${guildId}/${channelId}${messageId ? `/${messageId}` : ""}`;

/** The trigger event: what the engineer sees on their phone, and the links to act on it. */
export function triggerEvent(routingKey: string, links: PagerLinks, incident: Incident, alerts: StoredAlert[]) {
  const first = alerts[0];
  const summary = first?.annotations.summary?.trim();
  return {
    routing_key: routingKey,
    event_action: "trigger",
    dedup_key: dedupKey(incident),
    client: "Nova",
    client_url: discord(links.guildId, links.incidentChannelId, incident.discordMessageId),
    payload: {
      summary: `TinkerCart incident #${incident.id}: ${incident.alertname} on ${incident.service}${summary ? `: ${summary}` : ""}`.slice(0, 1024),
      source: "nova",
      severity: "critical",
      component: incident.service,
      class: incident.alertname,
      timestamp: incident.startedAt,
      custom_details: {
        incident: incident.id,
        service: incident.service,
        alert: incident.alertname,
        firing_since: incident.startedAt,
        ...(first?.annotations.runbook_id ? { runbook: first.annotations.runbook_id } : {}),
        next_step: "Join the incident-bridge voice channel: Nova is there with the briefing.",
      },
    },
    links: [
      { href: discord(links.guildId, links.voiceChannelId), text: "Join the incident bridge (Nova is waiting)" },
      { href: discord(links.guildId, links.incidentChannelId, incident.discordMessageId), text: incident.discordMessageId ? "Nova's briefing" : "#incidents" },
      ...grafanaLink(first),
    ],
  };
}

export function createPagerDuty(options: PagerDutyOptions): Pager {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function send(body: Record<string, unknown>): Promise<void> {
    const res = await doFetch(EVENTS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 202) return;
    const text = (await res.text().catch(() => "")).slice(0, 300);
    // 400 is a bad event or routing key: retrying will not help, but the queue's few retries are
    // harmless and the error lands in the log. 429 and 5xx are worth retrying.
    throw new Error(`PagerDuty answered ${res.status}${text ? `: ${text}` : ""}`);
  }

  return {
    trigger: (incident, alerts) => send(triggerEvent(options.routingKey, options.links, incident, alerts)),
    resolve: (incident) => send({ routing_key: options.routingKey, event_action: "resolve", dedup_key: dedupKey(incident) }),
  };
}
