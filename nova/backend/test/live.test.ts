import { test } from "node:test";
import assert from "node:assert/strict";
import type { LiveServerMessage } from "@google/genai";
import { LiveAgent, liveConfig, saysNova, type LiveCallbacks, type LiveEvents, type LiveSessionLike, type Turn } from "../src/voice/live.ts";
import { Floor, Mixer, Upsampler } from "../src/voice/pcm.ts";

// ---------- audio plumbing ----------

function pcm(values: number[]): Buffer {
  const b = Buffer.alloc(values.length * 2);
  values.forEach((v, i) => b.writeInt16LE(v, i * 2));
  return b;
}
function samples(b: Buffer): number[] {
  return Array.from({ length: b.length / 2 }, (_, i) => b.readInt16LE(i * 2));
}

test("24 kHz mono becomes 48 kHz stereo, interpolated across chunks", () => {
  const up = new Upsampler();
  // stereo pairs: (mid, mid), (s, s) per input sample
  assert.deepEqual(samples(up.push(pcm([100, 200]))), [100, 100, 100, 100, 150, 150, 200, 200]);
  assert.deepEqual(samples(up.push(pcm([400]))), [300, 300, 400, 400], "carries the last sample into the next chunk");
  up.reset();
  assert.deepEqual(samples(up.push(pcm([-50]))), [-50, -50, -50, -50]);
});

test("the mixer paces audio by the clock and fills gaps with silence", () => {
  const m = new Mixer(0, 1500);
  assert.deepEqual(m.tick(100), { audio: null, ended: false }, "nothing is sent before anyone speaks");
  m.push("a", pcm(Array(320).fill(1000)), 1000); // 20 ms of speech
  const first = m.tick(1040); // 40 ms due: 640 samples
  assert.equal(first.audio!.length / 2, 640);
  assert.deepEqual(samples(first.audio!).slice(318, 322), [1000, 1000, 0, 0], "speech, then silence after it runs out");
  assert.equal(first.ended, false);
});

test("two people at once are summed, and clipping is held at the limit", () => {
  const m = new Mixer(0);
  m.push("a", pcm([1000, 30000]), 0);
  m.push("b", pcm([500, 30000]), 0);
  assert.deepEqual(samples(m.tick(0.125).audio!), [1500, 32767]);
});

test("after a quiet spell the mixer stops sending and says so once", () => {
  const m = new Mixer(0, 1500);
  m.push("a", pcm(Array(16).fill(5)), 0);
  assert.equal(m.tick(1000).ended, false);
  const done = m.tick(1600);
  assert.equal(done.ended, true);
  assert.deepEqual(m.tick(1700), { audio: null, ended: false }, "idle until someone speaks again");
  m.push("a", pcm([7]), 5000);
  assert.ok(m.tick(5040).audio, "wakes up on new speech, clock restarted");
  assert.equal(m.tick(5040 + 0).audio, null);
});

test("the floor: one voice at a time, kept until a pause, then free for the next person", () => {
  const f = new Floor(1200);
  assert.deepEqual(f.offer("asha", 0, false), { send: true, tookFloor: true });
  assert.deepEqual(f.offer("ravi", 100, false), { send: false, tookFloor: false }, "Ravi talks over Asha: not sent");
  assert.deepEqual(f.offer("asha", 900, false), { send: true, tookFloor: false });
  assert.deepEqual(f.offer("ravi", 1800, false), { send: false, tookFloor: false }, "Asha paused only 0.9 s");
  assert.deepEqual(f.offer("ravi", 2200, false), { send: true, tookFloor: true }, "after 1.3 s of quiet the floor is free");
  assert.equal(f.speaker, "ravi");
});

test("while Nova answers, only the person who asked can interrupt", () => {
  const f = new Floor(1200);
  f.offer("asha", 0, false);
  assert.equal(f.offer("ravi", 5000, true).send, false, "long after Asha's question, Ravi still cannot cut the answer");
  assert.equal(f.offer("asha", 5100, true).send, true, "Asha can");
  assert.equal(f.offer("ravi", 9000, false).send, true, "once the answer is over and Asha is quiet, the floor is free");
});

