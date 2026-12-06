// What happens after an alert is stored: evidence -> briefing -> delivery, plus follow-ups
// and measurement. Knows nothing about Discord: delivery is an interface, so this is tested
// with a fake and the real bot plugs in from index.ts.

import { publicUrl } from "./links.ts";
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
import { sayable, sayAgo, sayAlertName, sayFor, sayService, saySignal } from "./voice/audio.ts";
import type { Turn } from "./voice/live.ts";
import { createPostmortem, type Postmortem } from "./agent/postmortem.ts";
import { buildPostmortem, buildTranscript } from "./report.ts";
import type { Pager } from "./paging/pagerduty.ts";
import { gatherChanges, nextStepFor, type DeploysClient, type LogsClient } from "./evidence/changes.ts";
import type { GitHub, PullRequestStatus } from "./changes/github.ts";
import { draftChangeRequest, incidentFacts, issueBody, type ChangeRequest } from "./changes/cr.ts";
import { investigate, pullRequestBody, type FixModel } from "./changes/fixer.ts";
import type { TextModel } from "./agent/postmortem.ts";
import { currentRunbook, type Corpus, type CorpusDocuments } from "./agent/corpus.ts";
import { move, parseRunbook, type RunbookAction, type RunbookStep, type Walk } from "./agent/runbook.ts";

export interface Delivery {
  /** Posts a new message and returns its id. */
  post(message: MessageJson): Promise<string>;
  edit(messageId: string, message: MessageJson): Promise<void>;
  /** Posts messages, silently, in a thread under an existing message (started if needed). */
  postInThread(messageId: string, threadName: string, messages: (MessageJson | string)[]): Promise<void>;
  /** An incident opened: Nova goes to the voice bridge to wait for the responder (optional). */
  incidentOpened?(incident: Incident): void;
  /** An incident resolved: Nova may leave the bridge if nobody is in it (optional). */
  incidentResolved?(incident: Incident): void;
}

export interface PipelineDeps {
  store: IncidentStore;
  prometheus: PrometheusClient;
  delivery: Delivery;
  log: (message: string, fields?: Record<string, unknown>) => void;
  now?: () => Date;
  /** Gemini Enterprise: past incidents and runbooks. Without it, briefings stay evidence-only. */
  agent?: BriefingAgent;
  /** "What changed?": TinkerCart's deploy history and the shop's logs. Each is optional. */
  observe?: { deploys?: DeploysClient; logs?: LogsClient };
  /** Retry timing for the job queue; tests shorten it. */
  jobs?: Pick<JobWorkerOptions, "backoffMs" | "pollMs">;
  /** The postmortem draft after resolve. Without it, the deterministic parts are posted and follow-ups say why they are missing. */
  postmortem?: Postmortem;
  /** Pages the on-call engineer (PagerDuty). Without it, page and unpage jobs do nothing. */
  pager?: Pager;
  /** Change requests: the model that drafts them (template without it) and GitHub to file them on. */
  changes?: {
    model?: TextModel;
    github?: GitHub;
    allowSelfApprove?: boolean;
    /** The code-fix agent: a strong model that reads the repository and proposes a pull request. */
    fixer?: { model: FixModel; name: string; reviewers?: string[] };
  };
  /** The corpus, for the runbook navigator (runbook text). Without it, walkthroughs say runbooks are not connected. */
  corpus?: Corpus & CorpusDocuments;
}

/** One answer from the runbook navigator. */
export interface RunbookReply {
  /** A walkthrough is running after this reply (false: it ended, or never started) */
  active: boolean;
  /** For typing: the step with its section and any human check */
  text: string;
  /** What Gemini Live's runbook_step tool returns: the step in sayable form, n of N, the human check */
  voice: Record<string, unknown>;
  /** The corpus document the step came from (cited as the turn's source) */
  source?: string;
}

