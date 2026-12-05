// The Discord side (brief B4, B5): posts and edits briefings in the incident channel,
// answers /ask and replies to a briefing, and notices the first responder (B7).
//
// Only allowlisted members may ask; everyone else gets a short refusal (slash command) or is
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
  type SendableChannels,
} from "discord.js";
import type { DiscordConfig } from "../config.ts";
import type { Delivery, Pipeline } from "../pipeline.ts";
import type { MessageJson } from "./format.ts";

type Log = (message: string, fields?: Record<string, unknown>) => void;
type Handlers = Pick<Pipeline, "ask" | "responderSeen">;

const ASK = new SlashCommandBuilder()
  .setName("ask")
  .setDescription("Ask Earshot about the open incident")
  .addStringOption((o) => o.setName("question").setDescription("Your question").setRequired(true).setMaxLength(500));

const NO_PINGS = { parse: [] as never[] };

export class DiscordBot implements Delivery {
  readonly client: Client;
  /** Set after construction: the pipeline needs the bot as its delivery, and the bot needs the pipeline. */
  handlers: Handlers | null = null;
  private channel: SendableChannels | null = null;
  private readonly allowed: Set<string>;
  private readonly config: DiscordConfig;
  private readonly log: Log;

  constructor(config: DiscordConfig, log: Log) {
    this.config = config;
    this.log = log;
    this.allowed = new Set(config.allowedUserIds);
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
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

  isAllowed(userId: string): boolean {
    return this.allowed.has(userId);
  }

  async start(): Promise<void> {
    // Guild commands appear at once (global ones can take an hour).
    await new REST({ version: "10" })
      .setToken(this.config.token)
      .put(Routes.applicationGuildCommands(this.config.applicationId, this.config.guildId), { body: [ASK.toJSON()] });

    const ready = new Promise<void>((resolve) => this.client.once(Events.ClientReady, () => resolve()));
    await this.client.login(this.config.token);
    await ready;

    const channel = await this.client.channels.fetch(this.config.incidentChannelId);
    if (!channel?.isSendable()) throw new Error(`Cannot post in channel ${this.config.incidentChannelId}`);
    this.channel = channel;
    this.log("discord ready", { bot: this.client.user?.tag, channel: this.config.incidentChannelId });
  }

  async stop(): Promise<void> {
    await this.client.destroy();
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
      if (!interaction.isChatInputCommand() || interaction.commandName !== "ask") return;
      (async () => {
        if (!this.isAllowed(interaction.user.id)) {
          await interaction.reply({ content: "Only allowlisted responders can ask Earshot.", flags: MessageFlags.Ephemeral });
          return;
        }
        await interaction.deferReply(); // answers can take longer than Discord's 3-second window
        const question = interaction.options.getString("question", true);
        const answer = (await this.handlers?.ask(question, interaction.user.id)) ?? "Earshot is starting up; try again in a moment.";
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
        if (answer) await message.reply({ content: answer, allowedMentions: NO_PINGS });
      })().catch(fail("reply"));
    });

    // First responder (B7): an allowlisted member reacts to the briefing ...
    this.client.on(Events.MessageReactionAdd, (reaction, user) => {
      if (user.bot || !this.isAllowed(user.id)) return;
      this.handlers?.responderSeen(user.id, "reaction", reaction.message.id);
    });

    // ... or joins the incident voice channel.
    this.client.on(Events.VoiceStateUpdate, (before, after) => {
      const userId = after.id;
      if (after.channelId !== this.config.voiceChannelId || before.channelId === after.channelId) return;
      if (!this.isAllowed(userId) || after.member?.user.bot) return;
      this.handlers?.responderSeen(userId, "voice");
    });

    this.client.on(Events.Error, fail("client"));
  }
}
