// Audio plumbing for the always-on voice. Pure and clock-driven, so it is tested without
// Discord or Gemini.
//
//   Discord speakers (48 kHz stereo, one stream each) --decode--> 16 kHz mono per speaker
//     --Mixer--> one 16 kHz mono stream --> Gemini Live
//   Gemini Live (24 kHz mono) --Upsampler--> 48 kHz stereo --> Discord (Opus-encoded by the player)

/**
 * One voice at a time to Gemini, like passing a microphone. Mixing several people into one
 * stream confused Gemini in production: overlapping talk never left a pause, so it never knew a
 * question had ended, and side conversations turned into searches.
 *
 * - The first person to speak while the floor is free takes it; only their audio is sent.
 * - They keep it until they have been quiet for `releaseMs`.
 * - While Earshot is answering, the floor is held by whoever asked: only they can interrupt it,
 *   so people talking among themselves do not cut the answer off.
 */
export class Floor {
  private holder: string | null = null;
  private lastHeard = 0;
  private readonly releaseMs: number;

  constructor(releaseMs = 1200) {
    this.releaseMs = releaseMs;
  }

  get speaker(): string | null {
    return this.holder;
  }

  /**
   * Someone's audio arrived. Returns whether it should be sent to Gemini, and whether this
   * person has just taken the floor.
   */
  offer(userId: string, now: number, earshotSpeaking: boolean): { send: boolean; tookFloor: boolean } {
    if (this.holder && this.holder !== userId && !earshotSpeaking && now - this.lastHeard > this.releaseMs) {
      this.holder = null;
    }
    if (!this.holder) {
      this.holder = userId;
      this.lastHeard = now;
      return { send: true, tookFloor: true };
    }
    if (this.holder !== userId) return { send: false, tookFloor: false };
    this.lastHeard = now;
    return { send: true, tookFloor: false };
  }

  /** The holder left the channel. */
  leave(userId: string): void {
    if (this.holder === userId) this.holder = null;
  }
}

/** 24 kHz mono -> 48 kHz stereo, by linear interpolation; keeps the last sample across chunks. */
export class Upsampler {
  private last: number | null = null;

  push(chunk: Buffer): Buffer {
    const n = Math.floor(chunk.length / 2);
    if (n === 0) return Buffer.alloc(0);
    const out = Buffer.alloc(n * 2 * 4); // two output samples per input, two channels, 2 bytes
    let o = 0;
    const write = (v: number) => {
      out.writeInt16LE(v, o);
      out.writeInt16LE(v, o + 2);
      o += 4;
    };
    for (let i = 0; i < n; i++) {
      const s = chunk.readInt16LE(i * 2);
      const prev = this.last ?? s;
      write(Math.round((prev + s) / 2)); // the point halfway from the previous sample
      write(s);
      this.last = s;
    }
    return out;
  }

  /** Forget the carried sample, e.g. when a reply is interrupted. */
  reset(): void {
    this.last = null;
  }
}

/**
 * Mixes several speakers into one 16 kHz mono stream, paced by the clock.
 *
 * Discord sends a speaker's audio only while they talk. Gemini's voice detection needs to hear
 * the silence after a question to know it has ended, so while anyone has spoken recently the
 * mixer keeps sending, filling gaps with silence. After `idleMs` with no speech it stops and
 * reports "ended" once, so the caller can tell Gemini the stream paused (and stop paying for
 * silence).
 */
export class Mixer {
  private readonly queues = new Map<string, Buffer[]>();
  private lastTick: number;
  private lastSpeech = -Infinity;
  private active = false;
  private readonly idleMs: number;

  constructor(now: number, idleMs = 1500) {
    this.lastTick = now;
    this.idleMs = idleMs;
  }

  /** 16 kHz mono PCM from one speaker. */
  push(speaker: string, pcm: Buffer, now: number): void {
    if (pcm.length < 2) return;
    const q = this.queues.get(speaker) ?? [];
    q.push(pcm);
    this.queues.set(speaker, q);
    this.lastSpeech = now;
    if (!this.active) {
      this.active = true;
      this.lastTick = now; // start the clock from the first word, not from long ago
    }
  }

  remove(speaker: string): void {
    this.queues.delete(speaker);
  }

  private take(q: Buffer[], samples: number): Int16Array {
    const out = new Int16Array(samples);
    let filled = 0;
    while (filled < samples && q.length) {
      const head = q[0]!;
      const available = head.length / 2;
      const use = Math.min(available, samples - filled);
      for (let i = 0; i < use; i++) out[filled + i] = head.readInt16LE(i * 2);
      filled += use;
      if (use === available) q.shift();
      else q[0] = head.subarray(use * 2);
    }
    return out;
  }

  /**
   * Called on a timer. Returns the audio due since the last tick (null while idle), and
   * `ended: true` once when the stream goes idle.
   */
  tick(now: number): { audio: Buffer | null; ended: boolean } {
    if (!this.active) {
      this.lastTick = now;
      return { audio: null, ended: false };
    }
    const samples = Math.floor(((now - this.lastTick) * 16000) / 1000);
    if (samples <= 0) return { audio: null, ended: false };
    this.lastTick += (samples * 1000) / 16000;

    const sum = new Int32Array(samples);
    for (const q of this.queues.values()) {
      const part = this.take(q, samples);
      for (let i = 0; i < samples; i++) sum[i]! += part[i]!;
    }
    const audio = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) audio.writeInt16LE(Math.max(-32768, Math.min(32767, sum[i]!)), i * 2);

    const queued = [...this.queues.values()].some((q) => q.length > 0);
    if (!queued && now - this.lastSpeech > this.idleMs) {
      this.active = false;
      return { audio, ended: true };
    }
    return { audio, ended: false };
  }
}