test("the floor is freed when its holder leaves", () => {
  const f = new Floor(1200);
  f.offer("asha", 0, false);
  f.leave("asha");
  assert.equal(f.offer("ravi", 10, false).tookFloor, true);
});

test("a speaker who leaves stops being mixed", () => {
  const m = new Mixer(0);
  m.push("a", pcm(Array(100).fill(9)), 0);
  m.remove("a");
  assert.ok(samples(m.tick(5).audio!).every((v) => v === 0));
});

// ---------- the Live agent, against a fake Gemini ----------

class FakeGemini {
  sessions: { config: any; callbacks: LiveCallbacks; sent: any[]; toolResponses: any[]; client: any[]; closed: boolean }[] = [];
  connect = async (_model: string, config: any, callbacks: LiveCallbacks): Promise<LiveSessionLike> => {
    const s = { config, callbacks, sent: [] as any[], toolResponses: [] as any[], client: [] as any[], closed: false };
    this.sessions.push(s);
    return {
      sendRealtimeInput: (p) => void s.sent.push(p),
      sendToolResponse: (p) => void s.toolResponses.push(p),
      sendClientContent: (p) => void s.client.push(p),
      // Like a real WebSocket: closing fires onclose.
      close: () => {
        if (s.closed) return;
        s.closed = true;
        queueMicrotask(() => callbacks.onclose({ code: 1000, reason: "" }));
      },
    };
  };
  get last() {
    return this.sessions.at(-1)!;
  }
  say(message: object) {
    this.last.callbacks.onmessage(message as LiveServerMessage);
  }
}

function agentWith(
  ask: (q: string) => Promise<string> = async () => "[Alert] firing. [Signal 1] workers at zero.",
  clock: { t: number } = { t: 1_000_000 },
) {
  const gemini = new FakeGemini();
  const got = { audio: [] as Buffer[], interrupted: 0, speechEnd: 0, turns: [] as Turn[], asked: [] as string[], lost: [] as string[] };
  const events: LiveEvents = {
    onAudio: (b) => void got.audio.push(b),
    onInterrupted: () => void got.interrupted++,
    onSpeechEnd: () => void got.speechEnd++,
    onTurn: (t) => void got.turns.push(t),
    onLost: (r) => void got.lost.push(r),
  };
  const agent = new LiveAgent(
    { project: "p", location: "us-central1", model: "gemini-3.8-live", voiceName: "Kore" },
    { ask: async (q) => (got.asked.push(q), ask(q)) },
    events,
    () => {},
    gemini.connect,
    { now: () => clock.t },
  );
  return { agent, gemini, got, clock };
}

/** One exchange as Gemini sends it: transcript of the room, tool call, (turn ends), answer. */
async function exchange(gemini: FakeGemini, heard: string, said: string) {
  gemini.say({ serverContent: { inputTranscription: { text: heard } } });
  gemini.say({ toolCall: { functionCalls: [{ id: "c", name: "get_incident_status", args: { question: heard } }] } });
  await tick();
  gemini.say({ serverContent: { turnComplete: true } }); // Gemini ends a turn after the tool call
  gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcm([9]).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
  gemini.say({ serverContent: { outputTranscription: { text: said } } });
  gemini.say({ serverContent: { turnComplete: true } });
}

const tick = () => new Promise((r) => setImmediate(r));

test("the session is set up for voice: audio out, both transcripts, proactive audio, the tool, resumable", () => {
  const c = liveConfig({ project: "p", location: "l", model: "m", voiceName: "Kore" });
  assert.deepEqual(c.responseModalities, ["AUDIO"]);
  assert.deepEqual(c.proactivity, { proactiveAudio: true });
  assert.ok(c.inputAudioTranscription && c.outputAudioTranscription);
  assert.match(String(c.systemInstruction), /Speak only when someone addresses you/);
  assert.match(String(c.systemInstruction), /Never guess a cause/);
  assert.equal((c.tools as any)[0].functionDeclarations[0].name, "get_incident_status");
  assert.deepEqual(c.sessionResumption, {});
  assert.deepEqual(liveConfig({ project: "p", location: "l", model: "m", voiceName: "Kore" }, "h1").sessionResumption, { handle: "h1" });
});

