// What happens after an alert is stored: evidence -> briefing -> delivery, plus follow-ups
// and measurement. Knows nothing about Discord: delivery is an interface, so this is tested
// with a fake and the real bot plugs in from index.ts.

import { fromEvidence, unavailable, type Briefing } from "./agent/briefing.ts";
import type { MessageJson } from "./discord/format.ts";
import { toAnswer, toMessage } from "./discord/format.ts";
import { gatherEvidence } from "./evidence/gather.ts";
import type { BriefingAgent } from "./agent/agent.ts";
import type { PrometheusClient } from "./evidence/prometheus.ts";
import { hhmm } from "./evidence/summarise.ts";
import type { IntakeResult } from "./intake/intake.ts";
import type { Incident, IncidentStore } from "./intake/store.ts";
import { createJobWorker, type JobWorker, type JobWorkerOptions } from "./intake/queue.ts";
import { formatValue, SIGNALS } from "./evidence/signals.ts";
import { sayable, sayAlertName, sayFor, sayService, saySignal } from "./voice/audio.ts";
import type { Turn } from "./voice/live.ts";
import { createPostmortem, type Postmortem } from "./agent/postmortem.ts";
import { buildPostmortem, buildTranscript } from "./report.ts";

export interface Delivery {
  /** Posts a new message and returns its id. */
  post(message: MessageJson): Promise<string>;
  edit(messageId: string, message: MessageJson): Promise<void>;
  /** Posts messages, silently, in a thread under an existing message (started if needed). */
  postInThread(messageId: string, threadName: string, messages: (MessageJson | string)[]): Promise<void>;
}

export interface PipelineDeps {
  store: IncidentStore;
  prometheus: PrometheusClient;
  delivery: Delivery;
  log: (message: string, fields?: Record<string, unknown>) => void;
  now?: () => Date;
  /** Gemini Enterprise: past incidents and runbooks. Without it, briefings stay evidence-only. */
  agent?: BriefingAgent;
  /** Retry timing for the job queue; tests shorten it. */
  jobs?: Pick<JobWorkerOptions, "backoffMs" | "pollMs">;
  /** The postmortem draft after resolve. Without it, the deterministic parts are posted and follow-ups say why they are missing. */
  postmortem?: Postmortem;
}

export interface AskContext {
  /** Set when the question is a reply to a message: only replies to a briefing count. */
  replyToMessageId?: string;
  /**
   * Set for Gemini Live's tool calls. Gemini may fetch facts for talk that is not addressed to
   * Earshot (and is then muted), so those calls are neither recorded nor counted as follow-ups;
   * the spoken exchange is recorded by recordVoiceTurn once it actually reaches the room.
   */
  voice?: boolean;
}

export interface Answer {
  /** Posted in the channel, with sources */
  text: string;
  /** Read aloud: short, no tags, names said the way people say them */
  spoken: string;
}

export interface Pipeline {
  /** The background worker: call recover() then start() once the delivery is up; stop() on shutdown. */
  jobs: JobWorker;
  onIntake(result: IntakeResult): Promise<void>;
  /** The answer, or null if the question is not about an incident (e.g. a reply to some other message). */
  ask(question: string, userId: string, context?: AskContext): Promise<Answer | null>;
  responderSeen(userId: string, via: "reaction" | "voice", messageId?: string): void;
  /** The incident a voice conversation is about right now: the most recent open one. */
  currentIncident(): Incident | null;
  /** Keeps a spoken exchange against the open incident (for its report); null if none is open. */
  recordVoiceTurn(turn: Turn): Incident | null;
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

  /** After an incident resolves: the draft postmortem and the whole conversation, in a thread under its briefing. */
  async function report(incident: Incident): Promise<void> {
    if (!incident.discordMessageId) return;
    const json = store.getBriefing(incident.id);
    const briefing = json ? (JSON.parse(json) as Briefing) : null;
    const turns = store.turns(incident.id);
    const name = `DRAFT postmortem · #${incident.id} ${incident.alertname} on ${incident.service}`.slice(0, 100);
    // build() does not throw (a model failure becomes a note in the draft); the catch is for anything unforeseen.
    const draft = await (deps.postmortem ?? createPostmortem({ log })).build({ incident, briefing, turns }).catch((err) => {
      log("postmortem build failed, posting the deterministic draft", { incidentId: incident.id, error: err instanceof Error ? err.message : String(err) });
      return createPostmortem({ log }).build({ incident, briefing, turns });
    });
    await delivery.postInThread(incident.discordMessageId, name, [...buildPostmortem(incident, draft, turns), ...buildTranscript(turns)]);
    log("draft postmortem posted", { incidentId: incident.id, turns: turns.length, followUps: draft.followUps.length, staleRunbooks: draft.stale.length });
  }

