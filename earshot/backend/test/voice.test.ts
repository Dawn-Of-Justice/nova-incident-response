import { test } from "node:test";
import assert from "node:assert/strict";
import type { Answer } from "../src/pipeline.ts";
import {
  sayable,
  sayAgo,
  sayAlertName,
  sayFor,
  sayService,
  saySignal,
  seconds16k,
  stereo48kToMono16k,
  UtteranceDetector,
} from "../src/voice/audio.ts";
import { voiceQuestion, type VoiceQuestionDeps } from "../src/voice/conversation.ts";
import { NoSpeechError } from "../src/voice/session.ts";

test("48 kHz stereo becomes 16 kHz mono: a third of the frames, both channels averaged", () => {
  const frames = 9;
  const pcm = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    pcm.writeInt16LE(1000 * (i + 1), i * 4); // left
    pcm.writeInt16LE(-1000 * (i + 1), i * 4 + 2); // right, opposite: averages to 0
  }
  const mono = stereo48kToMono16k(pcm);
  assert.equal(mono.length, 3 * 2);
  assert.deepEqual([mono.readInt16LE(0), mono.readInt16LE(2), mono.readInt16LE(4)], [0, 0, 0]);

  const same = Buffer.alloc(6 * 4);
  for (let i = 0; i < 6; i++) {
    same.writeInt16LE(i < 3 ? 300 : 900, i * 4);
    same.writeInt16LE(i < 3 ? 300 : 900, i * 4 + 2);
  }
  const out = stereo48kToMono16k(same);
  assert.deepEqual([out.readInt16LE(0), out.readInt16LE(2)], [300, 900]);
  assert.equal(seconds16k(Buffer.alloc(32000)), 1);
});

test("loud input never wraps around", () => {
  const pcm = Buffer.alloc(3 * 4);
  for (let i = 0; i < 6; i++) pcm.writeInt16LE(32767, i * 2);
  assert.equal(stereo48kToMono16k(pcm).readInt16LE(0), 32767);
});

test("names and evidence are said the way people say them", () => {
  assert.equal(sayAlertName("CheckoutTimeoutsHigh"), "checkout timeouts");
  assert.equal(sayAlertName("OrderQueueBacklog"), "order queue backlog");
  assert.equal(sayService("checkout-api"), "checkout A P I");
  assert.equal(sayService("orders-db"), "orders D B");
  assert.equal(sayService("order-workers"), "order workers");
  assert.equal(
    sayable("Jobs processed by order workers fell from 5 jobs/s to zero at 16:36 UTC and has stayed there. [Signal 1]"),
    "Jobs processed by order workers fell from 5 jobs per second to zero at 16:36 UTC and has stayed there.",
  );
  assert.equal(sayable("**Checkout p95 latency** on checkout-api rose. [Signal 3] [Alert]"), "Checkout p ninety-five latency on checkout A P I rose.");
});

test("signals in a few spoken words, with times as 'ago'", () => {
  const base = { status: "changed" as const, direction: "up" as const, baseline: 0.18, current: 9.6, onsetAt: 1000, zeroSince: null, recovered: false };
  const secs = (v: number) => `${v} s`;
  assert.equal(saySignal("Checkout p95 latency", base, secs, 1000 + 8 * 60), "Checkout p ninety-five latency is up from 0.18 seconds to 9.6 seconds, since 8 minutes ago.");
  assert.equal(saySignal("Jobs processed", { ...base, direction: "down", current: 0, zeroSince: 1000 }, secs, 1030), "Jobs processed dropped to zero just now.");
  assert.equal(saySignal("Database pool in use", { ...base, recovered: true }, secs, 2000), "Database pool in use spiked and has recovered.");
  assert.equal(saySignal("Payments p95 latency", { ...base, status: "steady" }, secs, 2000), "Payments p ninety-five latency is normal.");
  assert.equal(sayAgo(0, 60), "a minute ago");
  assert.equal(sayFor(0, 20), "under a minute");
  assert.equal(sayFor(0, 7200), "2 hours");
});

const OPTS = { waitForSpeechMs: 15_000, silenceMs: 1_200, minSpeechMs: 500, maxMs: 20_000 };

/** Feeds 20 ms packets from `fromMs` to `toMs`, like Discord does while someone talks. */
function talk(d: UtteranceDetector, fromMs: number, toMs: number) {
  for (let t = fromMs; t < toMs; t += 20) d.packet(t, 20);
}

test("listening keeps everything from the first word and ends after a second of silence", () => {
  const d = new UtteranceDetector(0, OPTS);
  assert.equal(d.tick(500), "wait");
  talk(d, 600, 2600); // two seconds of speech
  assert.equal(d.tick(2700), "wait");
  assert.equal(d.tick(3700), "wait", "a natural pause under 1.2 s does not end the question");
  assert.equal(d.tick(3900), "done");
  assert.equal(d.heardMs, 2000);
});