test("room audio is sent as 16 kHz PCM, and a pause is signalled", async () => {
  const { agent, gemini } = agentWith();
  await agent.start();
  agent.sendAudio(pcm([1, 2]));
  agent.endAudio();
  assert.deepEqual(gemini.last.sent, [
    { audio: { data: pcm([1, 2]).toString("base64"), mimeType: "audio/pcm;rate=16000" } },
    { audioStreamEnd: true },
  ]);
});

test("a question: the tool is answered from Nova, the reply is played, and the exchange is posted with sources", async () => {
  const { agent, gemini, got } = agentWith();
  await agent.start();
  gemini.say({ serverContent: { inputTranscription: { text: "Nova, is it the " } } });
  gemini.say({ serverContent: { inputTranscription: { text: "workers?" } } });
  gemini.say({ toolCall: { functionCalls: [{ id: "c1", name: "get_incident_status", args: { question: "is it the workers?" } }] } });
  await tick();
  assert.deepEqual(got.asked, ["is it the workers?"]);
  assert.deepEqual(gemini.last.toolResponses, [
    { functionResponses: [{ id: "c1", name: "get_incident_status", response: { output: "[Alert] firing. [Signal 1] workers at zero." } }] },
  ]);

  gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcm([5, 6]).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
  gemini.say({ serverContent: { outputTranscription: { text: "Workers stopped eight minutes ago." } } });
  gemini.say({ serverContent: { turnComplete: true } });

  assert.deepEqual(samples(got.audio[0]!), [5, 6]);
  assert.equal(got.speechEnd, 1);
  assert.deepEqual(got.turns, [
    { heard: "Nova, is it the workers?", said: "Workers stopped eight minutes ago.", sources: ["[Alert]", "[Signal 1]"], interrupted: false },
  ]);
});

test("the question survives Gemini ending a turn after the tool call (the probe's bug)", async () => {
  const { agent, gemini, got } = agentWith();
  await agent.start();
  await exchange(gemini, "Nova, what's happening with checkout?", "Workers stopped.");
  assert.equal(got.turns.length, 1);
  assert.equal(got.turns[0]!.heard, "Nova, what's happening with checkout?");
  assert.deepEqual(got.turns[0]!.sources, ["[Alert]", "[Signal 1]"]);
});

test("engineers talking to each other: Gemini's reply is muted, never played or posted", async () => {
  const { agent, gemini, got } = agentWith();
  await agent.start();
  await exchange(gemini, "Did you already restart the workers, or should I do it?", "I do not have information on any restarts.");
  assert.equal(got.audio.length, 0, "nothing played");
  assert.equal(got.turns.length, 0, "nothing posted");
  assert.equal(got.speechEnd, 0);
});

test("the name as speech recognition mishears it still counts", async () => {
  for (const heard of ["Your shot. What's happening with checkout?", "ear shot, status?", "NOVA status"]) {
    const { agent, gemini, got } = agentWith();
    await agent.start();
    await exchange(gemini, heard, "Still firing.");
    assert.equal(got.turns.length, 1, heard);
    assert.equal(got.audio.length, 1, heard);
  }
});

test("the old name, Earshot, still works however speech recognition writes it, in English and Indian languages", () => {
  const yes = [
    "Earshot, what's happening?",
    "Your shot. What's happening with checkout?",
    "Dear shirt, can you sing a song?", // heard in production
    "ear-shot status",
    "ആർ‌ഷോട്ട്, എന്താ സംഭവിക്കുന്നതെന്ന് ഒന്ന് പറയാമോ?", // Malayalam, with the joiner Gemini emitted
    "ഇയർഷോട്ട് എന്താണ് പ്രശ്നം",
    "ईयरशॉट, क्या हो रहा है?",
    "इयर शॉट चेकआउट में क्या हुआ",
    "இயர்ஷாட், என்ன நடக்கிறது?",
    "ఇయర్‌షాట్ ఏమైంది",
    "ಇಯರ್‌ಶಾಟ್ ಏನಾಯಿತು",
    "Ears hot ayyayi.", // heard in production
  ];
  for (const t of yes) assert.equal(saysNova(t), true, t);
  const no = [
    "Did you already restart the workers, or should I do it?",
    "the order queue is growing",
    "എന്താ സംഭവിക്കുന്നത്?", // Malayalam with no name
    "क्या हो रहा है?",
    "shot in the dark",
    "Hey Harsha, can you check the logs?", // a teammate's name, not a mishearing we accept
    "it's hot in here",
    "Supernova deploy finished", // the word inside another word
  ];
  for (const t of no) assert.equal(saysNova(t), false, t);
});

