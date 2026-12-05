// The Discord side (brief B4, B5): posts and edits briefings in the incident channel,
// answers /ask and replies to a briefing, and notices the first responder (B7).
//
// Only on-call engineers (the On-call Engineer role, or ids listed in .env) may ask; everyone
// else gets a short refusal (slash command) or is
// ignored (replies). The bot never pings anyone.

import {
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
  ThreadAutoArchiveDuration,
  type SendableChannels,
} from "discord.js";
import { isResponder, type DiscordConfig } from "../config.ts";
import type { Delivery, Pipeline } from "../pipeline.ts";
import type { Incident } from "../intake/store.ts";
import { voiceQuestion } from "../voice/conversation.ts";
import type { SpeechToText, TextToSpeech } from "../voice/google.ts";
import { VoiceSession } from "../voice/session.ts";
import { LiveAgent, type LiveSettings, type Turn } from "../voice/live.ts";
import { VoiceRoom } from "../voice/room.ts";
import type { MessageJson } from "./format.ts";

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
    `${tag}**Heard:** “${turn.heard || "…"}”`,
    `**Nova:** ${turn.said}${turn.interrupted ? " _(interrupted)_" : ""}`,
  ];
  if (turn.sources.length) lines.push(`-# Sources: ${turn.sources.join(" ")}`);
  return lines.join("\n").slice(0, 2000);
}

type Log = (message: string, fields?: Record<string, unknown>) => void;
type Handlers = Pick<Pipeline, "ask" | "responderSeen" | "recordVoiceTurn" | "runbook" | "currentIncident">;

const ASK = new SlashCommandBuilder()
  .setName("ask")
  .setDescription("Ask Nova about the open incident")
  .addStringOption((o) => o.setName("question").setDescription("Your question").setRequired(true).setMaxLength(500));

const LISTEN = new SlashCommandBuilder()
  .setName("listen")
  .setDescription("Ask Nova a question out loud in the incident voice channel");

const NO_PINGS = { parse: [] as never[] };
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
      ],
      // Reactions on messages from before a restart arrive as partials.
      partials: [Partials.Message, Partials.Reaction, Partials.User],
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
        body: this.voice?.mode === "push" ? [ASK.toJSON(), LISTEN.toJSON()] : [ASK.toJSON()],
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
    this.log("discord ready", { bot: this.client.user?.tag, channel: this.config.incidentChannelId, voice: this.voice?.mode ?? "off" });

    // Load every member once, so role checks are instant; role changes then arrive as events.
    const guild = await this.client.guilds.fetch(this.config.guildId);
    await guild.members.fetch();
    if (this.config.oncallRoleId && !guild.roles.cache.has(this.config.oncallRoleId)) {
      this.log("discord: the on-call role was not found in the server", { roleId: this.config.oncallRoleId });
    }

    // Responders already in the voice channel when Earshot starts: join them now. An incident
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
            ask: async (question) => (await this.handlers?.ask(question, "voice", { voice: true }))?.text ?? "There is no open incident right now.",
            runbook: async (action) => {
              const r = await this.handlers?.runbook(action, "voice", { voice: true });
              return r
                ? { active: r.active, response: r.voice, ...(r.source ? { source: r.source } : {}) }
                : { active: false, response: { walkthrough: "unavailable", note: "Nova is starting up." } };
            },
          },
          events,
          this.log,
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
    const sent = await this.channel.send(message);
    return sent.id;
  }

  async edit(messageId: string, message: MessageJson): Promise<void> {
    if (!this.channel || !("messages" in this.channel)) throw new Error("Discord bot not started");
    const existing = await this.channel.messages.fetch(messageId);
    await existing.edit(message);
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
    this.client.on(Events.MessageCreate, (message) => {
      if (message.author.bot || !message.reference?.messageId) return;
      if (message.channelId !== this.config.incidentChannelId || !this.isAllowed(message.author.id)) return;
      (async () => {
        const answer = await this.handlers?.ask(message.content, message.author.id, {
          replyToMessageId: message.reference!.messageId!,
        });
        if (answer) await message.reply({ content: answer.text, allowedMentions: NO_PINGS });
      })().catch(fail("reply"));
    });

    // First responder (B7): an allowlisted member reacts to the briefing ...
    this.client.on(Events.MessageReactionAdd, (reaction, user) => {
      if (user.bot || !this.isAllowed(user.id)) return;
      this.handlers?.responderSeen(user.id, "reaction", reaction.message.id);
    });

    // ... or joins the incident voice channel. In live mode, joining also brings Earshot in to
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

    this.client.on(Events.Error, fail("client"));
  }
}
