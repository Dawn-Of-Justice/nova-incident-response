import { test } from "node:test";
import assert from "node:assert/strict";
import type { Briefing } from "../src/agent/briefing.ts";
import { buildTimeline, createPostmortem, type PostmortemDraft } from "../src/agent/postmortem.ts";
import type { Incident, StoredTurn } from "../src/intake/store.ts";
import { buildPostmortem, buildTranscript, duration } from "../src/report.ts";

const incident: Incident = {
  id: 7,
  groupKey: "g",
  service: "checkout-api",
  alertname: "CheckoutTimeoutsHigh",
  status: "resolved",
  startedAt: "2026-12-05T17:22:40.000Z",
  resolvedAt: "2026-12-05T17:51:10.000Z",
  discordMessageId: "m1",
  geSession: null,
  alertReceivedAt: "2026-12-05T17:22:41.000Z",
  briefingPostedAt: "2026-12-05T17:22:42.000Z",
  firstResponderSeenAt: "2026-12-05T17:24:40.000Z",
  firstFollowupAt: "2026-12-05T17:25:00.000Z",
};
const briefing: Briefing = {
  kind: "evidence-only",
  sections: { "What is happening": ["Jobs processed fell to zero. [Signal 1]", "Payments steady. [Signal 6]"] },
  stillOpen: ["The cause is not established."],
  sources: [],
};
const turn = (at: string, over: Partial<StoredTurn> = {}): StoredTurn => ({
  at,
  kind: "voice",
  heard: "Earshot, is it the workers?",
  said: "Workers stopped eight minutes ago.",
  sources: ["[Signal 1]"],
  interrupted: false,
  ...over,
});

async function draftFor(turns: StoredTurn[], b: Briefing | null = briefing): Promise<PostmortemDraft> {
  return createPostmortem().build({ incident, briefing: b, turns });
}

test("durations read naturally", () => {
  assert.equal(duration("2026-12-05T00:00:00Z", "2026-12-05T00:00:45Z"), "45 s");
  assert.equal(duration("2026-12-05T00:00:00Z", "2026-12-05T00:28:30Z"), "29 min");
  assert.equal(duration("2026-12-05T00:00:00Z", "2026-12-05T01:05:00Z"), "1 h 5 min");
});

test("the postmortem is titled a draft and tells the incident's story, with every timeline line cited", async () => {
  const turns = [turn("2026-12-05T17:25:00.000Z"), turn("2026-12-05T17:26:00.000Z", { kind: "typed", heard: "rollback?", said: "", sources: [] })];
  const messages = buildPostmortem(incident, await draftFor(turns), turns);
  const [summary, timeline] = messages[0]!.embeds;
  assert.equal(summary!.title, "DRAFT postmortem · #7 CheckoutTimeoutsHigh on checkout-api");
  assert.match(summary!.description, /Draft\./);
  assert.match(summary!.description, /Fired <t:\d+:t>, resolved <t:\d+:t>: \*\*29 min\*\*\./);
  const field = (name: string) => summary!.fields.find((f) => f.name === name)!.value;
  assert.match(field("What the signals showed"), /Payments steady/);
  assert.match(field("What the records said"), /not consulted/);
  assert.equal(field("Conversation"), "• 1 spoken exchange and 1 typed question. The full transcript follows.");
  assert.match(field("Still open when it was briefed"), /cause is not established/);

  const lines = timeline!.description.split("\n");
  assert.equal(lines.length, 6, "alert, briefing, responder, two questions, resolve");
  assert.match(lines[0]!, /^\*\*1\.\*\* <t:\d+:t> Alert fired: CheckoutTimeoutsHigh on checkout-api · \[Alert\]$/);
  assert.match(lines[2]!, /First responder arrived, 2 min after the alert · Earshot log$/);
  assert.match(lines[3]!, /Asked aloud: “Earshot, is it the workers\?”.*· voice transcript 17:25 UTC \[Signal 1\]$/);
  assert.match(lines[4]!, /Asked in the channel: “rollback\?” · typed question 17:26 UTC$/);
});

test("a quiet incident says nobody asked, and has no transcript", async () => {
  const messages = buildPostmortem(incident, await draftFor([]), []);
  const summary = messages[0]!.embeds[0]!;
  assert.match(summary.fields.find((f) => f.name === "Conversation")!.value, /Nobody asked Earshot anything/);
  assert.deepEqual(buildTranscript([]), []);
});

test("an unresolved or briefing-less incident still gets a sourced timeline", () => {
  const open: Incident = { ...incident, resolvedAt: null, briefingPostedAt: null, firstResponderSeenAt: null };
  const timeline = buildTimeline(open, null, []);
  assert.deepEqual(timeline.map((e) => e.source), ["[Alert]"]);
});

test("the transcript keeps order, marks interruptions and typed questions, and fits Discord's limit", () => {
  const turns = Array.from({ length: 30 }, (_, i) =>
    turn(new Date(Date.parse("2026-12-05T17:25:00Z") + i * 30_000).toISOString(), { said: `answer ${i} `.repeat(10), interrupted: i === 3 }),
  );
  turns.push(turn("2026-12-05T17:45:00.000Z", { kind: "typed", heard: "rollback?", said: "" }));
  const messages = buildTranscript(turns);
  assert.ok(messages.length > 1, "split across messages");
  assert.ok(messages.every((m) => m.length <= 1900));
  assert.ok(messages[0]!.startsWith("**Transcript**"));
  const all = messages.join("\n");
  assert.ok(all.indexOf("answer 0") < all.indexOf("answer 29"));
  assert.match(all, /answer 3 .*_\(interrupted\)_/);
  assert.match(all, /\*\*Asked \(typed\):\*\* “rollback\?”/);
  assert.match(all, /-# Sources: \[Signal 1\]/);
});