  // --- Background jobs: each step is safe to run again (see intake/queue.ts) -----------------

  /** Posts the briefing, once. If it is already posted, nothing happens. */
  async function briefJob(incidentId: number): Promise<void> {
    const incident = store.get(incidentId);
    if (!incident) return;
    if (!incident.discordMessageId) {
      const alerts = store.alerts(incident.id);
      // A briefing stored by an earlier attempt (the post is what failed) is reused.
      const stored = store.getBriefing(incident.id);
      let briefing: Briefing;
      if (stored) {
        briefing = JSON.parse(stored) as Briefing;
      } else {
        try {
          const evidence = await gatherEvidence({ incident, alerts, prometheus, nowMs: now().getTime() });
          briefing = { ...fromEvidence(evidence, alerts[0]?.dashboardUrl ?? ""), ...(deps.agent ? { consulting: true } : {}) };
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          log("briefing failed, posting the alert's own facts", { incidentId: incident.id, error: reason });
          briefing = unavailable(incident, alerts, reason);
        }
        store.setBriefing(incident.id, JSON.stringify(briefing));
      }

      const postedAt = now().toISOString();
      const messageId = await delivery.post(toMessage({ ...incident, briefingPostedAt: postedAt }, briefing, alertLink(incident)));
      store.setDiscordMessage(incident.id, messageId, postedAt);
      log("briefing posted", { incidentId: incident.id, messageId, kind: briefing.kind });
    }

    // Step two: past incidents and runbooks from Gemini Enterprise (about 30 s), then the same
    // message is edited into the full briefing. The quick one is already in front of people.
    const stored = store.getBriefing(incident.id);
    const posted = stored ? (JSON.parse(stored) as Briefing) : null;
    if (deps.agent && posted?.kind === "evidence-only") jobs.enqueue(incident.id, "consult");
  }

  /** The last resort for a briefing that could not be posted: the alert's own facts. */
  async function briefGiveUp(incidentId: number, err: unknown): Promise<void> {
    const incident = store.get(incidentId);
    if (!incident || incident.discordMessageId) return;
    const reason = err instanceof Error ? err.message : String(err);
    const briefing = unavailable(incident, store.alerts(incident.id), reason);
    store.setBriefing(incident.id, JSON.stringify(briefing));
    const postedAt = now().toISOString();
    const messageId = await delivery.post(toMessage({ ...incident, briefingPostedAt: postedAt }, briefing, alertLink(incident)));
    store.setDiscordMessage(incident.id, messageId, postedAt);
    log("briefing unavailable posted", { incidentId: incident.id, messageId });
  }

  /** Asks the agent and edits the message into the full briefing; a full one is never asked for again. */
  async function consultJob(incidentId: number): Promise<void> {
    const incident = store.get(incidentId);
    const stored = incident ? store.getBriefing(incident.id) : null;
    if (!incident || !incident.discordMessageId || !stored || !deps.agent) return;
    const briefing = JSON.parse(stored) as Briefing;
    if (briefing.kind === "full") {
      await redraw(incident); // a retry after the edit failed
      return;
    }
    if (briefing.kind !== "evidence-only") return;
    const alerts = store.alerts(incident.id);
    const evidence = await gatherEvidence({ incident, alerts, prometheus, nowMs: now().getTime() });
    const consulted = await deps.agent.consult(evidence, briefing, alerts[0]?.annotations.runbook_id);
    if (consulted.session) store.setGeSession(incident.id, consulted.session);
    store.setBriefing(incident.id, JSON.stringify(consulted.briefing));
    await redraw(store.get(incident.id)!);
  }

