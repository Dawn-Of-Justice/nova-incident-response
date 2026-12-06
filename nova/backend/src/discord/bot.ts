// The Discord side (brief B4, B5): posts and edits briefings in the incident channel,
// answers /ask and replies to a briefing, and notices the first responder (B7).
//
// Only on-call engineers (the On-call Engineer role, or ids listed in .env) may ask; everyone
// else gets a short refusal (slash command) or is
// ignored (replies). The bot never pings anyone.

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ThreadAutoArchiveDuration,
  type SendableChannels,
} from "discord.js";
import { isResponder, type DiscordConfig } from "../config.ts";
import type { Delivery, Pipeline } from "../pipeline.ts";
import type { Incident } from "../intake/store.ts";
import { voiceQuestion } from "../voice/conversation.ts";
import type { SpeechToText, TextToSpeech } from "../voice/google.ts";
import { VoiceSession } from "../voice/session.ts";
import { LiveAgent, type LiveSettings, type ShareKind, type Turn } from "../voice/live.ts";
import { forVoice } from "../voice/audio.ts";
import { VoiceRoom } from "../voice/room.ts";
import { geminiAddressee } from "../voice/addressee.ts";
import type { MessageJson } from "./format.ts";
import type { ChangeRequest } from "../changes/cr.ts";
import type { PullRequestStatus } from "../changes/github.ts";
import { linkSettingsFrom } from "../links.ts";

export interface VoiceProviders {
  stt: SpeechToText;
  tts: TextToSpeech;
  /** "live": always-on via Gemini Live (default). "push": /listen, Speech-to-Text and Text-to-Speech. */
  mode: "live" | "push";
  live?: LiveSettings;
}

function formatTurn(turn: Turn, incident: Incident | null): string {
  const tag = incident ? `**#${incident.id}** · ` : "";
  const lines = [
    `${tag}**Heard:** “${turn.heard || "…"}”${heardIn(turn.heard) ? ` _(in ${heardIn(turn.heard)})_` : ""}`,
    `**Nova:** ${turn.said}${turn.interrupted ? " _(interrupted)_" : ""}`,
  ];
  if (turn.sources.length) lines.push(`-# Sources: ${turn.sources.join(" ")}`);
  return lines.join("\n").slice(0, 2000);
}

type Log = (message: string, fields?: Record<string, unknown>) => void;
type Handlers = Pick<Pipeline, "ask" | "responderSeen" | "recordVoiceTurn" | "runbook" | "currentIncident" | "links" | "raiseChange" | "decideChange" | "fixIncident" | "pullRequestUpdates" | "resolveManually">;

const SCRIPTS: [RegExp, string][] = [
  [/[\u0D00-\u0D7F]/, "Malayalam"],
  [/[\u0900-\u097F]/, "Hindi"],
  [/[\u0B80-\u0BFF]/, "Tamil"],
  [/[\u0C00-\u0C7F]/, "Telugu"],
  [/[\u0C80-\u0CFF]/, "Kannada"],
];

/** "Malayalam" when a transcript is in an Indian script, so a mixed-language turn does not look like a glitch. */
export function heardIn(text: string): string | null {
  return SCRIPTS.find(([re]) => re.test(text))?.[1] ?? null;
}

/** The pull request's diagnosis, cut to its first sentences: the card is a summary; the PR has the rest. */
export function shortDiagnosis(text: string, max = 320): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const sentences = flat.match(/[^.!?]+[.!?]+(?=\s|$)/g) ?? [];
  let out = "";
  for (const s of sentences) {
    if ((out + s).length > max) break;
    out += s;
  }
  return (out.trim() || `${flat.slice(0, max - 1).trimEnd()}…`);
}

/** Demo setting (CR_ALLOW_SELF_APPROVE=1): one engineer may raise and approve the same change request. */
const SELF_APPROVE = process.env.CR_ALLOW_SELF_APPROVE === "1";

/** How often Nova looks at its open pull requests on GitHub. */
const PR_CHECK_MS = 60_000;

/**
 * The text over a code-fix pull request's card, for where the pull request stands now, and the
 * card's colour. Null while it is open with no reviews: the first text still holds.
 */
export function pullRequestNote(status: PullRequestStatus, incidentId: number | null): { content: string; color: number; footer: string } | null {
  const pr = `the pull request${incidentId ? ` for incident #${incidentId}` : ""}`;
  const approved = status.approvedBy.length ? `approved by ${status.approvedBy.join(", ")}` : "";
  if (status.state === "merged") {
    return {
      content: `✅ ${pr[0]!.toUpperCase()}${pr.slice(1)} was **merged**${status.by ? ` by ${status.by}` : ""}${approved ? ` (${approved})` : ""}. Deploying it is still a person's call; Nova does not deploy.`,
      color: 0x22c55e,
      footer: "Nova · code fix · merged",
    };
  }
  if (status.state === "closed") {
    return { content: `✖️ ${pr[0]!.toUpperCase()}${pr.slice(1)} was **closed without merging**${status.by ? ` by ${status.by}` : ""}.`, color: 0x6b7280, footer: "Nova · code fix · closed" };
  }
  if (status.changesRequestedBy.length) {
    return {
      content: `🔧 **Changes requested** on ${pr} by ${status.changesRequestedBy.join(", ")}${approved ? `; ${approved}` : ""}. Not merged.`,
      color: 0xf59e0b,
      footer: "Nova · code fix · changes requested",
    };
  }
  if (approved) {
    return { content: `🔧 ${pr[0]!.toUpperCase()}${pr.slice(1)} is **${approved}**, waiting for someone to merge it; Nova does not merge.`, color: 0x3b82f6, footer: "Nova · code fix · approved, not merged yet" };
  }
  return null;
}