export interface AskContext {
  /** Set when the question is a reply to a message: only replies to a briefing count. */
  replyToMessageId?: string;
  /**
   * Set for Gemini Live's tool calls. Gemini may fetch facts for talk that is not addressed to
   * Nova (and is then muted), so those calls are neither recorded nor counted as follow-ups;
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
  /** The open incident's real links (alert, dashboard, records cited), for posting in chat; null if none is open. */
  links(): { incident: Incident; lines: string[] } | null;
  /** Re-renders every posted briefing (after a format or link change); one failure does not stop the rest. */
  redrawAll(): Promise<{ redrawn: number; failed: number }>;
  /**
   * Resolves a firing incident whose "resolved" never arrived (Grafana sent it elsewhere): the
   * same steps as a real resolve (redraw, report, close the page). Null if it is not firing.
   */
  resolveManually(incidentId: number, reason: string): Promise<Incident | null>;
  /**
   * "Fix this": the code-fix agent investigates TinkerCart's code and opens a pull request for a
   * person to review, or explains why there is no code fix and raises a change request instead.
   */
  fixIncident(request: string, userId: string, links?: { briefing?: string; messageId?: string }): Promise<
    | { kind: "pr"; url: string; title: string; diagnosis: string; files: string[]; incident: Incident | null; crId: number }
    | { kind: "none"; reason: string; suggestion: string; incident: Incident | null }
    | { kind: "exists"; url: string; incident: Incident | null }
  >;
  /**
   * Looks up every open code-fix pull request on GitHub and returns the ones whose reviews or
   * state changed since the last look, so their Discord messages can be updated. A merge or close
   * is also written to the incident's timeline.
   */
  pullRequestUpdates(): Promise<{ cr: ChangeRequest; status: PullRequestStatus }[]>;
  /** Drafts a change request for the open incident (or none), pending a second engineer's approval. */
  raiseChange(request: string, userId: string): Promise<{ cr: ChangeRequest; incident: Incident | null }>;
  /**
   * A decision on a pending CR. Approval needs someone other than the requester; an approved CR
   * is filed on GitHub when configured. Returns why not, when it did not happen.
   */
  decideChange(id: number, userId: string, decision: "approve" | "reject", links?: { briefing?: string; records?: (id: string) => string | null }): Promise<{ ok: true; cr: ChangeRequest } | { ok: false; reason: string; cr?: ChangeRequest }>;
  /** Keeps a spoken exchange against the open incident (for its report); null if none is open. */
  recordVoiceTurn(turn: Turn): Incident | null;
  /**
   * The runbook navigator: walks the open incident's CURRENT runbook one step at a time.
   * "start" begins at step 1; next/repeat/back move; done ends. Typed use (no context.voice)
   * is recorded in the incident's conversation; spoken use is recorded by recordVoiceTurn
   * once the reply actually reaches the room.
   */
  runbook(action: RunbookAction, userId: string, context?: { voice?: boolean }): Promise<RunbookReply>;
}