test("Nova is the call word, in English and Indian languages", () => {
  const yes = [
    "Nova, what's happening with checkout?",
    "Hey nova, status?",
    "okay Nova walk me through the runbook",
    "നോവ, എന്താ സംഭവിക്കുന്നത്?", // Malayalam
    "നോവാ, ചെക്ക്ഔട്ട് എന്തായി",
    "नोवा, क्या हो रहा है?", // Hindi
    "நோவா, என்ன நடக்கிறது?", // Tamil
    "నోవా ఏమైంది", // Telugu
    "ನೋವಾ ಏನಾಯಿತು", // Kannada
  ];
  for (const t of yes) assert.equal(saysNova(t), true, t);
  const no = ["innovation sprint", "Casanova", "എനിക്ക് നോവ് ഉണ്ട്" /* Malayalam: "I have pain" */];
  for (const t of no) assert.equal(saysNova(t), false, t);
});

test("a follow-up soon after an answer needs no name; much later it does", async () => {
  const { agent, gemini, got, clock } = agentWith();
  await agent.start();
  agent.noteSpeaker("asha");
  await exchange(gemini, "Nova, is it the workers?", "Workers stopped eight minutes ago.");
  clock.t += 10_000;
  await exchange(gemini, "And what about payments?", "Payments latency is steady.");
  assert.equal(got.turns.length, 2, "follow-up within 30 s is answered");
  clock.t += 60_000;
  await exchange(gemini, "Okay, I'll restart them.", "Understood.");
  assert.equal(got.turns.length, 2, "a minute later, talk without the name is not for Nova");
});

test("a follow-up without the name counts only from the person Nova just answered", async () => {
  const { agent, gemini, got, clock } = agentWith();
  await agent.start();
  agent.noteSpeaker("asha");
  await exchange(gemini, "Nova, is it the workers?", "Workers stopped eight minutes ago.");
  assert.equal(got.turns.length, 1);
  clock.t += 5_000;
  agent.noteSpeaker("ravi");
  await exchange(gemini, "Should I restart them now?", "Check payments latency first.");
  assert.equal(got.turns.length, 1, "Ravi did not address Nova and was not the one answered: muted");
  clock.t += 2_000;
  agent.noteSpeaker("asha");
  await exchange(gemini, "And what about payments?", "Payments latency is steady.");
  assert.equal(got.turns.length, 2, "Asha's follow-up is answered");
});

test("if the transcript of the question is late, the reply is held briefly, then played", async () => {
  const { agent, gemini, got } = agentWith();
  await agent.start();
  gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcm([1]).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
  assert.equal(got.audio.length, 0, "held");
  gemini.say({ serverContent: { inputTranscription: { text: "Nova, status?" } } });
  gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcm([2]).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
  assert.deepEqual(got.audio.map((b) => samples(b)[0]), [1, 2], "released in order once the name is heard");
});

test("with no transcript after waiting, a reply is muted unless Gemini's own question named Nova", async () => {
  // In production the transcript lagged the reply, and "play when unsure" answered colleagues.
  const { agent, gemini, got } = agentWith();
  await agent.start();
  gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcm([1]).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
  await new Promise((r) => setTimeout(r, 2_100));
  assert.equal(got.audio.length, 0, "unknown: muted");
  gemini.say({ serverContent: { turnComplete: true } });

  gemini.say({ toolCall: { functionCalls: [{ id: "c", name: "get_incident_status", args: { question: "Nova, is it the workers?" } }] } });
  await tick();
  gemini.say({ serverContent: { turnComplete: true } });
  gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcm([2]).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
  await new Promise((r) => setTimeout(r, 2_100));
  assert.equal(got.audio.length, 1, "named in Gemini's question: played");
});

