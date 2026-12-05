import { test } from "node:test";
import assert from "node:assert/strict";
import type { Briefing } from "../src/agent/briefing.ts";
import { parseMetadata, type Corpus } from "../src/agent/corpus.ts";
import { buildTimeline, createPostmortem, NO_OWNER, type TextModel } from "../src/agent/postmortem.ts";
import type { Incident, StoredTurn } from "../src/intake/store.ts";
import { buildPostmortem } from "../src/report.ts";

const incident: Incident = {
  id: 9,
  groupKey: "g",
  service: "checkout-api",
  alertname: "CheckoutTimeoutsHigh",
  status: "resolved",
  startedAt: "2026-12-05T17:22:40.000Z",
  resolvedAt: "2026-12-05T17:51:10.000Z",
  discordMessageId: "m1",
  geSession: "s",
  alertReceivedAt: "2026-12-05T17:22:41.000Z",
  briefingPostedAt: "2026-12-05T17:22:42.000Z",
  firstResponderSeenAt: "2026-12-05T17:24:40.000Z",
  firstFollowupAt: "2026-12-05T17:25:00.000Z",
};

// The shape the agent stores (agent.ts withRecords): conflict lines sit under "What helped then".
const full: Briefing = {
  kind: "full",
  sections: {
    "What is happening": ["Jobs processed fell to zero at 17:21 UTC. [Signal 1]", "Payments latency steady. [Signal 6]"],
    "Seen before?": ["inc-2026-014 had stalled order workers and queue depth rising. [inc-2026-014]"],
    "What helped then": [
      "Restarting the order workers restored service. [inc-2026-014]",
      "Conflict: v2 said restart workers first; v3 says check payments latency first. [rb-checkout-timeouts-v2] [rb-checkout-timeouts-v3]",
    ],
    "First check now": ["Check payments latency before restarting. [rb-checkout-timeouts-v3]"],
  },
  stillOpen: ["The cause is not established."],
  sources: [
    { tag: "[Alert]", title: "Grafana alert rule" },
    { tag: "[inc-2026-014]", title: "Checkout timeouts from stalled order workers" },
    { tag: "[rb-checkout-timeouts-v2]", title: "Runbook: checkout timeouts (v2)" },
    { tag: "[rb-checkout-timeouts-v3]", title: "Runbook: checkout timeouts (v3)" },
  ],
};

const metadata = [
  { id: "inc-2026-014", structData: { doc_type: "incident", service: "order-workers", title: "Stalled order workers", owner: "priya" } },
  { id: "rb-checkout-timeouts-v2", structData: { doc_type: "runbook", runbook_id: "rb-checkout-timeouts", title: "Runbook: checkout timeouts (v2)", status: "superseded", version: 2, owner: "arjun" } },
  { id: "rb-checkout-timeouts-v3", structData: { doc_type: "runbook", runbook_id: "rb-checkout-timeouts", title: "Runbook: checkout timeouts (v3)", status: "current", version: 3, owner: "arjun" } },
]
  .map((r) => JSON.stringify(r))
  .join("\n");
const corpusWith = (jsonl: string): Corpus => ({ index: async () => parseMetadata(jsonl) });
const noOwnerJsonl = metadata.replaceAll(',"owner":"arjun"', "");

const turns: StoredTurn[] = [
  { at: "2026-12-05T17:25:00.000Z", kind: "voice", heard: "Earshot, restart the workers now?", said: "The current runbook says check payments latency first.", sources: ["[Signal 6]"], interrupted: false },
  { at: "2026-12-05T17:27:00.000Z", kind: "typed", heard: "was there a deploy?", said: "", sources: [], interrupted: false },
];

const fakeModel = (answer: unknown | (() => Promise<string>)): TextModel & { prompts: string[] } => {
  const prompts: string[] = [];
  return {
    prompts,
    async generate(_system, prompt) {
      prompts.push(prompt);
      return typeof answer === "function" ? (answer as () => Promise<string>)() : typeof answer === "string" ? answer : JSON.stringify(answer);
    },
  };
};

test("the timeline is built from stored facts and every line carries its source", () => {
  const timeline = buildTimeline(incident, full, turns);
  assert.deepEqual(
    timeline.map((e) => e.kind),
    ["alert", "briefing", "agent", "responder", "turn", "turn", "resolve"],
  );
  assert.ok(timeline.every((e) => e.source.length > 0));
  assert.equal(timeline[0]!.source, "[Alert]");
  assert.equal(timeline[2]!.source, "[inc-2026-014] [rb-checkout-timeouts-v2] [rb-checkout-timeouts-v3]");
  assert.equal(timeline[2]!.at, null, "the time of the edit is not stored, and is not invented");
  assert.equal(timeline[4]!.source, "voice transcript 17:25 UTC [Signal 6]");
  assert.equal(timeline[5]!.source, "typed question 17:27 UTC");
  assert.equal(timeline[6]!.source, "[Alert]");
});