const ASK = new SlashCommandBuilder()
  .setName("ask")
  .setDescription("Ask Nova about the open incident")
  .addStringOption((o) => o.setName("question").setDescription("Your question").setRequired(true).setMaxLength(500));

const CR = new SlashCommandBuilder()
  .setName("cr")
  .setDescription("Raise a change request: Nova drafts it, a second on-call engineer approves it")
  .addStringOption((o) => o.setName("change").setDescription("What should change, e.g. roll back checkout-api to v41").setRequired(true).setMaxLength(500));

const FIX = new SlashCommandBuilder()
  .setName("fix")
  .setDescription("Nova reads TinkerCart's code and opens a pull request for review (or says why there is no code fix)")
  .addStringOption((o) => o.setName("what").setDescription("What to fix, e.g. the checkout errors after v42").setRequired(false).setMaxLength(500));

const LISTEN = new SlashCommandBuilder()
  .setName("listen")
  .setDescription("Ask Nova a question out loud in the incident voice channel");

const NO_PINGS = { parse: [] as never[] };
/** A typed request for a change request: "Nova, raise a CR to roll back checkout-api". */
export const WANTS_CR = /\b(?:raise|open|create|file|make|draft)\b[^.?!]{0,20}?\b(?:cr|change request)\b[\s:,-]*(?:to |for )?/i;
/** A typed request for a code fix: "Nova, fix this", "write a fix for the errors", "open a PR". */
export const WANTS_FIX = /^(?:please\s+)?(?:can you\s+|could you\s+)?(?:fix\b|write (?:a |the )?(?:code )?fix\b|patch\b|(?:open|raise|create|make) (?:a |an )?(?:pr|pull request)\b)/i;
/** A message that starts by calling Nova by name ("Nova, ...", "hey nova", "Nova:"). */
export const TEXT_NAME = /^\s*(?:hey\s+|hi\s+|ok\s+)?(?:nova|nova)\b[\s,:!?.-]*/i;
/** A typed question asking for links, answered with the real ones. */
export const WANTS_LINKS = /\b(?:links?|urls?|dashboard|grafana|runbook link)\b/i;
/** How long Nova waits in the bridge for a responder before leaving (it comes back when one joins). */
const WAIT_FOR_RESPONDER_MS = 30 * 60_000;

export class DiscordBot implements Delivery {
  readonly client: Client;
  /** Set after construction: the pipeline needs the bot as its delivery, and the bot needs the pipeline. */
  handlers: Handlers | null = null;
  private channel: SendableChannels | null = null;
  /** Voice exchanges go here, not into #incidents (by default the voice channel's own chat). */
  private voiceLog: SendableChannels | null = null;
  private readonly config: DiscordConfig;
  private readonly log: Log;
  private readonly voice: VoiceProviders | null;
  private session: VoiceSession | null = null;
  private room: VoiceRoom | null = null;
  /** Each /listen gets a number; only the latest question may speak its answer. */
  private latestQuestion = 0;
  /** Nova is in the bridge waiting for a responder; it leaves if nobody comes in this time. */
  private waitTimer: NodeJS.Timeout | null = null;