test("colleagues talking after one answer are not taken for Nova (follow-ups do not chain)", async () => {
  const { agent, gemini, got, clock } = agentWith();
  await agent.start();
  agent.noteSpeaker("asha");
  await exchange(gemini, "Nova, is it the workers?", "Workers stopped.");
  clock.t += 8_000;
  await exchange(gemini, "And payments?", "Payments are steady.");
  assert.equal(got.turns.length, 2, "one follow-up is fine");
  clock.t += 8_000;
  await exchange(gemini, "Did it start because it rained yesterday?", "No.");
  assert.equal(got.turns.length, 2, "the follow-up's answer did not open another window");
});

test("barge-in: playback is told to stop, and the cut-off answer is posted as interrupted", async () => {
  const { agent, gemini, got } = agentWith();
  await agent.start();
  gemini.say({ serverContent: { inputTranscription: { text: "Nova, what's the queue doing?" } } });
  gemini.say({ serverContent: { outputTranscription: { text: "The queue is growing and" } } });
  gemini.say({ serverContent: { interrupted: true } });
  assert.equal(got.interrupted, 1);
  assert.equal(got.turns[0]!.interrupted, true);
  assert.equal(got.turns[0]!.said, "The queue is growing and");
});

test("the room talking among themselves (nothing said back) is not posted, and does not leak into the next turn", async () => {
  const { agent, gemini, got } = agentWith();
  await agent.start();
  gemini.say({ serverContent: { inputTranscription: { text: "did you restart it?" } } });
  gemini.say({ serverContent: { turnComplete: true } });
  assert.equal(got.turns.length, 0);
  gemini.say({ serverContent: { inputTranscription: { text: "Nova, status?" } } });
  gemini.say({ serverContent: { outputTranscription: { text: "Still firing." } } });
  gemini.say({ serverContent: { turnComplete: true } });
  assert.equal(got.turns[0]!.heard, "Nova, status?");
});

test("a failing tool tells Gemini so instead of hanging", async () => {
  const { agent, gemini } = agentWith(async () => {
    throw new Error("prometheus down");
  });
  await agent.start();
  gemini.say({ toolCall: { functionCalls: [{ id: "c1", name: "get_incident_status", args: { question: "q" } }] } });
  await tick();
  assert.deepEqual(gemini.last.toolResponses[0].functionResponses[0].response, { error: "prometheus down" });
});

test("a dropped connection resumes the same conversation with the latest handle", async () => {
  const { agent, gemini } = agentWith();
  await agent.start();
  gemini.say({ sessionResumptionUpdate: { resumable: true, newHandle: "h-42" } });
  gemini.last.callbacks.onclose({ code: 1011, reason: "server restart" });
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal(gemini.sessions.length, 2);
  assert.deepEqual(gemini.last.config.sessionResumption, { handle: "h-42" });
  agent.stop();
});

test("goAway: a fresh connection is opened before the old one is closed", async () => {
  const { agent, gemini } = agentWith();
  await agent.start();
  gemini.say({ sessionResumptionUpdate: { resumable: true, newHandle: "h-7" } });
  const first = gemini.last;
  gemini.say({ goAway: { timeLeft: "60s" } });
  await tick();
  await tick();
  assert.equal(gemini.sessions.length, 2);
  assert.deepEqual(gemini.last.config.sessionResumption, { handle: "h-7" });
  assert.equal(first.closed, true);

  // The old connection's close must not tear down the new one or start a third.
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(gemini.sessions.length, 2);
  agent.sendAudio(pcm([3]));
  assert.equal(gemini.last.sent.length, 1, "audio goes to the new connection");
  assert.equal(first.sent.length, 0);
  agent.stop();
});

test("after repeated failures it gives up and says so, instead of going deaf silently", async () => {
  const gemini = new FakeGemini();
  let attempts = 0;
  const lost: string[] = [];
  const agent = new LiveAgent(
    { project: "p", location: "l", model: "m", voiceName: "Kore" },
    { ask: async () => "" },
    { onAudio() {}, onInterrupted() {}, onSpeechEnd() {}, onTurn() {}, onLost: (r) => void lost.push(r) },
    () => {},
    async (model, config, callbacks) => {
      attempts++;
      if (attempts > 1) throw new Error("Permission denied");
      return gemini.connect(model, config, callbacks);
    },
  );
  await agent.start();
  // Speed the retries up: they back off for seconds in real life.
  const realSetTimeout = globalThis.setTimeout;
  (globalThis as any).setTimeout = (fn: () => void) => realSetTimeout(fn, 1);
  try {
    gemini.last.callbacks.onclose({ code: 1011, reason: "boom" });
    await new Promise((r) => realSetTimeout(r, 100));
  } finally {
    (globalThis as any).setTimeout = realSetTimeout;
  }
  assert.equal(lost.length, 1);
  assert.match(lost[0]!, /Permission denied/);
  assert.ok(attempts <= 7, `tried ${attempts} times`);
});

