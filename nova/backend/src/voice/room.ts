// The incident voice channel, always on: Nova joins when the first allowlisted responder
// joins, listens to allowlisted people only, talks through Gemini Live, and leaves when the
// last allowlisted responder leaves.
//
// Privacy (brief B5): Discord still sends Nova every speaker's packets while it is in the
// channel; Nova subscribes to and decodes only allowlisted members. Everyone else's audio
// is dropped unread. Nova announces itself in the channel when it starts listening.

import {
  AudioPlayerStatus,
  createAudioPlayer,
  createAudioResource,
  EndBehaviorType,
  entersState,
  joinVoiceChannel,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  type AudioReceiveStream,
  type DiscordGatewayAdapterCreator,
  type VoiceConnection,
} from "@discordjs/voice";
import prism from "prism-media";
import { PassThrough, Readable } from "node:stream";
import { stereo48kToMono16k } from "./audio.ts";
import type { LiveEvents, Turn } from "./live.ts";
import { Floor, Mixer, Upsampler } from "./pcm.ts";

/** What the room needs from the Live agent (the real one, or a fake in tests). */
export interface VoiceAgent {
  start(): Promise<void>;
  sendAudio(pcm16k: Buffer): void;
  endAudio(): void;
  stop(): void;
  /** Who holds the floor now: used to allow follow-ups only from the person just answered. */
  noteSpeaker?(userId: string): void;
  /** How many people are in the call: it helps tell a question to Nova from talk between colleagues. */
  noteRoomSize?(people: number): void;
  /**
   * Says hello in the agent's own voice (Gemini Live), so the first thing heard is Nova itself.
   * With a summary (an incident is open), the hello carries it: the responder hears what is
   * going on before they ask.
   */
  greet?(summary?: string): void;
}

export interface RoomOptions {
  guildId: string;
  channelId: string;
  adapterCreator: DiscordGatewayAdapterCreator;
  createAgent(events: LiveEvents): VoiceAgent;
  /** Optional recorded greeting (Ogg Opus), for an agent that cannot greet in its own voice */
  greeting?: () => Promise<Buffer | null>;
  /** What is going on, to say when the first responder arrives (null: no open incident) */
  incidentSummary?: () => Promise<string | null>;
  /** Text posted when Nova starts listening */
  announce(text: string): Promise<void>;
  postTurn(turn: Turn): Promise<void>;
  log: (message: string, fields?: Record<string, unknown>) => void;
}

interface Speaker {
  stream: AudioReceiveStream;
  decoder: prism.opus.Decoder;
}

const MIX_TICK_MS = 40;