test("follow-ups tied to timeline lines are kept; unsupported ones are dropped", async () => {
  const model = fakeModel({
    followups: [
      { text: "Make the payments-latency check the first step in the runbook alert text.", timeline_line: 5 },
      { text: "Review why workers stalled.", timeline_line: 99 }, // no such line
      { text: "Fix the memory leak in rb-order-pool-v9.", timeline_line: 1 }, // id nobody gave it
      { text: "Alert when jobs fall below 3000 per minute.", timeline_line: 1 }, // number nobody gave it
      { text: "The root cause was the deploy; roll it back.", timeline_line: 1 }, // an invented cause
      { text: "Add a deploy marker to the checkout dashboard.", timeline_line: 6 },
      { text: "add a deploy marker to the checkout dashboard.", timeline_line: 6 }, // duplicate
      { text: "No line given.", timeline_line: null },
    ],
    runbook_contradictions: [],
  });
  const draft = await createPostmortem({ model, corpus: corpusWith(metadata) }).build({ incident, briefing: full, turns });
  assert.deepEqual(
    draft.followUps.map((f) => f.line),
    [5, 6],
  );
  assert.equal(draft.dropped, 5, "the duplicate is left out, not counted as unsupported");
  assert.equal(draft.followUpsNote, null);
  assert.match(model.prompts[0]!, /Timeline:\n1\. .*Alert fired.*\(source: \[Alert\]\)/);
  assert.match(model.prompts[0]!, /Briefing posted at the start:/);
  const text = JSON.stringify(buildPostmortem(incident, draft, turns));
  assert.match(text, /5 drafted suggestions were dropped/);
});

test("a model that fails, times out or answers nonsense never loses the report", async () => {
  const cases: [string, TextModel, RegExp][] = [
    ["throws", { generate: async () => { throw new Error("503 model overloaded"); } }, /Follow-ups not drafted: 503 model overloaded/],
    ["hangs", { generate: () => new Promise<string>(() => {}) }, /Follow-ups not drafted: timed out after 0 s/],
    ["not json", fakeModel("Here are some ideas!"), /Follow-ups not drafted: /],
    ["wrong shape", fakeModel("null"), /Follow-ups not drafted: /],
  ];
  for (const [name, model, note] of cases) {
    const draft = await createPostmortem({ model, corpus: corpusWith(metadata), timeoutMs: 20 }).build({ incident, briefing: full, turns });
    assert.match(draft.followUpsNote ?? "", note, name);
    assert.deepEqual(draft.followUps, [], name);
    assert.equal(draft.timeline.length, 7, `${name}: the timeline is still there`);
    assert.equal(draft.stale.length, 1, `${name}: so is the stale-runbook flag`);
    const messages = buildPostmortem(incident, draft, turns);
    assert.match(JSON.stringify(messages), /Follow-ups not drafted/, name);
    assert.match(messages[0]!.embeds[0]!.fields.find((f) => f.name === "Suggested follow-ups")!.value, note, name);
  }
});

test("without a model the deterministic draft says why follow-ups are missing", async () => {
  const draft = await createPostmortem({ corpus: corpusWith(metadata) }).build({ incident, briefing: full, turns });
  assert.equal(draft.followUpsNote, "Follow-ups not drafted: no model is configured.");
  assert.equal(draft.timeline.length, 7);
});

test("a superseded runbook cited in a Conflict line is flagged to its owner", async () => {
  const draft = await createPostmortem({ corpus: corpusWith(metadata) }).build({ incident, briefing: full, turns });
  assert.equal(draft.stale.length, 1, "the current v3 is not flagged");
  assert.equal(draft.stale[0]!.docId, "rb-checkout-timeouts-v2");
  assert.equal(draft.stale[0]!.owner, "arjun");
  const field = buildPostmortem(incident, draft, turns)[0]!.embeds[0]!.fields.find((f) => f.name === "Stale runbooks")!.value;
  assert.match(field, /Runbook: checkout timeouts \(v2\)\*\* \[rb-checkout-timeouts-v2\] — owner: \*\*arjun\*\*/);
});

test("when ownership is not recorded it says so instead of guessing", async () => {
  const draft = await createPostmortem({ corpus: corpusWith(noOwnerJsonl) }).build({ incident, briefing: full, turns });
  assert.equal(draft.stale[0]!.owner, NO_OWNER);
  const field = buildPostmortem(incident, draft, turns)[0]!.embeds[0]!.fields.find((f) => f.name === "Stale runbooks")!.value;
  assert.match(field, /owner: _owner not recorded_/);
});

test("without the corpus it cannot tell which runbook is stale, and says that", async () => {
  const failing: Corpus = { index: async () => { throw new Error("metadata.jsonl unreadable (403)"); } };
  const a = await createPostmortem({ corpus: failing }).build({ incident, briefing: full, turns });
  assert.match(a.staleNote ?? "", /could not be checked: metadata\.jsonl unreadable \(403\)/);
  const b = await createPostmortem().build({ incident, briefing: full, turns });
  assert.match(b.staleNote ?? "", /corpus is not configured/);
  const quiet = await createPostmortem().build({ incident, briefing: { ...full, sections: { "What is happening": ["x [Alert]"] } }, turns: [] });
  assert.equal(quiet.staleNote, null, "nothing to check, nothing to apologise for");
});