test("a cough is dropped and listening goes on", () => {
  const d = new UtteranceDetector(0, OPTS);
  talk(d, 1000, 1200); // 0.2 s blip
  assert.equal(d.tick(2500), "discard");
  assert.equal(d.heardMs, 0);
  talk(d, 3000, 5000); // the real question
  assert.equal(d.tick(6300), "done");
  assert.equal(d.heardMs, 2000);
});

test("nobody speaks: give up after the wait", () => {
  const d = new UtteranceDetector(0, OPTS);
  assert.equal(d.tick(14_900), "wait");
  assert.equal(d.tick(15_100), "no-speech");
});

test("only noise until the wait runs out is no speech, not a question", () => {
  const d = new UtteranceDetector(0, OPTS);
  talk(d, 14_000, 14_100);
  assert.equal(d.tick(15_400), "no-speech");
});

test("a very long question is cut at the cap", () => {
  const d = new UtteranceDetector(0, OPTS);
  talk(d, 0, 20_000);
  assert.equal(d.tick(20_000), "done");
});

const ANSWER: Answer = { text: "full answer [Signal 1]", spoken: "short answer" };

function fakes(overrides: Partial<VoiceQuestionDeps> = {}) {
  const events: string[] = [];
  const deps: VoiceQuestionDeps = {
    join: async () => void events.push("join"),
    listen: async () => Buffer.alloc(32000 * 2), // two seconds
    stt: { transcribe: async () => "is it the workers?" },
    tts: { speak: async (text) => Buffer.from(`ogg:${text}`) },
    ask: async () => ANSWER,
    play: async (ogg) => void events.push(`play ${ogg.toString()}`),
    status: async (text) => void events.push(`status ${text}`),
    postAnswer: async (text) => void events.push(`post ${text}`),
    log: () => {},
    ...overrides,
  };
  return { deps, events };
}

test("a spoken question: heard, answered in text with sources, then spoken", async () => {
  const asked: string[] = [];
  const { deps, events } = fakes({ ask: async (q) => (asked.push(q), ANSWER) });
  assert.equal(await voiceQuestion(deps), "answered");
  assert.deepEqual(asked, ["is it the workers?"]);
  assert.deepEqual(events, [
    "join",
    "status Listening. Ask your question in the voice channel.",
    "status Got it, working on it…",
    "status Heard: “is it the workers?”",
    "post full answer [Signal 1]",
    "play ogg:short answer",
  ]);
});

test("Earshot is in the channel before it says it is listening", async () => {
  const { deps, events } = fakes();
  await voiceQuestion(deps);
  assert.ok(events.indexOf("join") < events.findIndex((e) => e.startsWith("status Listening")));
});

test("if joining fails, it never claims to be listening", async () => {
  const { deps, events } = fakes({
    join: async () => {
      throw new Error("could not join the voice channel");
    },
  });
  await assert.rejects(voiceQuestion(deps), /could not join/);
  assert.equal(events.some((e) => e.startsWith("status Listening")), false);
});

test("the text answer is posted before anything is spoken", async () => {
  const { deps, events } = fakes();
  await voiceQuestion(deps);
  assert.ok(events.indexOf("post full answer [Signal 1]") < events.indexOf("play ogg:short answer"));
});

test("silence: nothing is sent to Google, and the person is told", async () => {
  let transcribed = false;
  const { deps, events } = fakes({
    listen: async () => {
      throw new NoSpeechError("no speech heard");
    },
    stt: { transcribe: async () => ((transcribed = true), "") },
  });
  assert.equal(await voiceQuestion(deps), "no-speech");
  assert.equal(transcribed, false);
  assert.match(events.at(-1)!, /didn't hear anything/);
});

test("a cough is too short to send", async () => {
  const { deps, events } = fakes({ listen: async () => Buffer.alloc(3200) }); // 0.1 s
  assert.equal(await voiceQuestion(deps), "no-speech");
  assert.match(events.at(-1)!, /too short/);
});

test("speech Google cannot make out is not sent to the agent", async () => {
  let asked = false;
  const { deps, events } = fakes({ stt: { transcribe: async () => "  " }, ask: async () => ((asked = true), ANSWER) });
  assert.equal(await voiceQuestion(deps), "not-understood");
  assert.equal(asked, false);
  assert.match(events.at(-1)!, /couldn't make that out/);
});

test("if speaking fails, the posted answer still stands", async () => {
  const { deps, events } = fakes({
    tts: {
      speak: async () => {
        throw new Error("tts down");
      },
    },
  });
  assert.equal(await voiceQuestion(deps), "answered-text-only");
  assert.ok(events.includes("post full answer [Signal 1]"));
  assert.match(events.at(-1)!, /answer is posted; I couldn't speak it/);
});

test("other listening failures are not swallowed", async () => {
  const { deps } = fakes({
    listen: async () => {
      throw new Error("could not join the voice channel");
    },
  });
  await assert.rejects(voiceQuestion(deps), /could not join/);
});
