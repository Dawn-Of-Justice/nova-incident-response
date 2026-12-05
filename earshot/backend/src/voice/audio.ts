// Audio and speech helpers. Pure functions, tested without Discord or Google.

/**
 * Discord gives each speaker as 48 kHz stereo 16-bit PCM once decoded; Speech-to-Text gets
 * 16 kHz mono. Averaging each block of 3 stereo frames both downmixes and acts as a simple
 * low-pass filter before dropping to a third of the rate, which is plenty for speech.
 */
export function stereo48kToMono16k(pcm: Buffer): Buffer {
  const frames = Math.floor(pcm.length / 4);
  const outFrames = Math.floor(frames / 3);
  const out = Buffer.alloc(outFrames * 2);
  for (let i = 0; i < outFrames; i++) {
    let sum = 0;
    for (let j = 0; j < 3; j++) {
      const at = (i * 3 + j) * 4;
      sum += pcm.readInt16LE(at) + pcm.readInt16LE(at + 2);
    }
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sum / 6))), i * 2);
  }
  return out;
}

/**
 * Decides when one spoken question starts and ends, from when Discord packets arrive.
 * Discord sends packets only while someone talks, so a gap in packets is silence.
 *
 * - Recording starts at /listen, so the first words are never lost.
 * - A burst shorter than `minSpeechMs` followed by silence (a cough, a click, noise) is thrown
 *   away and listening goes on, instead of ending the question.
 * - The question ends after `silenceMs` of silence following real speech, or at `maxMs`.
 */
export class UtteranceDetector {
  private readonly start: number;
  private lastPacket = -1;
  private speechMs = 0;
  private readonly waitForSpeechMs: number;
  private readonly silenceMs: number;
  private readonly minSpeechMs: number;
  private readonly maxMs: number;

  constructor(now: number, options: { waitForSpeechMs: number; silenceMs: number; minSpeechMs: number; maxMs: number }) {
    this.start = now;
    this.waitForSpeechMs = options.waitForSpeechMs;
    this.silenceMs = options.silenceMs;
    this.minSpeechMs = options.minSpeechMs;
    this.maxMs = options.maxMs;
  }

  /** A packet arrived carrying `ms` of audio. */
  packet(now: number, ms: number): void {
    this.lastPacket = now;
    this.speechMs += ms;
  }

  get heardMs(): number {
    return this.speechMs;
  }

  /**
   * - "wait": keep listening
   * - "done": the question is over; use what was recorded
   * - "discard": that was a blip; drop what was recorded and keep listening
   * - "no-speech": nobody spoke in time
   */
  tick(now: number): "wait" | "done" | "discard" | "no-speech" {
    if (this.speechMs >= this.maxMs) return "done";
    if (this.lastPacket < 0) return now - this.start > this.waitForSpeechMs ? "no-speech" : "wait";
    if (now - this.lastPacket < this.silenceMs) return "wait";
    if (this.speechMs >= this.minSpeechMs) return "done";
    this.lastPacket = -1;
    this.speechMs = 0;
    return now - this.start > this.waitForSpeechMs ? "no-speech" : "discard";
  }
}

/** Seconds of audio in 16 kHz mono 16-bit PCM. */
export function seconds16k(pcm: Buffer): number {
  return pcm.length / 32000;
}

/** "CheckoutTimeoutsHigh" -> "checkout timeouts" (a trailing "high" adds nothing when spoken) */
export function sayAlertName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/ high$/, "");
}

/** "8 minutes ago", "just now": easier to hear than a clock time in another time zone. */
export function sayAgo(thenS: number, nowS: number): string {
  if (nowS - thenS < 60) return "just now";
  const min = Math.round((nowS - thenS) / 60);
  if (min === 1) return "a minute ago";
  if (min < 90) return `${min} minutes ago`;
  return `${Math.round(min / 60)} hours ago`;
}

/** "under a minute", "a minute", "8 minutes", "2 hours": a duration, for "firing for ..." */
export function sayFor(thenS: number, nowS: number): string {
  if (nowS - thenS < 60) return "under a minute";
  const min = Math.round((nowS - thenS) / 60);
  if (min === 1) return "a minute";
  if (min < 90) return `${min} minutes`;
  return `${Math.round(min / 60)} hours`;
}

/** The kind of summary saySignal needs (matches evidence/summarise.ts Summary). */
export interface SignalSummary {
  status: "changed" | "steady" | "no-data";
  direction: "up" | "down" | "none";
  baseline: number | null;
  current: number | null;
  onsetAt: number | null;
  zeroSince: number | null;
  recovered: boolean;
}

/** One signal in a few spoken words, e.g. "Jobs processed by order workers dropped to zero 8 minutes ago." */
export function saySignal(label: string, s: SignalSummary, format: (v: number) => string, nowS: number): string {
  const name = sayable(label);
  const f = (v: number | null) => sayable(format(v ?? 0));
  if (s.status === "no-data") return `I have no data for ${name.toLowerCase()}.`;
  if (s.status === "steady") return `${name} is normal.`;
  if (s.zeroSince !== null) return `${name} dropped to zero ${sayAgo(s.zeroSince, nowS)}.`;
  if (s.recovered) return `${name} ${s.direction === "up" ? "spiked" : "dipped"} and has recovered.`;
  return `${name} is ${s.direction} from ${f(s.baseline)} to ${f(s.current)}, since ${sayAgo(s.onsetAt!, nowS)}.`;
}

/** "checkout-api" -> "checkout A P I": how people say service names. */
export function sayService(service: string): string {
  return service
    .split("-")
    .map((part) => (["api", "db", "id"].includes(part) ? part.toUpperCase().split("").join(" ") : part))
    .join(" ");
}

/** One evidence sentence made fit to hear: no tags, no markdown, units spoken. */
export function sayable(sentence: string): string {
  return sentence
    .replace(/\[(Alert|Signal [\d–-]+|(?:inc|rb|own|dep)-[a-z0-9-]+)\]/g, "")
    .replace(/[*_>`•]/g, "")
    .replace(/(\d) jobs\/s\b/g, "$1 jobs per second")
    .replace(/(\d) s\b/g, "$1 seconds")
    .replace(/\bp95\b/g, "p ninety-five")
    .replace(/\b(\w+)-(api|db)\b/g, (_m, a: string, b: string) => sayService(`${a}-${b}`))
    .replace(/\s+/g, " ")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();
}