export function createPipeline(deps: PipelineDeps): Pipeline {
  const { store, prometheus, delivery, log } = deps;
  const now = deps.now ?? (() => new Date());
  /** Incidents the code-fix agent is working on right now (one fix at a time per incident). */
  const fixing = new Set<number>();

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
          // What changed, and what the service is logging: cited lines after the signals.
          const changes = await gatherChanges({ incident, ...(deps.observe ?? {}), nowMs: now().getTime(), budgetMs: 2_500 });
          if (changes.lines.length) {
            // Right after the alert line: what changed is what people check first.
            const [alertLine, ...rest] = briefing.sections["What is happening"] ?? [];
            briefing.sections["What is happening"] = [...(alertLine ? [alertLine] : []), ...changes.lines, ...rest];
            briefing.sources = [...briefing.sources, ...changes.sources];
          }
          if (changes.suspect) {
            briefing.nextStep = nextStepFor(changes.suspect);
            if (changes.suspect.previous) briefing.rollback = { service: changes.suspect.service, from: changes.suspect.version, to: changes.suspect.previous };
          }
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

  /** Pages the on-call engineer, unless the incident already resolved (then there is nothing to wake anyone for). */
  async function pageJob(incidentId: number): Promise<void> {
    const incident = store.get(incidentId);
    if (!deps.pager || !incident || incident.status !== "firing") return;
    await deps.pager.trigger(incident, store.alerts(incident.id));
    log("on-call engineer paged", { incidentId, via: "pagerduty" });
  }

  /** Closes the page. Harmless for an incident that was never paged. */
  async function unpageJob(incidentId: number): Promise<void> {
    const incident = store.get(incidentId);
    if (!deps.pager || !incident) return;
    await deps.pager.resolve(incident);
    log("page resolved", { incidentId, via: "pagerduty" });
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
      page: { maxAttempts: 6, run: (j) => pageJob(j.incidentId), giveUp: async (j, err) => log("could not page the on-call engineer", { incidentId: j.incidentId, error: String(err) }) },
      unpage: { maxAttempts: 6, run: (j) => unpageJob(j.incidentId) },
    },
  });

  // Runbook walkthroughs, one per incident, in memory (a restart ends them; that is fine).
  const walks = new Map<number, Walk>();

  const noWalk = (note: string, walkthrough: "not_running" | "unavailable"): RunbookReply => ({
    active: false,
    text: note,
    voice: { walkthrough, note },
  });

  function stepReply(walk: Walk, step: RunbookStep, notice: string | undefined, starting: boolean): RunbookReply {
    const total = walk.steps.length;
    const previous = walk.steps[step.n - 2];
    const sections = [...new Set(walk.steps.map((s) => s.section))].map((name) => `${name}: ${walk.steps.filter((s) => s.section === name).length}`);
    const voice: Record<string, unknown> = {
      walkthrough: "active",
      runbook: walk.title,
      step: step.n,
      of: total,
      section: step.section,
      new_section: !previous || previous.section !== step.section,
      step_text: step.text,
      needs_human_check: step.humanCheck,
      ...(step.option
        ? {
            choose_one: true,
            option: step.option.index,
            of_options: step.option.of,
            ...(step.option.index === 1 ? { options_note: "These are alternatives: pick the one that matches what the first checks found, not all of them in order." } : {}),
          }
        : {}),
      ...(step.check ? { human_check: step.check } : {}),
      ...(starting ? { steps_by_section: sections } : {}),
      ...(notice ? { note: notice } : {}),
      source: `[${walk.docId}]`,
    };
    const text = [
      `**${walk.title}, step ${step.n} of ${total}** (${step.section}${step.option ? `, option ${step.option.index} of ${step.option.of}` : ""})`,
      ...(step.option?.index === 1 ? ["_These are alternatives: pick the one that matches what the first checks found, not all of them in order._"] : []),
      step.text,
      ...(step.humanCheck ? [`⚠ Needs a human check${step.check ? `: ${step.check}` : "."}`] : []),
      ...(notice ? [`_${notice}_`] : []),
    ].join("\n");
    return { active: true, text, voice, source: walk.docId };
  }

  async function startWalk(incident: Incident): Promise<RunbookReply> {
    if (!deps.corpus) return noWalk("Runbooks are not connected for Nova.", "unavailable");
    const runbookId = store.alerts(incident.id).map((a) => a.annotations.runbook_id).find(Boolean);
    if (!runbookId) return noWalk(`The alert for incident #${incident.id} names no runbook, so there is nothing to walk through.`, "unavailable");
    try {
      const found = currentRunbook(await deps.corpus.index(), runbookId);
      if ("missing" in found) {
        return noWalk(
          found.missing === "superseded-only"
            ? `Only superseded versions of the ${runbookId} runbook exist, and I will not walk through those.`
            : `There is no ${runbookId} runbook in the records.`,
          "unavailable",
        );
      }
      const parsed = parseRunbook(await deps.corpus.document(found.doc));
      // The document says its own status in its header: if it disagrees with the metadata, do not trust it.
      if (parsed.status && parsed.status !== "current") {
        return noWalk(`The ${runbookId} runbook says it is ${parsed.status}, not current, so I will not walk through it.`, "unavailable");
      }
      if (!parsed.steps.length) return noWalk(`I could not find any steps in the ${runbookId} runbook.`, "unavailable");
      const walk: Walk = {
        incidentId: incident.id,
        docId: found.doc.id,
        runbookId,
        title: found.doc.title,
        steps: parsed.steps,
        pos: 0,
        lastAt: now().getTime(),
      };
      walks.set(incident.id, walk);
      log("runbook walkthrough started", { incidentId: incident.id, runbook: found.doc.id, steps: walk.steps.length });
      return stepReply(walk, walk.steps[0]!, undefined, true);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      log("runbook walkthrough could not start", { incidentId: incident.id, error: reason });
      return noWalk(`I could not read the runbook: ${reason}`, "unavailable");
    }
  }

  /** Voice-room hooks must never hold up or break the briefing. */
  function notify(hook: () => void): void {
    try {
      hook();
    } catch (err) {
      log("voice bridge hook failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Which incident a question is about: one named by number ("incident 3", "#3"); the most
   * recent closed one for "the last / previous / earlier / resolved / closed incident"; otherwise
   * the open one, or, with none open, the most recent of all. So Nova can talk about past
   * incidents, not only the one firing now.
   */
  function pickIncident(question: string): Incident | null {
    const all = store.list();
    if (!all.length) return null;
    const n = question.match(/(?:incident|#)\s*#?\s*(\d{1,5})\b/i);
    if (n) {
      const named = all.find((i) => i.id === Number(n[1]));
      if (named) return named;
    }
    const resolved = all.filter((i) => i.status === "resolved");
    if (/\b(last|previous|earlier|prior|resolved|closed|past|yesterday|before)\b/i.test(question) && resolved.length) {
      return resolved[resolved.length - 1]!;
    }
    return store.findLatestOpen() ?? all[all.length - 1]!;
  }

  return {
    jobs,

    async onIntake(result) {
      // Normally already queued by applyPayload, in the same transaction as the incident.
      if (result.action === "opened") {
        jobs.enqueue(result.incident.id, "brief");
        jobs.enqueue(result.incident.id, "page");
        notify(() => delivery.incidentOpened?.(result.incident));
      } else if (result.action === "resolved") {
        jobs.enqueue(result.incident.id, "resolve");
        jobs.enqueue(result.incident.id, "unpage");
        notify(() => delivery.incidentResolved?.(result.incident));
      } else return;
      await jobs.tick();
    },

    async ask(question, userId, context = {}) {
      let incident: Incident | null;
      if (context.replyToMessageId) {
        incident = store.findByDiscordMessage(context.replyToMessageId);
        if (!incident) return null;
      } else {
        incident = pickIncident(question);
      }
      if (!incident) return { text: "There have been no incidents yet.", spoken: "There have been no incidents yet." };

      // Questions about a closed incident are answered, but not counted as follow-ups on it.
      if (!context.voice && incident.status === "firing") {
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
        incident.status === "resolved" && incident.resolvedAt
          ? `resolved ${sayAgo(Date.parse(incident.resolvedAt) / 1000, nowS)}, after ${sayFor(Date.parse(incident.startedAt) / 1000, Date.parse(incident.resolvedAt) / 1000)}`
          : `firing for ${sayFor(Date.parse(incident.startedAt) / 1000, nowS)}`;
      const spoken = [`Incident ${incident.id}, ${sayAlertName(incident.alertname)} on ${sayService(incident.service)}, ${spokenState}.`];
      try {
        const evidence = await gatherEvidence({ incident, alerts: store.alerts(incident.id), prometheus, nowMs: now().getTime() });
        lines.push(...evidence.signals.map((s) => `• ${s.text} ${s.tag}`));
        if (evidence.sequence) lines.push(evidence.sequence);
        const changes = await gatherChanges({ incident, ...(deps.observe ?? {}), nowMs: now().getTime(), budgetMs: 3_000 });
        if (changes.lines.length) lines.push("What changed, and what the logs say:", ...changes.lines.map((l) => "• " + l));
        // Spoken: a deploy close before the alert, or else the top error, in a few words.
        const recentDeploy = changes.lines.find((l) => l.endsWith("[Deploy]") && /(just before the alert|\b([1-9]|[12]\d|30) minutes before the alert)/.test(l));
        const topError = changes.lines.find((l) => l.endsWith("[Logs]") && !l.startsWith("No errors"));
        if (recentDeploy) spoken.push(sayable(recentDeploy.replace(/: “.*$/, ".").replace(/: ".*$/, ".")));
        else if (topError) spoken.push("The top error in the logs is " + sayable(topError.replace(/^.*?logged “/, "").replace(/”.*$/, "").replace(/ at .*$/, "")) + ".");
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

    async fixIncident(request, userId, links = {}) {
      const github = deps.changes?.github;
      const fixer = deps.changes?.fixer;
      if (!github || !fixer) throw new Error("the code-fix agent is not set up (GitHub App and FIX_MODEL)");
      const incident = store.findLatestOpen();
      // One fix pull request per incident: a second click, or a second person, gets the open one.
      const open = incident ? store.openPullRequests().find((cr) => cr.incidentId === incident.id && cr.issueUrl) : undefined;
      if (open?.issueUrl) return { kind: "exists", url: open.issueUrl, incident };
      if (incident && fixing.has(incident.id)) return { kind: "exists", url: "", incident };
      if (incident) fixing.add(incident.id);
      try {
      const stored = incident ? store.getBriefing(incident.id) : null;
      const facts = incidentFacts(stored ? (JSON.parse(stored) as Briefing) : null).map((f) => `${f.text} ${f.source}`);
      const at = now().toISOString();
      log("fix agent started", { incidentId: incident?.id, model: fixer.name });
      const outcome = await investigate({ github, model: fixer.model, request, facts, log, ...(deps.observe ? { observe: deps.observe } : {}), nowMs: now().getTime() });
      if (outcome.kind === "none") {
        if (incident) store.addTurn(incident.id, { at, kind: "typed", heard: `Fix: ${request}`, said: `No safe code fix: ${outcome.reason} ${outcome.suggestion}`, sources: [], interrupted: false });
        return { kind: "none", reason: outcome.reason, suggestion: outcome.suggestion, incident };
      }
      const p = outcome.proposal;
      const branch = `nova/fix-${incident ? `incident-${incident.id}` : "change"}-${Date.now().toString(36)}`;
      await github.commitBranch!({ base: outcome.base.sha, branch, message: `${p.title}

Proposed by Nova${incident ? ` for incident #${incident.id}` : ""}. Not tested by Nova; review before merging.`, files: p.files });
      const pr = await github.openPullRequest!({
        head: branch,
        base: outcome.base.branch,
        title: p.title,
        body: pullRequestBody({ proposal: p, incident, facts, read: outcome.read, model: fixer.name, requestedBy: userId, request, ...(links.briefing ? { briefing: links.briefing } : {}) }),
        ...(fixer.reviewers?.length ? { reviewers: fixer.reviewers } : {}),
      });
      const cr = store.addChangeRequest({
        incidentId: incident?.id ?? null,
        requestedBy: userId,
        request: `fix: ${request}`,
        draft: { title: p.title, change: p.diagnosis, why: [], risk: p.risk, rollback: p.rollback, verify: p.verify, drafter: "model" },
        at,
      });
      store.updateChangeRequest(cr.id, { status: "filed", issueUrl: pr.url, ...(links.messageId ? { messageId: links.messageId } : {}) });
      if (incident) store.addTurn(incident.id, { at, kind: "typed", heard: `Fix: ${request}`, said: `Pull request opened for review: ${pr.url} (${p.title})`, sources: [], interrupted: false });
      log("fix agent opened a pull request", { incidentId: incident?.id, pr: pr.url, files: p.files.map((f) => f.path) });
      return { kind: "pr", url: pr.url, title: p.title, diagnosis: p.diagnosis, files: p.files.map((f) => f.path), incident, crId: cr.id };
      } finally {
        if (incident) fixing.delete(incident.id);
      }
    },

    async pullRequestUpdates() {
      const github = deps.changes?.github;
      if (!github?.pullRequest) return [];
      const changed: { cr: ChangeRequest; status: PullRequestStatus }[] = [];
      for (const cr of store.openPullRequests()) {
        const number = Number(cr.issueUrl?.match(/\/pull\/(\d+)/)?.[1]);
        if (!number) continue;
        try {
          const status = await github.pullRequest(number);
          if (JSON.stringify(status) === JSON.stringify(cr.prState)) continue;
          store.setPullRequestState(cr.id, status);
          if (cr.incidentId && status.state !== "open") {
            const said = status.state === "merged"
              ? `Pull request merged by ${status.by ?? "someone"}${status.approvedBy.length ? ` (approved by ${status.approvedBy.join(", ")})` : ""}: ${cr.issueUrl}`
              : `Pull request closed without merging${status.by ? ` by ${status.by}` : ""}: ${cr.issueUrl}`;
            store.addTurn(cr.incidentId, { at: now().toISOString(), kind: "typed", heard: "GitHub", said, sources: [], interrupted: false });
          }
          log("pull request changed", { crId: cr.id, pr: cr.issueUrl, state: status.state, approvedBy: status.approvedBy });
          changed.push({ cr: { ...cr, prState: status }, status });
        } catch (err) {
          log("pull request check failed", { crId: cr.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
      return changed;
    },

    async raiseChange(request, userId) {
      const incident = store.findLatestOpen();
      const stored = incident ? store.getBriefing(incident.id) : null;
      const briefing = stored ? (JSON.parse(stored) as Briefing) : null;
      const draft = await draftChangeRequest({ request, incident, facts: incidentFacts(briefing), ...(deps.changes?.model ? { model: deps.changes.model } : {}) });
      const at = now().toISOString();
      const cr = store.addChangeRequest({ incidentId: incident?.id ?? null, requestedBy: userId, request, draft, at });
      if (incident) store.addTurn(incident.id, { at, kind: "typed", heard: `Raise a change request: ${request}`, said: `CR-${cr.id} drafted: ${draft.title}. Waiting for a second on-call engineer.`, sources: [], interrupted: false });
      log("change request raised", { crId: cr.id, incidentId: incident?.id, drafter: draft.drafter });
      return { cr, incident };
    },

    async decideChange(id, userId, decision, links = {}) {
      const cr = store.changeRequest(id);
      if (!cr) return { ok: false, reason: "There is no such change request." };
      if (cr.status !== "pending") return { ok: false, reason: `CR-${id} was already ${cr.status}.`, cr };
      if (decision === "approve" && cr.requestedBy === userId && !deps.changes?.allowSelfApprove) {
        return { ok: false, reason: "A change request needs a second on-call engineer: you raised this one, so someone else approves it.", cr };
      }
      const at = now().toISOString();
      if (!store.decideChangeRequest(id, decision === "approve" ? "approved" : "rejected", userId, at)) {
        return { ok: false, reason: `CR-${id} was decided by someone else just now.`, cr: store.changeRequest(id) ?? cr };
      }
      let decided = store.changeRequest(id)!;
      const incident = decided.incidentId ? store.get(decided.incidentId) : null;
      if (decision === "approve" && deps.changes?.github) {
        try {
          const issue = await deps.changes.github.createIssue({
            title: `CR-${id}: ${decided.draft.title}`,
            body: issueBody(decided, incident, links),
            labels: ["change-request", ...(incident ? [`incident-${incident.id}`] : [])],
          });
          store.updateChangeRequest(id, { status: "filed", issueUrl: issue.url });
          log("change request filed", { crId: id, issue: issue.url });
        } catch (err) {
          store.updateChangeRequest(id, { status: "failed" });
          log("could not file the change request", { crId: id, error: err instanceof Error ? err.message : String(err) });
        }
        decided = store.changeRequest(id)!;
      }
      if (incident) {
        const said = decided.status === "filed" ? `CR-${id} approved and filed: ${decided.issueUrl}` : `CR-${id} ${decided.status}.`;
        store.addTurn(incident.id, { at, kind: "typed", heard: `${decision === "approve" ? "Approve" : "Reject"} CR-${id}`, said, sources: [], interrupted: false });
      }
      log("change request decided", { crId: id, decision, status: decided.status });
      return { ok: true, cr: decided };
    },

    async resolveManually(incidentId, reason) {
      const incident = store.get(incidentId);
      if (!incident || incident.status !== "firing") return null;
      store.resolve(incident.id, now().toISOString());
      jobs.enqueue(incident.id, "resolve");
      jobs.enqueue(incident.id, "unpage");
      log("incident resolved by hand", { incidentId, reason });
      const resolved = store.get(incident.id)!;
      notify(() => delivery.incidentResolved?.(resolved));
      await jobs.tick();
      return store.get(incident.id);
    },

    async redrawAll() {
      let redrawn = 0;
      let failed = 0;
      for (const incident of store.list()) {
        if (!incident.discordMessageId || !store.getBriefing(incident.id)) continue;
        try {
          await redraw(incident);
          redrawn++;
        } catch (err) {
          failed++;
          log("could not redraw a briefing", { incidentId: incident.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
      return { redrawn, failed };
    },

    links() {
      const incident = store.findLatestOpen();
      if (!incident) return null;
      const alert = store.alerts(incident.id)[0];
      const stored = store.getBriefing(incident.id);
      const briefing = stored ? (JSON.parse(stored) as Briefing) : null;
      const lines: string[] = [];
      // Only links that open from anywhere (see links.ts); Grafana's own are private.
      const dashboard = publicUrl(alert?.dashboardUrl) ?? publicUrl(alert?.generatorUrl);
      if (dashboard) lines.push(`• Grafana dashboard (read-only): <${dashboard}>`);
      const seen = new Set(dashboard ? [dashboard] : []);
      for (const source of briefing?.sources ?? []) {
        const url = publicUrl(source.url);
        if (!url || !/^https?:\/\//.test(url) || seen.has(url)) continue;
        seen.add(url);
        lines.push(`• ${source.tag} ${source.title}: <${url}>`);
      }
      return { incident, lines };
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

    async runbook(action, userId, context = {}) {
      const incident = store.findLatestOpen();
      for (const id of [...walks.keys()]) if (id !== incident?.id) walks.delete(id); // resolved, or another incident took over
      if (!incident) return noWalk("There is no open incident right now.", "not_running");

      let reply: RunbookReply;
      if (action === "start") {
        reply = await startWalk(incident);
      } else {
        const walk = walks.get(incident.id);
        if (!walk) return noWalk("No runbook walkthrough is running. Ask me to walk through the runbook to start one.", "not_running");
        const m = move(walk, action, now().getTime());
        if (m.kind === "ended") {
          walks.delete(incident.id);
          const note = m.why === "idle" ? "The walkthrough ended after ten minutes with no activity." : "Walkthrough finished.";
          reply = { active: false, text: note, voice: { walkthrough: "ended", reason: m.why, note, source: `[${walk.docId}]` }, source: walk.docId };
        } else {
          const notices = {
            "first-step": "This is already the first step.",
            "last-step": "That is the last step. Say done to finish.",
            "past-end": "That was the last step. Say done to finish, or repeat or back.",
          };
          const notice = m.notice ? notices[m.notice] : undefined;
          reply = stepReply(walk, m.step, notice, false);
        }
      }
      log("runbook", { incidentId: incident.id, userId, action, active: reply.active, step: reply.voice.step });
      if (!context.voice && reply.source) {
        const at = now().toISOString();
        store.markFirstFollowup(incident.id, at);
        store.addTurn(incident.id, { at, kind: "typed", heard: `runbook ${action}`, said: reply.text, sources: [`[${reply.source}]`], interrupted: false });
      }
      return reply;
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
