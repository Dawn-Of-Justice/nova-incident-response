import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { LiveServerMessage } from "@google/genai";
import { createCorpus, currentRunbook, parseMetadata, type CorpusDoc } from "../src/agent/corpus.ts";
import { parseRunbook, WALKTHROUGH_IDLE_MS } from "../src/agent/runbook.ts";
import { IncidentStore } from "../src/intake/store.ts";
import { parseGrafanaPayload } from "../src/intake/grafana.ts";
import { applyPayload } from "../src/intake/intake.ts";
import { createPipeline, type RunbookReply } from "../src/pipeline.ts";
import { isWalkControl, LiveAgent, liveConfig, type LiveCallbacks, type LiveEvents, type LiveSessionLike, type Turn } from "../src/voice/live.ts";
import { fixtureJson } from "./helpers.ts";

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");
// The real v3 document and the real metadata.jsonl, copied from the corpus bucket.
const V3 = fixture("rb-checkout-timeouts-v3.html");
const METADATA = fixture("corpus-metadata.jsonl");

// ---------- step parsing, on the real document ----------

test("the real v3 runbook becomes seven steps: four checks, three mitigations", () => {
  const rb = parseRunbook(V3);
  assert.equal(rb.title, "Runbook: checkout timeouts (v3)");
  assert.equal(rb.status, "current");
  assert.equal(rb.runbookId, "rb-checkout-timeouts");
  assert.equal(rb.version, 3);
  assert.equal(rb.steps.length, 7, "the nested bullets belong to their step, and Escalation is not a step");
  assert.deepEqual(rb.steps.map((s) => s.n), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(
    rb.steps.map((s) => s.section),
    [...Array(4).fill("First checks (in this order)"), ...Array(3).fill("Mitigations")],
  );
  assert.match(rb.steps[0]!.text, /^Queue depth and worker throughput/);
  assert.match(rb.steps[0]!.text, /workers are not taking work/, "the nested bullets are read with their step");
  assert.match(rb.steps[1]!.text, /Do not restart the workers/);
  assert.doesNotMatch(rb.steps.map((s) => s.text).join(" "), /Escalation|Priya, then Arjun|Change note/);
});

test("the steps marked data-human-check are the pauses, and say what to check", () => {
  const rb = parseRunbook(V3);
  assert.deepEqual(rb.steps.filter((s) => s.humanCheck).map((s) => s.n), [5, 7], "restart, and cancelling the query");
  assert.match(rb.steps[6]!.check!, /cancels it; agree in the incidents channel which query first/);
  const restart = rb.steps[4]!;
  assert.match(restart.text, /^Restart the order workers — only when workers process 0 jobs and payments latency is normal\./);
  assert.match(restart.text, /docker compose restart order-workers/);
  assert.equal(restart.check, "Confirm with a second person in the incidents channel before restarting.");
  assert.doesNotMatch(restart.text, /⚠/, "the sign is not read out");
});

test("an <ol class=\"options\"> is a list of alternatives, numbered among themselves", () => {
  const rb = parseRunbook(V3);
  assert.deepEqual(rb.steps.slice(0, 4).map((s) => s.option ?? null), [null, null, null, null], "the first checks are in order");
  assert.deepEqual(rb.steps.slice(4).map((s) => s.option), [{ index: 1, of: 3 }, { index: 2, of: 3 }, { index: 3, of: 3 }]);
  const one = parseRunbook("<h2>Fixes</h2><ol><li>Always do this.</li><li data-conditional>Only if slow.</li><li data-conditional>Only if full.</li></ol>");
  assert.deepEqual(one.steps.map((s) => s.option ?? null), [null, { index: 1, of: 2 }, { index: 2, of: 2 }], "data-conditional marks single items");
});

test("steps are fit to be heard: no markup, symbols or underscores, units and names spoken", () => {
  const rb = parseRunbook(V3);
  const all = rb.steps.map((s) => s.text).join("\n");
  assert.doesNotMatch(all, /[<>&_*`→#]|&quot;|&amp;/);
  assert.match(rb.steps[2]!.text, /^Database pool \(db pool in use over db pool size\)\. Above 0\.9, so see inc-2026-011/);
  assert.match(rb.steps[1]!.text, /Above 3 seconds, so the provider is slow/);
  assert.match(rb.steps[3]!.text, /checkout A P I/);
});

test("markup the document may grow: explicit marks, CRLF, steps with no sections", () => {
  const html = `<h2>Do it</h2>\r\n<ol>\r\n<li data-human-check="true">Page the DBA.</li>\r\n<li class="step human-check">Wait for her.</li>\r\n<li>Plain <ul><li>sub</li></ul></li>\r\n</ol>\r\n<ul><li>not a step</li></ul>`;
  const rb = parseRunbook(html);
  assert.deepEqual(rb.steps.map((s) => [s.n, s.humanCheck, s.section]), [[1, true, "Do it"], [2, true, "Do it"], [3, false, "Do it"]]);
  assert.equal(parseRunbook("<p>no lists here</p>").steps.length, 0);
});

// ---------- which runbook, and the corpus ----------

test("only the version whose status is current is ever walked", () => {
  const index = parseMetadata(METADATA);
  const found = currentRunbook(index, "rb-checkout-timeouts");
  assert.equal("doc" in found && found.doc.id, "rb-checkout-timeouts-v3");
  assert.deepEqual(currentRunbook(index, "rb-no-such-thing"), { missing: "none" });
  const onlyOld = parseMetadata(
    `{"id":"rb-x-v2","structData":{"doc_type":"runbook","runbook_id":"rb-x","version":2,"status":"superseded","title":"x"}}`,
  );
  assert.deepEqual(currentRunbook(onlyOld, "rb-x"), { missing: "superseded-only" });
});

test("the corpus reads a document from the uri in the metadata, once, and never fetches a superseded one unasked", async () => {
  const asked: string[] = [];
  const corpus = createCorpus("hackathon-510415-tinkercart-corpus", {
    token: async () => "t",
    now: () => 0,
    fetch: (async (url: string) => {
      asked.push(decodeURIComponent(String(url).split("/o/")[1]!.split("?")[0]!));
      return new Response(String(url).includes("metadata") ? METADATA : V3, { status: 200 });
    }) as unknown as typeof fetch,
  });
  const found = currentRunbook(await corpus.index(), "rb-checkout-timeouts") as { doc: CorpusDoc };
  assert.equal(found.doc.uri, "gs://hackathon-510415-tinkercart-corpus/corpus/runbooks/rb-checkout-timeouts-v3.html");
  assert.equal(await corpus.document(found.doc), V3);
  await corpus.document(found.doc);
  assert.deepEqual(asked, ["corpus/metadata.jsonl", "corpus/runbooks/rb-checkout-timeouts-v3.html"], "cached after the first read");
});

// ---------- the pipeline: a walkthrough over an open incident ----------

function walkSetup(opts: { html?: string; metadata?: string } = {}) {
  const store = new IncidentStore(":memory:");
  const clock = { t: Date.parse("2026-12-05T17:30:00Z") };
  const corpus = {
    index: async () => parseMetadata(opts.metadata ?? METADATA),
    document: async (_doc: CorpusDoc) => opts.html ?? V3,
  };
  const pipeline = createPipeline({
    store,
    prometheus: {} as never,
    delivery: { post: async () => "m", edit: async () => {}, postInThread: async () => {} },
    log: () => {},
    now: () => new Date(clock.t),
    corpus,
  });
  const open = () => applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json")), new Date(clock.t));
  const resolve = () => applyPayload(store, parseGrafanaPayload(fixtureJson("alert-resolved.json")), new Date(clock.t));
  return { store, clock, pipeline, open, resolve };
}

test("a walkthrough reads step n of N, in order, and pauses at the human check", async () => {
  const { pipeline, open } = walkSetup();
  open();
  const start = await pipeline.runbook("start", "voice", { voice: true });
  assert.equal(start.active, true);
  assert.equal(start.source, "rb-checkout-timeouts-v3");
  assert.equal(start.voice.step, 1);
  assert.equal(start.voice.of, 7);
  assert.equal(start.voice.new_section, true);
  assert.deepEqual(start.voice.steps_by_section, ["First checks (in this order): 4", "Mitigations: 3"]);
  assert.equal(start.voice.source, "[rb-checkout-timeouts-v3]");

  const stepOf = async (a: "next" | "repeat" | "back") => (await pipeline.runbook(a, "voice", { voice: true })).voice;
  assert.equal((await stepOf("next")).step, 2);
  assert.equal((await stepOf("repeat")).step, 2);
  assert.equal((await stepOf("back")).step, 1);
  const back = await pipeline.runbook("back", "voice", { voice: true });
  assert.equal(back.voice.step, 1);
  assert.match(String(back.voice.note), /first step/);
  for (let n = 2; n <= 4; n++) await stepOf("next");
  const mitigations = await pipeline.runbook("next", "voice", { voice: true });
  assert.equal(mitigations.voice.step, 5);
  assert.equal(mitigations.voice.new_section, true);
  assert.equal(mitigations.voice.section, "Mitigations");
  assert.equal(mitigations.voice.needs_human_check, true);
  assert.match(String(mitigations.voice.human_check), /second person/);
  assert.match(mitigations.text, /Needs a human check: Confirm with a second person/);
  assert.equal((await pipeline.runbook("next", "voice", { voice: true })).voice.needs_human_check, false);
  await stepOf("next");
  const last = await pipeline.runbook("next", "voice", { voice: true });
  assert.equal(last.voice.step, 7);
  assert.match(String(last.voice.note), /last step/);

  const done = await pipeline.runbook("done", "voice", { voice: true });
  assert.equal(done.active, false);
  assert.equal(done.voice.walkthrough, "ended");
  assert.equal((await pipeline.runbook("next", "voice", { voice: true })).voice.walkthrough, "not_running");
});

test("a walkthrough nobody touches for ten minutes ends by itself", async () => {
  const { pipeline, open, clock } = walkSetup();
  open();
  await pipeline.runbook("start", "voice", { voice: true });
  clock.t += WALKTHROUGH_IDLE_MS - 1000;
  assert.equal((await pipeline.runbook("next", "voice", { voice: true })).voice.step, 2, "still alive just under ten minutes, and touching it restarts the clock");
  clock.t += WALKTHROUGH_IDLE_MS + 1;
  const late = await pipeline.runbook("next", "voice", { voice: true });
  assert.equal(late.active, false);
  assert.equal(late.voice.reason, "idle");
});

test("a superseded runbook is refused, even if it is the only one", async () => {
  const onlyOld = METADATA.split("\n").filter((l) => !l.includes('"rb-checkout-timeouts-v3"')).join("\n");
  const { pipeline, open } = walkSetup({ metadata: onlyOld });
  open();
  const r = await pipeline.runbook("start", "voice", { voice: true });
  assert.equal(r.active, false);
  assert.match(r.text, /Only superseded versions .* and I will not walk through those/);
  assert.equal(r.source, undefined);
});

test("a document that calls itself superseded is not walked, whatever the metadata says", async () => {
  const { pipeline, open } = walkSetup({ html: V3.replace("<strong>Status:</strong> current", "<strong>Status:</strong> superseded") });
  open();
  const r = await pipeline.runbook("start", "voice", { voice: true });
  assert.equal(r.active, false);
  assert.match(r.text, /superseded, not current/);
});

test("no incident, no runbook connected, no steps: each says so", async () => {
  const none = walkSetup();
  assert.match((await none.pipeline.runbook("start", "voice")).text, /no open incident/i);
  none.open();
  assert.equal((await none.pipeline.runbook("next", "voice")).voice.walkthrough, "not_running");
  const empty = walkSetup({ html: "<p>nothing</p>" });
  empty.open();
  assert.match((await empty.pipeline.runbook("start", "voice")).text, /could not find any steps/);
  const store = new IncidentStore(":memory:");
  const bare = createPipeline({ store, prometheus: {} as never, delivery: { post: async () => "m", edit: async () => {}, postInThread: async () => {} }, log: () => {} });
  applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json")), new Date());
  assert.match((await bare.runbook("start", "voice")).text, /not connected/);
});

test("when the incident resolves the walkthrough is over", async () => {
  const { pipeline, open, resolve } = walkSetup();
  open();
  await pipeline.runbook("start", "voice", { voice: true });
  resolve();
  const after = await pipeline.runbook("next", "voice", { voice: true });
  assert.equal(after.active, false);
});

test("typed use is recorded against the incident with the runbook as its source; spoken use is left to recordVoiceTurn", async () => {
  const { pipeline, store, open } = walkSetup();
  const { incident } = open() as { incident: { id: number } };
  await pipeline.runbook("start", "voice", { voice: true });
  assert.equal(store.turns(incident.id).length, 0, "a spoken step is recorded when it reaches the room, not here");
  const typed: RunbookReply = await pipeline.runbook("next", "asha");
  const turns = store.turns(incident.id);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.kind, "typed");
  assert.deepEqual(turns[0]!.sources, ["[rb-checkout-timeouts-v3]"]);
  assert.equal(turns[0]!.said, typed.text);
  assert.match(turns[0]!.said, /step 2 of 7/);
});

// ---------- the name gate, with a walkthrough running ----------

test("only a whole utterance that is a control word counts", () => {
  for (const yes of ["Next.", "next step", "Okay, next", "yeah next please", "Repeat that", "say that again", "Go back", "back", "Done.", "I'm done", "that's done", "continue", "stop the walkthrough", "Previous step"]) {
    assert.equal(isWalkControl(yes), true, yes);
  }
  for (const no of [
    "next we should restart the workers",
    "did you do the next one",
    "I'm done with the queue check, restarting now",
    "back in five minutes",
    "restart the workers",
    "",
    "okay so what about payments",
    "repeat after me the payments latency is fine",
  ]) {
    assert.equal(isWalkControl(no), false, no);
  }
});

class FakeGemini {
  sessions: { config: any; callbacks: LiveCallbacks; toolResponses: any[] }[] = [];
  connect = async (_m: string, config: any, callbacks: LiveCallbacks): Promise<LiveSessionLike> => {
    const s = { config, callbacks, toolResponses: [] as any[] };
    this.sessions.push(s);
    return { sendRealtimeInput: () => {}, sendToolResponse: (p) => void s.toolResponses.push(p), close: () => {} };
  };
  get last() {
    return this.sessions.at(-1)!;
  }
  say(message: object) {
    this.last.callbacks.onmessage(message as LiveServerMessage);
  }
}
const tick = () => new Promise((r) => setImmediate(r));
const audio = Buffer.from([1, 0]).toString("base64");

/** A Live agent whose runbook tool is a tiny fake walk of three steps. */
function walkAgent() {
  const clock = { t: 1_000_000 };
  const gemini = new FakeGemini();
  const got = { audio: 0, turns: [] as Turn[], calls: [] as string[], pos: 0 };
  let active = false;
  const events: LiveEvents = { onAudio: () => void got.audio++, onInterrupted() {}, onSpeechEnd() {}, onTurn: (t) => void got.turns.push(t) };
  const agent = new LiveAgent(
    { project: "p", location: "l", model: "m", voiceName: "Kore" },
    {
      ask: async () => "[Alert] firing.",
      runbook: async (action) => {
        got.calls.push(action);
        if (action === "start") (got.pos = 1), (active = true);
        else if (action === "next") got.pos++;
        else if (action === "back") got.pos--;
        else if (action === "done") active = false;
        return { active, response: { step: got.pos, of: 3 }, source: "rb-checkout-timeouts-v3" };
      },
    },
    events,
    () => {},
    gemini.connect,
    { now: () => clock.t },
  );
  /** Someone speaks (the floor holder), Gemini calls the tool with `action`, then says `said`. */
  async function say(speaker: string, heard: string, action: string, said = "Step.") {
    agent.noteSpeaker(speaker);
    gemini.say({ serverContent: { inputTranscription: { text: heard } } });
    gemini.say({ toolCall: { functionCalls: [{ id: "c", name: "runbook_step", args: { action } }] } });
    await tick();
    gemini.say({ serverContent: { turnComplete: true } });
    gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: audio, mimeType: "audio/pcm;rate=24000" } }] } } });
    gemini.say({ serverContent: { outputTranscription: { text: said } } });
    gemini.say({ serverContent: { turnComplete: true } });
  }
  return { agent, gemini, got, clock, say };
}

test("the session offers runbook_step next to get_incident_status, and the instruction forbids inventing steps", () => {
  const c = liveConfig({ project: "p", location: "l", model: "m", voiceName: "Kore" });
  const decls = (c.tools as any)[0].functionDeclarations;
  assert.deepEqual(decls.map((d: any) => d.name), ["get_incident_status", "propose_code_fix", "raise_change_request", "share_in_chat", "runbook_step"]);
  assert.deepEqual(decls[4].parametersJsonSchema.properties.action.enum, ["start", "next", "repeat", "back", "done"]);
  assert.match(String(c.systemInstruction), /never invent, reorder, merge or skip steps/);
  assert.match(String(c.systemInstruction), /needs_human_check/);
});

test("the starter says next, repeat, back with no name; each step read is recorded with the runbook as its source", async () => {
  const { agent, got, say } = walkAgent();
  await agent.start();
  await say("asha", "Nova, walk me through the runbook", "start", "Step 1 of 3. Check the queue.");
  assert.equal(got.turns.length, 1);
  await say("asha", "Next.", "next", "Step 2 of 3. Check payments.");
  await say("asha", "Okay, repeat that", "repeat", "Step 2 of 3. Check payments.");
  await say("asha", "back", "back", "Step 1 of 3. Check the queue.");
  assert.deepEqual(got.calls, ["start", "next", "repeat", "back"]);
  assert.equal(got.turns.length, 4);
  assert.ok(got.turns.every((t) => t.sources.includes("[rb-checkout-timeouts-v3]")), "every step read cites the runbook");
  assert.equal(got.turns[1]!.heard, "Next.");
});

test("other speakers and other talk are muted, and a muted word never moves the cursor", async () => {
  const { agent, got, say, clock } = walkAgent();
  await agent.start();
  await say("asha", "Nova, walk me through the runbook", "start");
  clock.t += 60_000; // well past the 20 s follow-up window

  const audioBefore = got.audio;
  await say("ravi", "next", "next"); // someone else, no name
  await say("asha", "next we should restart the workers", "next"); // the owner, but a sentence
  await say("asha", "did you check the payments dashboard", "next"); // the owner, ordinary talk
  assert.deepEqual(got.calls, ["start"], "the tool was never run for them");
  assert.equal(got.audio, audioBefore, "and nothing was played");
  assert.equal(got.turns.length, 1, "nor posted");

  await say("asha", "next", "next");
  assert.deepEqual(got.calls, ["start", "next"]);
  assert.equal(got.pos, 2, "the first allowed next goes to step 2, not 4");

  await say("ravi", "Nova, next", "next"); // with the name anyone may
  assert.equal(got.pos, 3);
});

test("the owner's ordinary talk is not let through by the walkthrough (only control words are)", async () => {
  const { agent, gemini, got, say, clock } = walkAgent();
  await agent.start();
  await say("asha", "Nova, walk me through the runbook", "start");
  clock.t += 60_000;
  agent.noteSpeaker("asha");
  gemini.say({ serverContent: { inputTranscription: { text: "Can you sing me a song" } } });
  gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: audio, mimeType: "audio/pcm;rate=24000" } }] } } });
  gemini.say({ serverContent: { outputTranscription: { text: "La la la." } } });
  gemini.say({ serverContent: { turnComplete: true } });
  assert.equal(got.turns.length, 1, "muted like any talk without the name");
});

test("an idle walkthrough stops listening for bare control words after ten minutes", async () => {
  const { agent, got, say, clock } = walkAgent();
  await agent.start();
  await say("asha", "Nova, walk me through the runbook", "start");
  clock.t += WALKTHROUGH_IDLE_MS - 1000;
  await say("asha", "next", "next");
  assert.deepEqual(got.calls, ["start", "next"], "alive, and touching it renews it");
  clock.t += WALKTHROUGH_IDLE_MS + 1000;
  await say("asha", "next", "next");
  assert.deepEqual(got.calls, ["start", "next"], "ten idle minutes later a bare next is just talk");
  await say("asha", "Nova, next", "next");
  assert.deepEqual(got.calls, ["start", "next", "next"], "but the name still works");
});

test("done ends the walkthrough: a bare next after it needs the name again", async () => {
  const { agent, got, say, clock } = walkAgent();
  await agent.start();
  await say("asha", "Nova, walk me through the runbook", "start");
  await say("asha", "done", "done", "Walkthrough finished.");
  assert.equal(got.turns.length, 2);
  clock.t += 60_000;
  await say("asha", "next", "next");
  assert.deepEqual(got.calls, ["start", "done"]);
});

test("if the starter could not be identified, bare words open nothing", async () => {
  const { agent, gemini, got, clock } = walkAgent();
  await agent.start();
  // Nobody holds the floor (no noteSpeaker): the owner is unknown.
  gemini.say({ serverContent: { inputTranscription: { text: "Nova, walk me through the runbook" } } });
  gemini.say({ toolCall: { functionCalls: [{ id: "c", name: "runbook_step", args: { action: "start" } }] } });
  await tick();
  gemini.say({ serverContent: { turnComplete: true } });
  gemini.say({ serverContent: { outputTranscription: { text: "Step 1." } } });
  gemini.say({ serverContent: { turnComplete: true } });
  assert.deepEqual(got.calls, ["start"]);
  clock.t += 60_000;
  agent.noteSpeaker("asha");
  gemini.say({ serverContent: { inputTranscription: { text: "next" } } });
  gemini.say({ toolCall: { functionCalls: [{ id: "c2", name: "runbook_step", args: { action: "next" } }] } });
  await tick();
  assert.deepEqual(got.calls, ["start"]);
  assert.deepEqual(gemini.last.toolResponses.at(-1).functionResponses[0].response.walkthrough, "ignored");
});

test("the 20 second follow-up window may start a walkthrough but never moves the cursor", async () => {
  const { agent, gemini, got, say, clock } = walkAgent();
  await agent.start();
  // An ordinary answer first, so asha holds a follow-up window.
  agent.noteSpeaker("asha");
  gemini.say({ serverContent: { inputTranscription: { text: "Nova, status?" } } });
  gemini.say({ serverContent: { outputTranscription: { text: "Still firing." } } });
  gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: audio, mimeType: "audio/pcm;rate=24000" } }] } } });
  gemini.say({ serverContent: { turnComplete: true } });
  assert.equal(got.turns.length, 1);
  clock.t += 5_000;
  await say("asha", "walk me through it", "start");
  assert.deepEqual(got.calls, ["start"], "a follow-up can start it");
  clock.t += 5_000;
  await say("ravi", "next", "next");
  assert.deepEqual(got.calls, ["start"]);
});

test("a refused word leaves nothing behind: the next real question is answered, not muted", async () => {
  const { agent, gemini, got, say, clock } = walkAgent();
  await agent.start();
  await say("asha", "Nova, walk me through the runbook", "start");
  clock.t += 60_000;
  // Realistic order: the refusal is instant, then Gemini ends its turn and stays silent.
  agent.noteSpeaker("ravi");
  gemini.say({ serverContent: { inputTranscription: { text: "next" } } });
  gemini.say({ toolCall: { functionCalls: [{ id: "c", name: "runbook_step", args: { action: "next" } }] } });
  gemini.say({ serverContent: { turnComplete: true } });
  await tick();
  assert.deepEqual(got.calls, ["start"]);
  // Then a properly addressed question goes through, with none of the refused talk in it.
  agent.noteSpeaker("ravi");
  gemini.say({ serverContent: { inputTranscription: { text: "Nova, is it the workers?" } } });
  gemini.say({ serverContent: { outputTranscription: { text: "Workers stopped." } } });
  gemini.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: audio, mimeType: "audio/pcm;rate=24000" } }] } } });
  gemini.say({ serverContent: { turnComplete: true } });
  assert.equal(got.turns.length, 2);
  assert.equal(got.turns[1]!.heard, "Nova, is it the workers?");
});