export class VoiceRoom {
  private connection: VoiceConnection | null = null;
  private agent: VoiceAgent | null = null;
  // Gemini streams a reply in bursts; tolerate gaps rather than dropping the rest of it.
  private readonly player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play, maxMissedFrames: 250 } });
  private sending = false;
  private readonly speakers = new Map<string, Speaker>();
  private mixer = new Mixer(Date.now());
  private readonly floor = new Floor();
  /** True from Nova's first reply chunk until the reply ends or is cut off. */
  private novaSpeaking = false;
  private mixTimer: NodeJS.Timeout | null = null;
  private reply: PassThrough | null = null;
  private readonly upsampler = new Upsampler();
  private readonly options: RoomOptions;
  private joining: Promise<void> | null = null;

  constructor(options: RoomOptions) {
    this.options = options;
    this.player.on("error", (err) => options.log("voice: playback failed", { error: err.message }));
  }

  get active(): boolean {
    return this.connection !== null;
  }

  /** An allowlisted responder is in the channel: join if needed and listen to them. */
  async addSpeaker(userId: string): Promise<void> {
    if (!this.connection) {
      this.joining ??= this.join().finally(() => (this.joining = null));
      await this.joining;
    }
    if (this.speakers.has(userId) || !this.connection) return;

    const stream = this.connection.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.Manual } });
    const decoder = new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 });
    decoder.on("data", (chunk: Buffer) => this.hear(userId, stereo48kToMono16k(chunk)));
    decoder.on("error", (err) => this.options.log("voice: could not decode audio", { userId, error: err.message }));
    stream.on("data", (packet: Buffer) => {
      if (packet.length > 3) decoder.write(packet); // skip Discord's tiny silence frames
    });
    stream.on("error", (err) => this.options.log("voice: incoming audio failed", { userId, error: err.message }));
    this.speakers.set(userId, { stream, decoder });
    this.agent?.noteRoomSize?.(this.speakers.size);
    this.options.log("voice: listening to", { userId, speakers: this.speakers.size });
    if (this.speakers.size === 1) this.greetFirstSpeaker();
  }

  removeSpeaker(userId: string): void {
    const s = this.speakers.get(userId);
    if (!s) return;
    s.stream.destroy();
    s.decoder.destroy();
    this.speakers.delete(userId);
    this.agent?.noteRoomSize?.(this.speakers.size);
    this.mixer.remove(userId);
    this.floor.leave(userId);
    this.options.log("voice: stopped listening to", { userId, speakers: this.speakers.size });
  }

  get speakerCount(): number {
    return this.speakers.size;
  }

  private async join(): Promise<void> {
    const { log } = this.options;
    const startedAt = Date.now();
    const say = (text: string) => void this.options.announce(text).catch((err) => log("voice: could not post", { error: String(err) }));
    const agent = this.options.createAgent({
      onAudio: (pcm) => this.playChunk(pcm),
      onInterrupted: () => this.stopReply("interrupted"),
      onSpeechEnd: () => this.endReply(),
      onTurn: (turn) => void this.options.postTurn(turn).catch((err) => log("voice: could not post a turn", { error: String(err) })),
      onLost: (reason) => say(`Nova lost its voice connection (${reason}). Leave and rejoin the voice channel to restart it.`),
    });
    // Gemini Live (about 2 s from here to us-central1) and the Discord voice handshake do not
    // depend on each other: start both at once, so Nova can speak as soon as it is in the room.
    const agentReady = agent.start();
    agentReady.catch(() => {}); // handled below; never an unhandled rejection meanwhile

    const connection = joinVoiceChannel({
      guildId: this.options.guildId,
      channelId: this.options.channelId,
      adapterCreator: this.options.adapterCreator,
      selfDeaf: false,
      selfMute: false,
    });
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch (err) {
      connection.destroy();
      void agentReady.then(() => agent.stop(), () => {});
      throw new Error(`could not join the voice channel (${err instanceof Error ? err.message : err})`);
    }
    connection.subscribe(this.player);
    this.connection = connection;
    log("voice: joined", { channel: this.options.channelId, ms: Date.now() - startedAt });

    try {
      await agentReady;
      log("voice: ready to talk", { ms: Date.now() - startedAt });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      connection.destroy();
      this.connection = null;
      say(`Nova could not start voice: ${reason}`);
      throw err;
    }
    this.agent = agent;

    this.mixer = new Mixer(Date.now());
    this.mixTimer = setInterval(() => {
      const { audio, ended } = this.mixer.tick(Date.now());
      if (audio && audio.length) {
        if (!this.sending) log("voice: sending audio to Gemini");
        this.sending = true;
        this.agent?.sendAudio(audio);
      }
      if (ended) {
        this.sending = false;
        log("voice: quiet, paused the stream");
        this.agent?.endAudio();
      }
    }, MIX_TICK_MS);

    say("Nova joined the voice channel and is listening to allowlisted responders. Say \"Nova\" to ask about the incident.");
  }

  /**
   * Go to the channel and get ready before anyone is there (an incident just opened): Discord
   * and Gemini Live connect now, so Nova can speak the moment a responder joins. Nothing is
   * sent to Gemini until someone is in the room.
   */
  async prepare(): Promise<void> {
    if (this.connection) return;
    this.joining ??= this.join().finally(() => (this.joining = null));
    await this.joining;
  }

  /** The first person arrived: greet them, with the incident if one is open. */
  private greetFirstSpeaker(): void {
    const agent = this.agent;
    if (!agent) return;
    if (agent.greet) {
      const summary = this.options.incidentSummary?.() ?? Promise.resolve(null);
      void summary
        .catch(() => null)
        .then((text) => {
          if (this.agent === agent && this.speakers.size > 0) agent.greet!(text ?? undefined);
        });
      return;
    }
    void this.options
      .greeting?.()
      .then((greeting) => {
        if (greeting && !this.reply) this.player.play(createAudioResource(Readable.from(greeting), { inputType: StreamType.OggOpus }));
      })
      .catch(() => {});
  }

  /** Audio from one person: sent to Gemini only if they hold the floor. */
  private hear(userId: string, pcm16k: Buffer): void {
    const now = Date.now();
    const { send, tookFloor } = this.floor.offer(userId, now, this.novaSpeaking);
    if (tookFloor) {
      this.agent?.noteSpeaker?.(userId);
      this.options.log("voice: floor", { userId });
    }
    if (send) this.mixer.push(userId, pcm16k, now);
  }

  private playChunk(pcm24k: Buffer): void {
    this.novaSpeaking = true;
    const pcm48kStereo = this.upsampler.push(pcm24k);
    // A new reply, or the player went idle mid-reply: start a fresh stream for what follows.
    if (!this.reply || this.player.state.status === AudioPlayerStatus.Idle) {
      this.reply?.destroy();
      this.reply = new PassThrough({ highWaterMark: 1 << 22 });
      this.player.play(createAudioResource(this.reply, { inputType: StreamType.Raw }));
    }
    this.reply.write(pcm48kStereo);
  }

  private endReply(): void {
    this.novaSpeaking = false;
    this.reply?.end();
    this.reply = null;
    this.upsampler.reset();
  }

  /** Barge-in: cut the answer off now. */
  private stopReply(why: string): void {
    this.novaSpeaking = false;
    const wasPlaying = this.player.state.status !== AudioPlayerStatus.Idle;
    this.player.stop(true);
    this.reply?.destroy();
    this.reply = null;
    this.upsampler.reset();
    if (wasPlaying) this.options.log("voice: reply stopped", { why });
  }

  leave(): void {
    if (this.mixTimer) clearInterval(this.mixTimer);
    this.mixTimer = null;
    for (const id of [...this.speakers.keys()]) this.removeSpeaker(id);
    this.stopReply("leaving");
    this.agent?.stop();
    this.agent = null;
    if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) this.connection.destroy();
    if (this.connection) this.options.log("voice: left", { channel: this.options.channelId });
    this.connection = null;
  }
}