test("stop closes the session and does not reconnect", async () => {
  const { agent, gemini } = agentWith();
  await agent.start();
  agent.stop();
  gemini.last.callbacks.onclose({ code: 1000, reason: "" });
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal(gemini.sessions.length, 1);
});

test("on joining, Nova greets in Gemini's own voice: played, but not recorded and no follow-up window", async () => {
  const { agent, gemini, got, clock } = agentWith();
  await agent.start();
  agent.greet();
  assert.equal(gemini.last.client.length, 1);
  assert.match(gemini.last.client[0].turns[0].parts[0].text, /you are Nova/);
  assert.equal(gemini.last.client[0].turnComplete, true);
  gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcm([7]).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
  gemini.say({ serverContent: { outputTranscription: { text: "Hi, I'm Nova. Say Nova when you need me." } } });
  gemini.say({ serverContent: { turnComplete: true } });
  assert.equal(got.audio.length, 1, "the greeting is heard");
  assert.equal(got.turns.length, 0, "it is not an exchange to record");
  // No follow-up window: unaddressed talk right after the greeting stays muted.
  clock.t += 1000;
  await exchange(gemini, "did you restart the workers?", "Workers stopped.");
  assert.equal(got.turns.length, 0);
});

test("the name counts when Gemini's own question has it, even if the transcript misheard it", async () => {
  const { agent, gemini, got } = agentWith();
  await agent.start();
  gemini.say({ serverContent: { inputTranscription: { text: "No va a, am I audible?" } } }); // as heard in production
  gemini.say({ toolCall: { functionCalls: [{ id: "c", name: "get_incident_status", args: { question: "Nova am I audible?" } }] } });
  await tick();
  gemini.say({ serverContent: { turnComplete: true } });
  gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcm([9]).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
  gemini.say({ serverContent: { outputTranscription: { text: "Yes, I can hear you." } } });
  gemini.say({ serverContent: { turnComplete: true } });
  assert.equal(got.turns.length, 1);
  assert.equal(got.audio.length, 1);
});

test("the transcriber gets language hints and the call word, so Nova is not heard as Spanish", () => {
  const c = liveConfig({ project: "p", location: "l", model: "m", voiceName: "Kore" });
  assert.ok((c.inputAudioTranscription as any).languageCodes.includes("en-IN"));
  assert.equal((c.inputAudioTranscription as any).customVocabulary[0], "Nova");
  assert.match(String(c.systemInstruction), /^You are Nova/);
});

test("the greeting still plays if someone talks while it is being made, and the window closes after 30 s", async () => {
  const { agent, gemini, got, clock } = agentWith();
  await agent.start();
  agent.greet();
  gemini.say({ serverContent: { inputTranscription: { text: "hello hello, can you hear me" } } }); // as in production
  gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcm([7]).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
  gemini.say({ serverContent: { outputTranscription: { text: "Hi everyone, I'm Nova." } } });
  gemini.say({ serverContent: { turnComplete: true } });
  assert.equal(got.audio.length, 1, "not muted");
  assert.equal(got.turns.length, 0);

  // A greeting Gemini never answered does not wave later talk through.
  agent.greet();
  clock.t += 31_000;
  await exchange(gemini, "did you restart the workers?", "Workers stopped.");
  assert.equal(got.audio.length, 1, "unaddressed talk after the window is muted again");
});

