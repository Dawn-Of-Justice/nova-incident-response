// One voice connection to the incident voice channel: listen to one member, play answers.
//
// Privacy (brief B5): Discord delivers each speaker as a separate stream. While Earshot is
// in the channel, Discord still sends it everyone's packets, but Earshot subscribes to and
// decodes only the member who ran /listen, for one question; everything else is dropped
// unread. (Self-deafening between questions would stop the packets arriving at all; not
// done yet.)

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
  type DiscordGatewayAdapterCreator,
  type VoiceConnection,
} from "@discordjs/voice";
import prism from "prism-media";
import { Readable } from "node:stream";
import { stereo48kToMono16k, UtteranceDetector } from "./audio.ts";

export class NoSpeechError extends Error {}

export interface VoiceTarget {
  guildId: string;
  channelId: string;
  adapterCreator: DiscordGatewayAdapterCreator;
}

export interface ListenOptions {
  /** How long to wait for the person to start talking */
  waitForSpeechMs?: number;
  /** Silence that ends the question */
  silenceMs?: number;
  /** Hard cap on one question */
  maxMs?: number;
}

type Log = (message: string, fields?: Record<string, unknown>) => void;

const IDLE_LEAVE_MS = 5 * 60_000;

export class VoiceSession {
  private connection: VoiceConnection | null = null;
  private readonly player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
  private idleTimer: NodeJS.Timeout | null = null;
  private listening = false;
  private readonly target: VoiceTarget;
  private readonly log: Log;

  constructor(target: VoiceTarget, log: Log) {
    this.target = target;
    this.log = log;
    this.player.on("error", (err) => log("voice playback failed", { error: err.message }));
  }

  get isListening(): boolean {
    return this.listening;
  }

  get isPlaying(): boolean {
    return this.player.state.status === AudioPlayerStatus.Playing || this.player.state.status === AudioPlayerStatus.Buffering;
  }

  /** Joins the channel if not already there. */
  async join(): Promise<void> {
    await this.connect();
    this.touch();
  }

  private async connect(): Promise<VoiceConnection> {
    const state = this.connection?.state.status;
    if (this.connection && state !== VoiceConnectionStatus.Destroyed && state !== VoiceConnectionStatus.Disconnected) {
      return this.connection;
    }
    const connection = joinVoiceChannel({
      guildId: this.target.guildId,
      channelId: this.target.channelId,
      adapterCreator: this.target.adapterCreator,
      selfDeaf: false, // must hear to listen
      selfMute: false,
    });
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch (err) {
      connection.destroy();
      throw new Error(`could not join the voice channel (${err instanceof Error ? err.message : err})`);
    }
    connection.subscribe(this.player);
    this.connection = connection;
    this.log("voice joined", { channel: this.target.channelId });
    return connection;
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.leave(), IDLE_LEAVE_MS);
    this.idleTimer.unref();
  }

  /**
   * Records one question from `userId` and returns it as 16 kHz mono PCM.
   * Recording starts at once, so the first words are kept; UtteranceDetector decides when the
   * question is over and throws away short noises instead of ending on them.
   */
  async listen(userId: string, options: ListenOptions = {}): Promise<Buffer> {
    const { waitForSpeechMs = 15_000, silenceMs = 1_200, maxMs = 20_000 } = options;
    if (this.listening) throw new Error("already listening");
    this.listening = true;
    this.touch();
    try {
      const { receiver } = await this.connect();
      const opus = receiver.subscribe(userId, { end: { behavior: EndBehaviorType.Manual } });
      const decoder = new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 });
      const detector = new UtteranceDetector(Date.now(), { waitForSpeechMs, silenceMs, minSpeechMs: 500, maxMs });
      let chunks: Buffer[] = [];
      let started = false;

      return await new Promise<Buffer>((resolve, reject) => {
        let finished = false;
        const finish = (err?: Error) => {
          if (finished) return;
          finished = true;
          clearInterval(timer);
          opus.destroy();
          if (err) {
            decoder.destroy();
            return reject(err);
          }
          // Let the decoder hand over its last frames before returning the audio.
          decoder.once("end", () => resolve(stereo48kToMono16k(Buffer.concat(chunks))));
          decoder.end();
        };

        decoder.on("data", (chunk: Buffer) => chunks.push(chunk));
        decoder.on("error", (err) => finish(new Error(`could not decode the incoming audio (${err.message})`)));
        opus.on("error", (err) => finish(new Error(`incoming audio stream failed (${err.message})`)));
        opus.on("data", (packet: Buffer) => {
          if (finished || packet.length <= 3) return; // Discord's tiny "silence" frames
          if (!started) {
            started = true;
            this.log("voice: speaker started", { userId });
          }
          detector.packet(Date.now(), 20); // each Discord Opus packet is 20 ms
          decoder.write(packet);
        });

        const timer = setInterval(() => {
          const verdict = detector.tick(Date.now());
          if (verdict === "done") finish();
          else if (verdict === "no-speech") finish(new NoSpeechError("no speech heard"));
          else if (verdict === "discard") {
            this.log("voice: ignored a short noise", { userId });
            chunks = [];
            started = false;
          }
        }, 100);
      });
    } finally {
      this.listening = false;
    }
  }

  /** Plays an Ogg Opus file; resolves when it finishes or is stopped. */
  async play(ogg: Buffer): Promise<void> {
    await this.connect();
    this.touch();
    const resource = createAudioResource(Readable.from(ogg), { inputType: StreamType.OggOpus });
    this.player.play(resource);
    await entersState(this.player, AudioPlayerStatus.Playing, 10_000).catch(() => {});
    await new Promise<void>((resolve) => {
      if (this.player.state.status === AudioPlayerStatus.Idle) return resolve();
      const done = () => {
        this.player.off(AudioPlayerStatus.Idle, done);
        resolve();
      };
      this.player.on(AudioPlayerStatus.Idle, done);
    });
  }

  /** Interruption (brief B4): stops the answer at once. */
  stop(): void {
    this.player.stop(true);
  }

  leave(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.player.stop(true);
    if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      this.connection.destroy();
      this.log("voice left", { channel: this.target.channelId });
    }
    this.connection = null;
  }
}