  constructor(config: DiscordConfig, log: Log, voice: VoiceProviders | null = null) {
    this.config = config;
    this.log = log;
    this.voice = voice;
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        // Who has the on-call role, kept current as roles change (privileged intent, on in the portal).
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.GuildVoiceStates,
        // Direct messages to Nova (not privileged; DMs arrive on uncached channels, hence Partials.Channel).
        GatewayIntentBits.DirectMessages,
      ],
      // Reactions on messages from before a restart arrive as partials.
      partials: [Partials.Message, Partials.Reaction, Partials.User, Partials.Channel],
      allowedMentions: NO_PINGS,
    });
    this.wire();
  }

  /** On call: has the On-call Engineer role (or is listed by id). Reads the member cache. */
  isAllowed(userId: string): boolean {
    const member = this.client.guilds.cache.get(this.config.guildId)?.members.cache.get(userId);
    return isResponder(this.config, userId, member?.roles.cache.keys() ?? []);
  }

  async start(): Promise<void> {
    // Guild commands appear at once (global ones can take an hour).
    await new REST({ version: "10" })
      .setToken(this.config.token)
      .put(Routes.applicationGuildCommands(this.config.applicationId, this.config.guildId), {
        body: this.voice?.mode === "push" ? [ASK.toJSON(), CR.toJSON(), FIX.toJSON(), LISTEN.toJSON()] : [ASK.toJSON(), CR.toJSON(), FIX.toJSON()],
      });

    const ready = new Promise<void>((resolve) => this.client.once(Events.ClientReady, () => resolve()));
    await this.client.login(this.config.token);
    await ready;

    const channel = await this.client.channels.fetch(this.config.incidentChannelId);
    if (!channel?.isSendable()) throw new Error(`Cannot post in channel ${this.config.incidentChannelId}`);
    this.channel = channel;
    const voiceLog = await this.client.channels.fetch(this.config.voiceLogChannelId).catch(() => null);
    if (voiceLog?.isSendable()) this.voiceLog = voiceLog;
    else this.log("discord: cannot post in the voice log channel; using the incident channel", { channel: this.config.voiceLogChannelId });
    this.watchPullRequests();
    this.log("discord ready", { bot: this.client.user?.tag, channel: this.config.incidentChannelId, voice: this.voice?.mode ?? "off" });

    // Load every member once, so role checks are instant; role changes then arrive as events.
    const guild = await this.client.guilds.fetch(this.config.guildId);
    await guild.members.fetch();
    if (this.config.oncallRoleId && !guild.roles.cache.has(this.config.oncallRoleId)) {
      this.log("discord: the on-call role was not found in the server", { roleId: this.config.oncallRoleId });
    }

    // Responders already in the voice channel when Nova starts: join them now. An incident
    // still open from before a restart: go back to the bridge and wait.
    if (this.voice?.mode === "live") {
      for (const state of guild.voiceStates.cache.values()) {
        if (state.channelId === this.config.voiceChannelId && this.isAllowed(state.id)) this.speakerJoined(state.id);
      }
      const open = this.handlers?.currentIncident();
      if (open) this.incidentOpened(open);
    }
  }

  async stop(): Promise<void> {
    this.session?.leave();
    this.room?.leave();
    await this.client.destroy();
  }

  private voiceRoom(): VoiceRoom | null {
    if (this.room) return this.room;
    const live = this.voice?.live;
    const guild = this.client.guilds.cache.get(this.config.guildId);
    if (!live || !guild || !this.voice) return null;
    this.room = new VoiceRoom({
      guildId: guild.id,
      channelId: this.config.voiceChannelId,
      adapterCreator: guild.voiceAdapterCreator,
      createAgent: (events) =>
        new LiveAgent(
          live,
          {
            // The facts in a form fit to say: no links, ids, markdown or UTC clock times.
            ask: async (question) => {
              const text = (await this.handlers?.ask(question, "voice", { voice: true }))?.text;
              return text ? forVoice(text, Date.now() / 1000) : "There is no open incident right now.";
            },
            share: (what, question, speaker) => this.shareInChat(what, question, speaker),
            raiseChange: (request, speaker) => this.raiseChange(request, speaker ?? "voice"),
            proposeFix: async (request, speaker) => this.fixIncident(request, speaker ?? "voice"),
            runbook: async (action) => {
              const r = await this.handlers?.runbook(action, "voice", { voice: true });
              return r
                ? { active: r.active, response: r.voice, ...(r.source ? { source: r.source } : {}) }
                : { active: false, response: { walkthrough: "unavailable", note: "Nova is starting up." } };
            },
          },
          events,
          this.log,
          undefined,
          {
            // Who was that said to? Nobody has to say "Nova" every time (voice/addressee.ts).
            addressee: geminiAddressee({ project: live.project, location: process.env.ADDRESSEE_LOCATION || "global", model: process.env.ADDRESSEE_MODEL || "gemini-3.5-flash" }),
            incidentOpen: () => Boolean(this.handlers?.currentIncident()),
          },
        ),
      // No recorded greeting: LiveAgent.greet() says hello in Gemini's own voice, with the
      // incident when one is open (the spoken summary is the same one a question gets).
      incidentSummary: async () => {
        if (!this.handlers?.currentIncident()) return null;
        const answer = await this.handlers.ask("What is happening?", "voice", { voice: true });
        return answer?.spoken ?? null;
      },
      announce: async (text) => void (await this.postVoiceLog(text)),
      postTurn: async (turn) => {
        const incident = this.handlers?.recordVoiceTurn(turn) ?? null;
        await this.postVoiceLog(formatTurn(turn, incident));
      },
      log: this.log,
    });
    return this.room;
  }

  private speakerJoined(userId: string): void {
    this.stopWaiting();
    const room = this.voiceRoom();
    room?.addSpeaker(userId).catch((err) => this.log("voice: could not start", { error: err instanceof Error ? err.message : String(err) }));
  }

  private speakerLeft(userId: string): void {
    if (!this.room) return;
    this.room.removeSpeaker(userId);
    if (this.room.speakerCount > 0) return;
    // The last responder left. With an incident still open, Nova stays and waits for the next.
    if (this.handlers?.currentIncident()) this.startWaiting();
    else this.room.leave();
  }

  /**
   * An incident opened (or was open at startup): Nova goes to the voice bridge and gets ready
   * (Discord and Gemini Live connected, the incident fetched) before anyone arrives, so the
   * responder who answers the page walks into a room where it is already waiting.
   */
  incidentOpened(incident: Incident): void {
    if (this.voice?.mode !== "live") return;
    const room = this.voiceRoom();
    if (!room) return;
    if (room.speakerCount === 0) this.startWaiting();
    room
      .prepare()
      .then(() => this.log("voice: waiting in the bridge", { incidentId: incident.id }))
      .catch((err) => this.log("voice: could not go to the bridge", { incidentId: incident.id, error: err instanceof Error ? err.message : String(err) }));
  }

  /** The incident resolved: with nobody in the bridge, Nova leaves (with people there, it stays until they go). */
  incidentResolved(_incident: Incident): void {
    if (!this.room || this.room.speakerCount > 0 || this.handlers?.currentIncident()) return;
    this.stopWaiting();
    this.room.leave();
  }

  /**
   * Nova was asked for something better read than heard: post it in the voice channel's chat,
   * where the people in the call are, naming who asked (no ping). Returns what Nova should say.
   */
  private async shareInChat(what: ShareKind, question: string, speaker: string | null): Promise<string> {
    const who = speaker ? ` for <@${speaker}>` : "";
    if (what === "links") {
      const text = this.linksText(who);
      if (!text) return "There is no open incident, so there are no links to post.";
      await this.postShared(text);
      return "Posted the incident's links in the voice channel chat.";
    }
    const answer = await this.handlers?.ask(question || "What is happening?", "voice", { voice: true });
    if (!answer) return "There is no open incident, so there is nothing to post.";
    await this.postShared(`${who ? `Asked${who}:\n` : ""}${answer.text}`);
    // What to say aloud as well: the chat has the sources, but the question still gets an answer.
    return `Posted the full answer with its sources in the voice channel chat. Now say the answer aloud, briefly, from this: ${answer.spoken ?? answer.text.slice(0, 600)} Then add that the sources are in the chat.`;
  }

  /** The open incident's real links as a message: the briefing, the alert, the dashboard, the records it cites. */
  private linksText(who = ""): string | null {
    const found = this.handlers?.links();
    if (!found) return null;
    const { incident, lines } = found;
    const briefing = incident.discordMessageId
      ? [`• Nova's briefing: <https://discord.com/channels/${this.config.guildId}/${this.config.incidentChannelId}/${incident.discordMessageId}>`]
      : [];
    return [`**Links for incident #${incident.id}**, ${incident.alertname} on ${incident.service}${who}`, ...briefing, ...lines].join("\n");
  }

  // --- Change requests ------------------------------------------------------------------------

  /** Raises a CR and posts its card in the incident channel; returns what to tell the requester. */
  async raiseChange(request: string, userId: string): Promise<string> {
    if (!this.handlers || !this.channel) return "Nova is starting up; try again in a moment.";
    const { cr, incident } = await this.handlers.raiseChange(request, userId);
    const message = await this.channel.send({ ...crCard(cr, incident?.id ?? null), allowedMentions: NO_PINGS });
    return `CR-${cr.id} is drafted and posted for approval: ${message.url}. ${SELF_APPROVE ? "An on-call engineer" : "A second on-call engineer"} approves it; then Nova files it on GitHub.`;
  }

  /**
   * "Fix this": posts that Nova is investigating, runs the code-fix agent (up to a few minutes),
   * then edits that message with the pull request, or with why there is no code fix and a change
   * request for what to do instead. Returns at once with what to tell the requester.
   */
  fixIncident(request: string, userId: string): string {
    const channel = this.channel;
    if (!this.handlers || !channel) return "Nova is starting up; try again in a moment.";
    const handlers = this.handlers;
    const open = handlers.currentIncident();
    const where = open ? ` for incident #${open.id}` : "";
    void (async () => {
      const working = await channel.send({
        content: `🔧 Nova is working on a fix${where}: reading TinkerCart's code. Requested by <@${userId}>: "${request.slice(0, 200)}"`,
        allowedMentions: NO_PINGS,
      });
      try {
        const result = await handlers.fixIncident(request, userId, { ...this.crLinks(open?.discordMessageId ?? null), messageId: working.id });
        if (result.kind === "exists") {
          await working.edit({
            content: result.url
              ? `🔧 A fix pull request${where} is already open: ${result.url}. Review it there, or close it on GitHub to ask Nova for a new one.`
              : `🔧 Nova is already working on a fix${where}; it will be posted here.`,
            allowedMentions: NO_PINGS,
          });
        } else if (result.kind === "pr") {
          await working.edit({
            content: `🔧 Nova opened a pull request${where}. **Review it on GitHub:** a person approves and merges it; Nova does not.`,
            embeds: [
              {
                title: result.title.slice(0, 256),
                url: result.url,
                description: shortDiagnosis(result.diagnosis),
                color: 0x6366f1,
                fields: [
                  { name: "Files changed", value: result.files.map((f) => "`" + f + "`").join("\n").slice(0, 1024), inline: true },
                  { name: "Review", value: `[View the diff](${result.url}/files)\n[Full diagnosis](${result.url})`, inline: true },
                ],
                footer: { text: "Nova · code fix · review requested from the on-call reviewers" },
              },
            ],
            allowedMentions: NO_PINGS,
          });
        } else {
          await working.edit({
            content: `🔧 No safe code fix${where}: ${result.reason}\n**Instead:** ${result.suggestion}\nRaising that as a change request for approval.`,
            allowedMentions: NO_PINGS,
          });
          if (result.suggestion) await this.raiseChange(result.suggestion, userId);
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        await working.edit({ content: `🔧 The fix attempt failed: ${reason}`, allowedMentions: NO_PINGS }).catch(() => {});
        this.log("fix attempt failed", { error: reason });
      }
    })().catch((err) => this.log("fix attempt failed", { error: String(err) }));
    return `Nova is investigating${where} in TinkerCart's code; the pull request, or why there is none, will be posted in #incidents in a minute or two.`;
  }

  private crLinks(incidentMessageId: string | null) {
    const base = linkSettingsFrom(process.env).base;
    return {
      ...(incidentMessageId ? { briefing: `https://discord.com/channels/${this.config.guildId}/${this.config.incidentChannelId}/${incidentMessageId}` } : {}),
      records: (id: string) => (base ? `${base}/docs/${id}` : null),
    };
  }

  /** What Nova shares on request: in the voice chat, without notifications or pings. */
  private async postShared(content: string): Promise<void> {
    await this.postVoiceLog(content.slice(0, 2000));
  }

  private startWaiting(): void {
    this.stopWaiting();
    this.waitTimer = setTimeout(() => {
      this.waitTimer = null;
      if (!this.room || this.room.speakerCount > 0) return;
      this.room.leave();
      this.log("voice: nobody came, left the bridge", { minutes: WAIT_FOR_RESPONDER_MS / 60_000 });
      void this.postVoiceLog(`Nobody joined in ${WAIT_FOR_RESPONDER_MS / 60_000} minutes, so Nova left the bridge. Join the voice channel to bring it back.`).catch(() => {});
    }, WAIT_FOR_RESPONDER_MS);
    this.waitTimer.unref?.();
  }

  private stopWaiting(): void {
    if (this.waitTimer) clearTimeout(this.waitTimer);
    this.waitTimer = null;
  }

  /**
   * Live voice transcripts: posted silently (no notification, so nobody is pinged during an
   * incident) in the voice log channel, by default the voice channel's own chat. After the
   * incident, the whole conversation is posted again with the report, in a thread under the
   * briefing (postInThread), so it is never mixed up with another incident.
   */
  private async postVoiceLog(content: string): Promise<void> {
    const target = this.voiceLog ?? this.channel;
    if (!target) throw new Error("Discord bot not started");
    await target.send({ content, allowedMentions: NO_PINGS, flags: MessageFlags.SuppressNotifications });
  }

  async postInThread(messageId: string, threadName: string, messages: (MessageJson | string)[]): Promise<void> {
    if (!this.channel || !("messages" in this.channel)) throw new Error("Discord bot not started");
    // A thread started from a message has the same id as the message.
    const existing = await this.client.channels.fetch(messageId).catch(() => null);
    let thread: SendableChannels;
    if (existing?.isThread()) {
      if (existing.archived) await existing.setArchived(false).catch(() => {});
      thread = existing;
    } else {
      const parent = await this.channel.messages.fetch(messageId);
      thread = await parent.startThread({ name: threadName, autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek });
    }
    for (const m of messages) {
      const body = typeof m === "string" ? { content: m } : m;
      await thread.send({ ...body, allowedMentions: NO_PINGS, flags: MessageFlags.SuppressNotifications });
    }
  }

  async post(message: MessageJson): Promise<string> {
    if (!this.channel) throw new Error("Discord bot not started");
    const sent = await this.channel.send(this.withVoiceButton(message));
    return sent.id;
  }

  /** Adds "Join voice" (a link to the incident voice channel) to a briefing's buttons. */
  private withVoiceButton(message: MessageJson): MessageJson {
    const row = message.components?.[0];
    if (!row || !this.config.voiceChannelId || !row.components.some((b) => b.custom_id?.startsWith("inc:"))) return message;
    const voice = { type: 2 as const, style: 5 as const, label: "Join voice", url: `https://discord.com/channels/${this.config.guildId}/${this.config.voiceChannelId}` };
    return { ...message, components: [{ ...row, components: [...row.components, voice] }, ...message.components!.slice(1)] };
  }

  /** Every minute: updates the card of each code-fix pull request whose reviews or state changed. */
  private watchPullRequests(): void {
    let busy = false;
    const check = async () => {
      if (busy || !this.handlers || !this.channel || !("messages" in this.channel)) return;
      busy = true;
      try {
        for (const { cr, status } of await this.handlers.pullRequestUpdates()) {
          const note = pullRequestNote(status, cr.incidentId);
          if (!note) continue;
          // Pull requests opened before Nova kept the card's id: find the card by its link.
          const message = cr.messageId
            ? await this.channel.messages.fetch(cr.messageId).catch(() => null)
            : (await this.channel.messages.fetch({ limit: 100 }).catch(() => null))?.find((m) => m.author.id === this.client.user?.id && m.embeds.some((e) => e.url === cr.issueUrl)) ?? null;
          if (!message) continue;
          await message.edit({
            content: note.content,
            embeds: message.embeds.map((e) => ({ ...e.toJSON(), color: note.color, footer: { text: note.footer } })),
            allowedMentions: NO_PINGS,
          });
        }
      } catch (err) {
        this.log("pull request watch failed", { error: err instanceof Error ? err.message : String(err) });
      } finally {
        busy = false;
      }
    };
    setInterval(() => void check(), PR_CHECK_MS).unref();
    void check();
  }

  async edit(messageId: string, message: MessageJson): Promise<void> {
    if (!this.channel || !("messages" in this.channel)) throw new Error("Discord bot not started");
    const existing = await this.channel.messages.fetch(messageId);
    await existing.edit(this.withVoiceButton(message));
  }

  private wire(): void {
    const fail = (where: string) => (err: unknown) =>
      this.log(`discord ${where} failed`, { error: err instanceof Error ? err.message : String(err) });

    this.client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isChatInputCommand() || interaction.commandName !== "listen") return;
      (async () => {
        const ephemeral = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
        if (!this.isAllowed(interaction.user.id)) return void (await ephemeral("Only on-call engineers (the On-call Engineer role) can ask Nova."));
        if (!this.voice || this.voice.mode !== "push" || !interaction.guild) return void (await ephemeral("Voice is not set up for /listen on this Nova."));

        const inChannel = interaction.guild.voiceStates.cache.get(interaction.user.id)?.channelId;
        if (inChannel !== this.config.voiceChannelId) {
          return void (await ephemeral(`Join the <#${this.config.voiceChannelId}> voice channel first, then run /listen.`));
        }

        this.session ??= new VoiceSession(
          { guildId: interaction.guild.id, channelId: this.config.voiceChannelId, adapterCreator: interaction.guild.voiceAdapterCreator },
          this.log,
        );
        const session = this.session;
        if (session.isPlaying) session.stop(); // a new question interrupts the answer at once
        if (session.isListening) return void (await ephemeral("I'm already listening to a question. One at a time."));

        const who = interaction.member && "displayName" in interaction.member ? interaction.member.displayName : interaction.user.username;
        const mine = ++this.latestQuestion;
        await interaction.reply({ content: `**${who} is asking by voice.** Joining…`, allowedMentions: NO_PINGS });
        const outcome = await voiceQuestion({
          join: () => session.join(),
          listen: () => session.listen(interaction.user.id),
          stt: this.voice.stt,
          tts: this.voice.tts,
          ask: async (question) => (await this.handlers?.ask(question, interaction.user.id)) ?? null,
          // A newer /listen wins: an older answer that finishes late stays text-only.
          play: async (ogg) => {
            if (mine === this.latestQuestion) await session.play(ogg);
            else this.log("voice: skipped a stale answer", { question: mine, latest: this.latestQuestion });
          },
          status: async (text) => void (await interaction.editReply({ content: `**${who} is asking by voice.** ${text}`, allowedMentions: NO_PINGS })),
          postAnswer: async (text) => void (await interaction.followUp({ content: text, allowedMentions: NO_PINGS })),
          log: this.log,
        });
        this.log("voice question", { userId: interaction.user.id, outcome });
      })().catch(async (err) => {
        fail("/listen")(err);
        await interaction.editReply({ content: `Voice question failed: ${err instanceof Error ? err.message : err}` }).catch(() => {});
      });
    });

    this.client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isChatInputCommand() || interaction.commandName !== "ask") return;
      (async () => {
        if (!this.isAllowed(interaction.user.id)) {
          await interaction.reply({ content: "Only on-call engineers (the On-call Engineer role) can ask Nova.", flags: MessageFlags.Ephemeral });
          return;
        }
        await interaction.deferReply(); // answers can take longer than Discord's 3-second window
        const question = interaction.options.getString("question", true);
        const answer = (await this.handlers?.ask(question, interaction.user.id))?.text ?? "Nova is starting up; try again in a moment.";
        await interaction.editReply({ content: answer, allowedMentions: NO_PINGS });
      })().catch(fail("/ask"));
    });

    // A reply to a briefing is a follow-up about that incident.
    // Nova can be texted, not only spoken to: in #incidents or the voice channel's chat by name
    // ("Nova, ...") or @mention, as a reply to a briefing or to one of its own messages, or in a
    // direct message. Only on-call engineers get answers, as with voice and /ask.
    this.client.on(Events.MessageCreate, (message) => {
      if (message.author.bot) return;
      const me = this.client.user?.id;
      const dm = !message.guildId;
      const ours = message.channelId === this.config.incidentChannelId || message.channelId === this.config.voiceLogChannelId;
      if (!dm && !ours) return;
      const replyTo = message.reference?.messageId;
      const mentioned = Boolean(me && message.mentions.users.has(me));
      const toNova = Boolean(me && message.mentions.repliedUser?.id === me);
      const named = TEXT_NAME.test(message.content);
      if (!dm && !named && !mentioned && !replyTo) return;
      if (!this.isAllowed(message.author.id)) {
        if (dm || named || mentioned) void message.reply({ content: "Only on-call engineers (the On-call Engineer role) can ask Nova.", allowedMentions: NO_PINGS }).catch(() => {});
        return;
      }
      const question = message.content.replace(/<@!?\d+>/g, "").replace(TEXT_NAME, "").trim() || "What is happening?";
      // "Nova, raise a CR to roll back checkout-api": a change request, not a question.
      // "Nova, fix this" / "open a PR": the code-fix agent.
      if (WANTS_FIX.test(question)) {
        void message.reply({ content: this.fixIncident(question, message.author.id), allowedMentions: NO_PINGS }).catch(fail("fix"));
        return;
      }
      if (WANTS_CR.test(question)) {
        const request = question.replace(WANTS_CR, "").trim() || question;
        void this.raiseChange(request, message.author.id)
          .then((note) => message.reply({ content: note, allowedMentions: NO_PINGS }))
          .catch(fail("change request"));
        return;
      }
      (async () => {
        if ("sendTyping" in message.channel) await message.channel.sendTyping().catch(() => {});
        // A reply to a briefing is about that incident; anything else is about the latest open one.
        let answer = replyTo && !toNova ? await this.handlers?.ask(question, message.author.id, { replyToMessageId: replyTo }) : null;
        if (!answer && (dm || named || mentioned || toNova)) answer = (await this.handlers?.ask(question, message.author.id)) ?? null;
        if (!answer) return; // a reply to some other message, not meant for Nova
        const links = WANTS_LINKS.test(question) ? this.linksText() : null;
        await message.reply({ content: (links ? `${answer.text}\n\n${links}` : answer.text).slice(0, 2000), allowedMentions: NO_PINGS });
      })().catch(fail("reply"));
    });

    // First responder (B7): an allowlisted member reacts to the briefing ...
    this.client.on(Events.MessageReactionAdd, (reaction, user) => {
      if (user.bot || !this.isAllowed(user.id)) return;
      this.handlers?.responderSeen(user.id, "reaction", reaction.message.id);
    });

    // ... or joins the incident voice channel. In live mode, joining also brings Nova in to
    // listen, and the last allowlisted responder leaving sends it away.
    this.client.on(Events.VoiceStateUpdate, (before, after) => {
      const userId = after.id;
      if (before.channelId === after.channelId || !this.isAllowed(userId) || after.member?.user.bot) return;
      const voiceId = this.config.voiceChannelId;
      if (after.channelId === voiceId) {
        this.handlers?.responderSeen(userId, "voice");
        if (this.voice?.mode === "live") this.speakerJoined(userId);
      } else if (before.channelId === voiceId && this.voice?.mode === "live") {
        this.speakerLeft(userId);
      }
    });

    // Someone gets or loses the on-call role while sitting in the voice channel.
    this.client.on(Events.GuildMemberUpdate, (before, after) => {
      if (this.voice?.mode !== "live" || after.voice.channelId !== this.config.voiceChannelId || after.user.bot) return;
      const was = isResponder(this.config, after.id, before.roles.cache.keys());
      const now = isResponder(this.config, after.id, after.roles.cache.keys());
      if (!was && now) this.speakerJoined(after.id);
      if (was && !now) this.speakerLeft(after.id);
    });

    // /fix: the code-fix agent.
    this.client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isChatInputCommand() || interaction.commandName !== "fix") return;
      (async () => {
        if (!this.isAllowed(interaction.user.id)) {
          await interaction.reply({ content: "Only on-call engineers (the On-call Engineer role) can ask Nova for a fix.", flags: MessageFlags.Ephemeral });
          return;
        }
        const note = this.fixIncident(interaction.options.getString("what") ?? "fix the open incident", interaction.user.id);
        await interaction.reply({ content: note, flags: MessageFlags.Ephemeral });
      })().catch(fail("/fix"));
    });

    // /cr: raise a change request.
    this.client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isChatInputCommand() || interaction.commandName !== "cr") return;
      (async () => {
        if (!this.isAllowed(interaction.user.id)) {
          await interaction.reply({ content: "Only on-call engineers (the On-call Engineer role) can raise change requests.", flags: MessageFlags.Ephemeral });
          return;
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const note = await this.raiseChange(interaction.options.getString("change", true), interaction.user.id);
        await interaction.editReply({ content: note, allowedMentions: NO_PINGS });
      })().catch(fail("/cr"));
    });

    // Approve / Reject on a CR card: only on-call engineers; approval only by someone other than
    // the requester (the pipeline checks that, and that nobody decided it first).
    this.client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isButton() || !interaction.customId.startsWith("cr:")) return;
      (async () => {
        const [, decision, idText] = interaction.customId.split(":");
        if (!this.isAllowed(interaction.user.id)) {
          await interaction.reply({ content: "Only on-call engineers can decide change requests.", flags: MessageFlags.Ephemeral });
          return;
        }
        if (!this.handlers) return;
        await interaction.deferUpdate();
        const existing = this.handlers.currentIncident();
        const result = await this.handlers.decideChange(Number(idText), interaction.user.id, decision === "approve" ? "approve" : "reject", this.crLinks(existing?.discordMessageId ?? null));
        if (!result.ok) {
          await interaction.followUp({ content: result.reason, flags: MessageFlags.Ephemeral });
          return;
        }
        await interaction.editReply({ ...crCard(result.cr, result.cr.incidentId), allowedMentions: NO_PINGS });
      })().catch(fail("change request button"));
    });

    // The buttons under a briefing: Fix this, Roll back / Raise a CR, Resolve (Join voice is a link).
    this.client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isButton() || !interaction.customId.startsWith("inc:")) return;
      (async () => {
        const [, action, idText, ...rest] = interaction.customId.split(":");
        const id = Number(idText);
        const ephemeral = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: NO_PINGS });
        if (!this.isAllowed(interaction.user.id)) return void (await ephemeral("Only on-call engineers can act on an incident."));
        if (!this.handlers) return void (await ephemeral("Nova is starting up; try again in a moment."));
        // Fix and Roll back act on the open incident: refuse if this button is from an older one.
        if ((action === "fix" || action === "rollback") && this.handlers.currentIncident()?.id !== id) {
          return void (await ephemeral(`Incident #${id} is no longer the open incident, so Nova will not act on it from here.`));
        }
        if (action === "fix") return void (await ephemeral(this.fixIncident(`fix incident #${id}`, interaction.user.id)));
        if (action === "rollback") {
          const [service, from, to] = rest;
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const note = await this.raiseChange(`Roll back ${service} from ${from} to ${to}`, interaction.user.id);
          return void (await interaction.editReply({ content: note, allowedMentions: NO_PINGS }));
        }
        if (action === "cr") {
          const modal = new ModalBuilder()
            .setCustomId(`incmodal:cr:${id}`)
            .setTitle(`Change request for incident #${id}`)
            .addComponents(
              new ActionRowBuilder<TextInputBuilder>().addComponents(
                new TextInputBuilder().setCustomId("change").setLabel("What should change?").setStyle(TextInputStyle.Paragraph).setPlaceholder("e.g. Raise the DB pool size to 40").setRequired(true).setMaxLength(500),
              ),
            );
          return void (await interaction.showModal(modal));
        }
        if (action === "resolve") {
          return void (await interaction.reply({
            content: `Mark incident #${id} resolved? Do this when the alert's "resolved" never arrived; Nova closes the page and writes the postmortem.`,
            components: [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(`inc:resolveyes:${id}`).setLabel(`Yes, resolve #${id}`).setStyle(ButtonStyle.Success))],
            flags: MessageFlags.Ephemeral,
          }));
        }
        if (action === "resolveyes") {
          await interaction.deferUpdate();
          const done = await this.handlers.resolveManually(id, `marked resolved in Discord by <@${interaction.user.id}>`);
          return void (await interaction.editReply({ content: done ? `Incident #${id} is resolved.` : `Incident #${id} is not firing any more.`, components: [] }));
        }
      })().catch(fail("incident button"));
    });

    this.client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isModalSubmit() || !interaction.customId.startsWith("incmodal:cr:")) return;
      (async () => {
        if (!this.isAllowed(interaction.user.id)) return void (await interaction.reply({ content: "Only on-call engineers can raise change requests.", flags: MessageFlags.Ephemeral }));
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const note = await this.raiseChange(interaction.fields.getTextInputValue("change"), interaction.user.id);
        await interaction.editReply({ content: note, allowedMentions: NO_PINGS });
      })().catch(fail("change request form"));
    });

    this.client.on(Events.Error, fail("client"));
  }
}