test("a responder's words that may contradict the current runbook flag it, but only when a real turn and a cited runbook back it", async () => {
  const model = fakeModel({
    followups: [],
    runbook_contradictions: [
      { runbook_doc_id: "rb-checkout-timeouts-v3", timeline_line: 5 }, // a spoken turn, a cited runbook
      { runbook_doc_id: "rb-checkout-timeouts-v3", timeline_line: 1 }, // the alert is not a responder
      { runbook_doc_id: "rb-other-v1", timeline_line: 5 }, // not cited by the briefing
      { runbook_doc_id: "rb-checkout-timeouts-v2", timeline_line: 5 }, // cited, but superseded: nothing to contradict
    ],
  });
  const noConflict: Briefing = { ...full, sections: { ...full.sections, "What helped then": ["Restarting the order workers restored service. [inc-2026-014]"] } };
  const draft = await createPostmortem({ model, corpus: corpusWith(metadata) }).build({ incident, briefing: noConflict, turns });
  assert.deepEqual(draft.stale.map((s) => s.docId), ["rb-checkout-timeouts-v3"]);
  assert.match(draft.stale[0]!.reason, /timeline line 5, voice transcript 17:25 UTC.*restart the workers now.*needs the owner's review/);
  assert.equal(draft.stale[0]!.owner, "arjun");
  assert.equal(draft.dropped, 0);
});

test("nothing stale says so", async () => {
  const noConflict: Briefing = { ...full, sections: { ...full.sections, "What helped then": ["Restarting the order workers restored service. [inc-2026-014]"] } };
  const draft = await createPostmortem({ corpus: corpusWith(metadata) }).build({ incident, briefing: noConflict, turns });
  assert.deepEqual(draft.stale, []);
  assert.match(buildPostmortem(incident, draft, turns)[0]!.embeds[0]!.fields.find((f) => f.name === "Stale runbooks")!.value, /None found/);
});

test("the draft respects Discord's limits however long the incident was", async () => {
  const many: StoredTurn[] = Array.from({ length: 150 }, (_, i) => ({
    at: new Date(Date.parse("2026-12-05T17:25:00Z") + i * 5_000).toISOString(),
    kind: i % 2 ? "typed" : "voice",
    heard: `question ${i} ${"words ".repeat(60)}`,
    said: `answer ${i} ${"words ".repeat(60)}`,
    sources: ["[Signal 1]", "[Signal 2]"],
    interrupted: false,
  }));
  const wordy = "A long line about the incident that goes on. ";
  const heavy: Briefing = {
    ...full,
    sections: {
      "What is happening": Array.from({ length: 12 }, (_, i) => `${wordy.repeat(5)}${i} [Signal 1]`),
      "Seen before?": Array.from({ length: 12 }, () => `${wordy.repeat(5)} [inc-2026-014]`),
      "What helped then": [`Conflict: ${wordy.repeat(10)} [rb-checkout-timeouts-v2] [rb-checkout-timeouts-v3]`],
      "First check now": Array.from({ length: 12 }, () => `${wordy.repeat(5)} [rb-checkout-timeouts-v3]`),
    },
    stillOpen: Array.from({ length: 15 }, () => wordy.repeat(6)),
  };
  const model = fakeModel({ followups: Array.from({ length: 12 }, (_, i) => ({ text: `Follow-up number ${i % 3} on a timeline line.`, timeline_line: 1 + i })), runbook_contradictions: [] });
  const draft = await createPostmortem({ model, corpus: corpusWith(metadata) }).build({ incident, briefing: heavy, turns: many });
  const messages = buildPostmortem(incident, draft, many);
  assert.ok(messages.length > 1);
  const size = (e: (typeof messages)[number]["embeds"][number]) => e.title.length + e.description.length + e.footer.text.length + e.fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
  for (const m of messages) {
    assert.ok(m.embeds.length <= 10);
    assert.ok(m.embeds.reduce((n, e) => n + size(e), 0) <= 6000, "message total");
    assert.deepEqual(m.allowedMentions, { parse: [] });
    for (const e of m.embeds) {
      assert.ok(e.title.length <= 256);
      assert.ok(e.description.length <= 4096);
      assert.ok(e.fields.length <= 25);
      for (const f of e.fields) {
        assert.ok(f.name.length > 0 && f.name.length <= 256);
        assert.ok(f.value.length > 0 && f.value.length <= 1024, `field ${f.name} is ${f.value.length}`);
      }
    }
  }
  const all = JSON.stringify(messages);
  assert.match(all, /question 0 /);
  assert.match(all, /Resolved, 29 min after it fired/, "the last line survives the split");
  assert.ok(draft.followUps.length <= 5);
});