test("share_in_chat posts only for talk addressed to Nova, and returns what to say", async () => {
  const gemini = new FakeGemini();
  const shared: string[] = [];
  const agent = new LiveAgent(
    { project: "p", location: "l", model: "m", voiceName: "Kore" },
    { ask: async () => "[Alert] firing.", share: async (what, question) => (shared.push(`${what}:${question}`), "Posted the links.") },
    { onAudio: () => {}, onInterrupted: () => {}, onSpeechEnd: () => {}, onTurn: () => {}, onLost: () => {} },
    () => {},
    gemini.connect,
    { now: () => clock.t },
  );
  const clock = { t: 1_000_000 };
  await agent.start();
  gemini.say({ serverContent: { inputTranscription: { text: "Nova, send me the grafana link" } } });
  gemini.say({ toolCall: { functionCalls: [{ id: "s1", name: "share_in_chat", args: { what: "links", question: "the grafana link" } }] } });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(shared, ["links:the grafana link"]);
  assert.equal(gemini.last.toolResponses[0].functionResponses[0].response.shared, true);

  gemini.say({ serverContent: { turnComplete: true } });
  gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcm([9]).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
  gemini.say({ serverContent: { outputTranscription: { text: "Posted the links in the chat." } } });
  gemini.say({ serverContent: { turnComplete: true } });
  clock.t += 30_000; // past the follow-up window
  gemini.say({ serverContent: { inputTranscription: { text: "can you send me that link later" } } }); // to a teammate
  gemini.say({ toolCall: { functionCalls: [{ id: "s2", name: "share_in_chat", args: { what: "links", question: "that link" } }] } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(shared.length, 1, "nothing posted for talk not addressed to Nova");
  assert.equal(gemini.last.toolResponses[1].functionResponses[0].response.shared, false);
});

test("Gemini's silence marker is not a reply: nothing is posted for '<no speech detected>'", async () => {
  const { agent, gemini, got } = agentWith();
  await agent.start();
  gemini.say({ serverContent: { inputTranscription: { text: "Hi, Nova." } } });
  gemini.say({ serverContent: { outputTranscription: { text: "<no speech detected>" } } });
  gemini.say({ serverContent: { turnComplete: true } });
  assert.equal(got.turns.length, 0);
});

test("the instruction says to answer whenever named, even a greeting", () => {
  const c = liveConfig({ project: "p", location: "l", model: "m", voiceName: "Kore" });
  assert.match(String(c.systemInstruction), /Never stay silent when you are named/);
});

function agentWithAddressee(verdict: (text: string) => boolean | Error, clock = { t: 1_000_000 }) {
  const gemini = new FakeGemini();
  const got = { audio: [] as Buffer[], speechEnd: 0, turns: [] as Turn[], asked: [] as { last: string; recent: string[]; people: number }[] };
  const agent = new LiveAgent(
    { project: "p", location: "l", model: "m", voiceName: "Kore" },
    { ask: async () => "[Alert] firing." },
    { onAudio: (b) => void got.audio.push(b), onInterrupted: () => {}, onSpeechEnd: () => void got.speechEnd++, onTurn: (t) => void got.turns.push(t), onLost: () => {} },
    () => {},
    gemini.connect,
    {
      now: () => clock.t,
      addressee: {
        saidToNova: async (input) => {
          got.asked.push({ last: `${input.last.who}: ${input.last.text}`, recent: input.recent.map((l) => `${l.who}: ${l.text}`), people: input.people });
          const v = verdict(input.last.text);
          if (v instanceof Error) throw v;
          return v;
        },
      },
    },
  );
  return { agent, gemini, got, clock };
}

test("without the name, the addressee check decides: a question to Nova is answered, colleagues' talk is not", async () => {
  const { agent, gemini, got } = agentWithAddressee((t) => /what's happening/i.test(t));
  await agent.start();
  agent.noteRoomSize(2);
  agent.noteSpeaker("asha");
  await exchange(gemini, "What's happening with checkout?", "Checkout timeouts, workers at zero.");
  await tick();
  assert.equal(got.turns.length, 1, "said to Nova, no name needed");
  assert.equal(got.audio.length, 1);
  agent.noteSpeaker("ravi");
  await exchange(gemini, "Did you restart the workers?", "Not yet.");
  await tick();
  assert.equal(got.turns.length, 1, "Ravi asking Asha: muted");
  assert.equal(got.asked[0]!.people, 2);
  assert.deepEqual(got.asked[1]!.recent, ["A: What's happening with checkout?", "Nova: Checkout timeouts, workers at zero."], "the check sees the conversation so far");
  assert.equal(got.asked[1]!.last, "B: Did you restart the workers?");
});

test("the name still passes at once, without asking the check", async () => {
  const { agent, gemini, got } = agentWithAddressee(() => false);
  await agent.start();
  agent.noteSpeaker("asha");
  await exchange(gemini, "Nova, is it the workers?", "Workers stopped.");
  assert.equal(got.turns.length, 1);
  assert.equal(got.asked.length, 0);
});

test("if the check fails, the strict rules apply: no name, no answer", async () => {
  const { agent, gemini, got } = agentWithAddressee(() => new Error("timeout"));
  await agent.start();
  agent.noteSpeaker("asha");
  await exchange(gemini, "What's happening with checkout?", "Checkout timeouts.");
  await tick();
  assert.equal(got.turns.length, 0);
  assert.equal(got.audio.length, 0);
});

test("a reply that finished while waiting for the verdict is played and then closed", async () => {
  let release!: (v: boolean) => void;
  const gemini = new FakeGemini();
  const got = { audio: 0, speechEnd: 0, turns: 0 };
  const agent = new LiveAgent(
    { project: "p", location: "l", model: "m", voiceName: "Kore" },
    { ask: async () => "x" },
    { onAudio: () => void got.audio++, onInterrupted: () => {}, onSpeechEnd: () => void got.speechEnd++, onTurn: () => void got.turns++, onLost: () => {} },
    () => {},
    gemini.connect,
    { addressee: { saidToNova: () => new Promise((r) => (release = r)) } },
  );
  await agent.start();
  agent.noteSpeaker("asha");
  gemini.say({ serverContent: { inputTranscription: { text: "is the database okay?" } } });
  gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcm([1]).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
  gemini.say({ serverContent: { outputTranscription: { text: "The database pool is normal." } } });
  gemini.say({ serverContent: { turnComplete: true } });
  assert.equal(got.audio, 0, "held while the check runs");
  release(true);
  await tick();
  await tick();
  assert.equal(got.audio, 1, "played once the verdict is in");
  assert.ok(got.speechEnd >= 1, "and the reply is closed");
  assert.equal(got.turns, 1, "and recorded");
});

test("a code fix is never started on the first ask: Nova asks, and starts only on the same person's yes", async () => {
  const gemini = new FakeGemini();
  const started: string[] = [];
  const clock = { t: 1_000_000 };
  const agent = new LiveAgent(
    { project: "p", location: "l", model: "m", voiceName: "Kore" },
    { ask: async () => "[Alert] firing.", proposeFix: async (request) => (started.push(request), "Started.") },
    { onAudio: () => {}, onInterrupted: () => {}, onSpeechEnd: () => {}, onTurn: () => {}, onLost: () => {} },
    () => {},
    gemini.connect,
    { now: () => clock.t },
  );
  await agent.start();
  const response = (i: number) => gemini.last.toolResponses[i].functionResponses[0].response;
  const turn = async (heard: string, id: string) => {
    agent.noteSpeaker("asha");
    gemini.say({ serverContent: { inputTranscription: { text: heard } } });
    gemini.say({ toolCall: { functionCalls: [{ id, name: "propose_code_fix", args: { request: "the pricing crash" } }] } });
    await new Promise((r) => setTimeout(r, 20));
    gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcm([9]).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
    gemini.say({ serverContent: { outputTranscription: { text: "Okay." } } });
    gemini.say({ serverContent: { turnComplete: true } });
  };
  await turn("Nova, why did this happen and fix it", "f1");
  assert.equal(started.length, 0, "the first call only asks");
  assert.equal(response(0).needs_confirmation, true);
  await turn("Nova, no, not now", "f2");
  assert.equal(started.length, 0, "a no starts nothing");
  await turn("Nova, write a fix for the pricing crash", "f3");
  assert.equal(started.length, 0, "after a no, it asks again");
  await turn("Nova, yes go ahead", "f4");
  assert.deepEqual(started, ["the pricing crash"]);
  assert.equal(response(3).started, true);
});

test("asked for details, Nova answers aloud; the chat is extra, not instead", () => {
  const c = String(liveConfig({ project: "p", location: "l", model: "m", voiceName: "Kore" }).systemInstruction);
  assert.match(c, /details, what happened or why: call get_incident_status and SAY the answer/);
  assert.match(c, /Never answer a question only with "check the chat"/);
});
