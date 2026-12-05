// What happens after an alert is stored: evidence -> briefing -> delivery, plus follow-ups
// and measurement. Knows nothing about Discord: delivery is an interface, so this is tested
// with a fake and the real bot plugs in from index.ts.

import { fromEvidence, unavailable, type Briefing } from "./agent/briefing.ts";
import type { MessageJson } from "./discord/format.ts";
import { toAnswer, toMessage } from "./discord/format.ts";
import { gatherEvidence } from "./evidence/gather.ts";
import type { PrometheusClient } from "./evidence/prometheus.ts";
import { hhmm } from "./evidence/summarise.ts";
import type { IntakeResult } from "./intake/intake.ts";
import type { Incident, IncidentStore } from "./intake/store.ts";
import { formatValue, SIGNALS } from "./evidence/signals.ts";
import { sayAlertName, sayFor, sayService, saySignal } from "./voice/audio.ts";

export interface Delivery {
  /** Posts a new message and returns its id. */
  post(message: MessageJson): Promise<string>;
  edit(messageId: string, message: MessageJson): Promise<void>;
}

export interface PipelineDeps {
  store: IncidentStore;
  prometheus: PrometheusClient;
  delivery: Delivery;
  log: (message: string, fields?: Record<string, unknown>) => void;
  now?: () => Date;
}

export interface AskContext {
  /** Set when the question is a reply to a message: only replies to a briefing count. */
  replyToMessageId?: string;
}

export interface Answer {
  /** Posted in the channel, with sources */
  text: string;
  /** Read aloud: short, no tags, names said the way people say them */
  spoken: string;
}

export interface Pipeline {
  onIntake(result: IntakeResult): Promise<void>;
  /** The answer, or null if the question is not about an incident (e.g. a reply to some other message). */
  ask(question: string, userId: string, context?: AskContext): Promise<Answer | null>;
  responderSeen(userId: string, via: "reaction" | "voice", messageId?: string): void;
}

export function createPipeline(deps: PipelineDeps): Pipeline {
  const { store, prometheus, delivery, log } = deps;
  const now = deps.now ?? (() => new Date());

  function alertLink(incident: Incident): string {
    return store.alerts(incident.id)[0]?.generatorUrl ?? "";
  }

  async function redraw(incident: Incident): Promise<void> {
    const json = store.getBriefing(incident.id);
    if (!incident.discordMessageId || !json) return;
    await delivery.edit(incident.discordMessageId, toMessage(incident, JSON.parse(json) as Briefing, alertLink(incident)));
    log("briefing updated", { incidentId: incident.id, status: incident.status });
  }

  async function brief(incident: Incident): Promise<void> {
    const alerts = store.alerts(incident.id);
    let briefing: Briefing;
    try {
      const evidence = await gatherEvidence({ incident, alerts, prometheus, nowMs: now().getTime() });
      briefing = fromEvidence(evidence, alerts[0]?.dashboardUrl ?? "");
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      log("briefing failed, posting the alert's own facts", { incidentId: incident.id, error: reason });
      briefing = unavailable(incident, alerts, reason);
    }
    store.setBriefing(incident.id, JSON.stringify(briefing));

    const postedAt = now().toISOString();
    const messageId = await delivery.post(toMessage({ ...incident, briefingPostedAt: postedAt }, briefing, alertLink(incident)));
    store.setDiscordMessage(incident.id, messageId, postedAt);
    log("briefing posted", { incidentId: incident.id, messageId, kind: briefing.kind });

    // The alert may have resolved while the briefing was being built.
    const fresh = store.get(incident.id)!;
    if (fresh.status === "resolved") await redraw(fresh);
  }

  return {
    async onIntake(result) {
      if (result.action === "opened") return brief(result.incident);
      if (result.action === "resolved") return redraw(result.incident);
    },

    async ask(question, userId, context = {}) {
      let incident: Incident | null;
      if (context.replyToMessageId) {
        incident = store.findByDiscordMessage(context.replyToMessageId);
        if (!incident) return null;
      } else {
        incident = store.findLatestOpen();
      }
      if (!incident) return { text: "There is no open incident right now.", spoken: "There is no open incident right now." };

      store.markFirstFollowup(incident.id, now().toISOString());
      log("follow-up", { incidentId: incident.id, userId });

      const open = store.list().filter((i) => i.status === "firing").length;
      const state =
        incident.status === "resolved"
          ? `resolved at ${hhmm(Date.parse(incident.resolvedAt!) / 1000)}`
          : `firing since ${hhmm(Date.parse(incident.startedAt) / 1000)}`;
      const which = !context.replyToMessageId && open > 1 ? ` (the most recent of ${open} open incidents)` : "";

      const lines = [
        `**About incident #${incident.id}**, ${incident.alertname} on ${incident.service}, ${state}${which}.`,
        `> ${question.replace(/\n/g, " ")}`,
        "I can't answer from past incidents or runbooks yet: the corpus search is not connected. Here is what the signals show now:",
      ];
      // Spoken: about 15 seconds. Who and how long, at most two things that moved, one that
      // did not (that is what rules causes out), and where the rest is.
      const nowS = now().getTime() / 1000;
      const spokenState =
        incident.status === "resolved" ? "now resolved" : `firing for ${sayFor(Date.parse(incident.startedAt) / 1000, nowS)}`;
      const spoken = [`Incident ${incident.id}, ${sayAlertName(incident.alertname)} on ${sayService(incident.service)}, ${spokenState}.`];
      try {
        const evidence = await gatherEvidence({ incident, alerts: store.alerts(incident.id), prometheus, nowMs: now().getTime() });
        lines.push(...evidence.signals.map((s) => `• ${s.text} ${s.tag}`));
        if (evidence.sequence) lines.push(evidence.sequence);
        const say = (id: string) => SIGNALS.find((spec) => spec.id === id)!;
        const moved = evidence.signals.filter((s) => s.summary.status === "changed").slice(0, 2);
        const steady = evidence.signals.find((s) => s.summary.status === "steady");
        for (const s of [...moved, ...(steady ? [steady] : [])]) {
          const spec = say(s.id);
          spoken.push(saySignal(spec.label, s.summary, (v) => formatValue(v, spec.unit), nowS));
        }
      } catch (err) {
        lines.push(`Could not read the signals: ${err instanceof Error ? err.message : err}`);
        spoken.push("I could not read the signals.");
      }
      spoken.push("No runbook check yet; details are in the channel.");
      return { text: toAnswer(lines), spoken: spoken.join(" ") };
    },

    responderSeen(userId, via, messageId) {
      const incident = messageId ? store.findByDiscordMessage(messageId) : store.findLatestOpen();
      if (!incident || incident.status !== "firing") return;
      if (store.markFirstResponder(incident.id, now().toISOString())) {
        log("first responder seen", { incidentId: incident.id, userId, via });
      }
    },
  };
}

/** Delivery for running without Discord: prints what would be posted. */
export function logDelivery(log: PipelineDeps["log"]): Delivery {
  let n = 0;
  return {
    async post(message) {
      const id = `log-${++n}`;
      log("would post to Discord", { id, title: message.embeds[0]?.title, fields: message.embeds[0]?.fields });
      return id;
    },
    async edit(messageId, message) {
      log("would edit Discord message", { id: messageId, title: message.embeds[0]?.title });
    },
  };
}