/** A change request as a Discord card: the draft, its sources, and Approve / Reject while pending. */
export function crCard(cr: ChangeRequest, incidentId: number | null) {
  const d = cr.draft;
  const state =
    cr.status === "pending"
      ? SELF_APPROVE ? "Waiting for an on-call engineer to approve." : `Waiting for approval from an on-call engineer other than <@${cr.requestedBy}>.`
      : cr.status === "filed"
        ? `Approved by <@${cr.decidedBy}> and filed: ${cr.issueUrl}`
        : cr.status === "approved"
          ? `Approved by <@${cr.decidedBy}>.`
          : cr.status === "rejected"
            ? `Rejected by <@${cr.decidedBy}>.`
            : `Approved by <@${cr.decidedBy}>, but filing it on GitHub failed: file it by hand.`;
  const color = { pending: 0xf59e0b, approved: 0x10b981, filed: 0x10b981, rejected: 0x6b7280, failed: 0xef4444 }[cr.status];
  const field = (name: string, value: string) => ({ name, value: value.slice(0, 1024) });
  const embed = {
    title: `CR-${cr.id}: ${d.title}`.slice(0, 256),
    description: `${state}\nRequested by <@${cr.requestedBy}>${incidentId ? ` for incident #${incidentId}` : ""}.`,
    color,
    fields: [
      field("Change", d.change),
      field("Why", d.why.length ? d.why.map((w) => `• ${w.text} ${w.source}`).join("\n") : "No incident evidence attached."),
      field("Risk", d.risk),
      field("Rollback", d.rollback),
      field("How to verify", d.verify),
    ],
    footer: { text: `Nova · change request · drafted ${d.drafter === "model" ? "by Gemini from the incident's facts" : "from a template"} · Nova does not make changes` },
  };
  const components =
    cr.status === "pending"
      ? [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId(`cr:approve:${cr.id}`).setLabel("Approve").setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`cr:reject:${cr.id}`).setLabel("Reject").setStyle(ButtonStyle.Danger),
          ),
        ]
      : [];
  return { embeds: [embed], components };
}