  /** After the last failed consult: keep the evidence-only briefing and say why it is still open. */
  async function consultGiveUp(incidentId: number, err: unknown): Promise<void> {
    const incident = store.get(incidentId);
    const stored = incident ? store.getBriefing(incident.id) : null;
    if (!incident || !stored) return;
    const briefing = JSON.parse(stored) as Briefing;
    if (briefing.kind !== "evidence-only") return;
    const reason = err instanceof Error ? err.message : String(err);
    log("agent failed, keeping the evidence-only briefing", { incidentId: incident.id, error: reason });
    const kept: Briefing = {
      ...briefing,
      consulting: false,
      stillOpen: briefing.stillOpen.map((l) =>
        l.startsWith("Past incidents and the current runbook were not consulted") ? `Past incidents and runbooks could not be consulted: ${reason}` : l,
      ),
    };
    store.setBriefing(incident.id, JSON.stringify(kept));
    await redraw(store.get(incident.id)!);
  }

  /** On resolve: redraw the briefing, and post the report thread once. */
  async function resolveJob(incidentId: number): Promise<void> {
    const incident = store.get(incidentId);
    if (!incident) return;
    await redraw(incident);
    if (incident.reportPostedAt) return;
    await report(incident);
    if (incident.discordMessageId) store.markReportPosted(incident.id, now().toISOString());
  }

  const jobs = createJobWorker({
    store,
    log,
    now,
    ...(deps.jobs ?? {}),
    handlers: {
      brief: { maxAttempts: 5, run: (j) => briefJob(j.incidentId), giveUp: (j, err) => briefGiveUp(j.incidentId, err) },
      consult: { maxAttempts: 3, run: (j) => consultJob(j.incidentId), giveUp: (j, err) => consultGiveUp(j.incidentId, err) },
      resolve: { maxAttempts: 5, run: (j) => resolveJob(j.incidentId) },
    },
  });

  return {
    jobs,

    async onIntake(result) {
      // Normally already queued by applyPayload, in the same transaction as the incident.
      if (result.action === "opened") jobs.enqueue(result.incident.id, "brief");
      else if (result.action === "resolved") jobs.enqueue(result.incident.id, "resolve");
      else return;
      await jobs.tick();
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

      if (!context.voice) {
        store.markFirstFollowup(incident.id, now().toISOString());
        store.addTurn(incident.id, { at: now().toISOString(), kind: "typed", heard: question, said: "", sources: [], interrupted: false });
        log("follow-up", { incidentId: incident.id, userId });
      }

      const open = store.list().filter((i) => i.status === "firing").length;
      const state =
        incident.status === "resolved"
          ? `resolved at ${hhmm(Date.parse(incident.resolvedAt!) / 1000)}`
          : `firing since ${hhmm(Date.parse(incident.startedAt) / 1000)}`;
      const which = !context.replyToMessageId && open > 1 ? ` (the most recent of ${open} open incidents)` : "";

      // What the briefing found in the records, if the agent has run: reused, so a follow-up
      // (spoken ones especially) never waits on another Gemini Enterprise call.
      const stored = store.getBriefing(incident.id);
      const records = stored ? (JSON.parse(stored) as Briefing) : null;
      const recordLines =
        records?.kind === "full"
          ? (["Seen before?", "What helped then", "First check now"] as const).flatMap((h) =>
              (records.sections[h] ?? []).map((l) => `• **${h}** ${l}`),
            )
          : [];
      const lines = [
        `**About incident #${incident.id}**, ${incident.alertname} on ${incident.service}, ${state}${which}.`,
        `> ${question.replace(/\n/g, " ")}`,
        ...(recordLines.length
          ? ["From TinkerCart's records:", ...recordLines, "What the signals show now:"]
          : ["Past incidents and runbooks have not been consulted for this incident yet. What the signals show now:"]),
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
      const firstCheck = records?.kind === "full" ? records.sections["First check now"]?.[0] : undefined;
      spoken.push(
        firstCheck ? `The current runbook says: ${sayable(firstCheck)} Details are in the channel.` : "No runbook check yet; details are in the channel.",
      );
      return { text: toAnswer(lines), spoken: spoken.join(" ") };
    },

    currentIncident() {
      return store.findLatestOpen();
    },

    recordVoiceTurn(turn) {
      const incident = store.findLatestOpen();
      if (!incident) return null;
      const at = now().toISOString();
      store.markFirstFollowup(incident.id, at);
      store.addTurn(incident.id, { at, kind: "voice", heard: turn.heard, said: turn.said, sources: turn.sources, interrupted: turn.interrupted });
      return incident;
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
    async postInThread(messageId, threadName, messages) {
      log("would post in a thread", { under: messageId, thread: threadName, messages: messages.length });
    },
  };
}
