import { test } from "node:test";
import assert from "node:assert/strict";
import type { Briefing } from "../src/agent/briefing.ts";
import type { Incident, StoredTurn } from "../src/intake/store.ts";
import { buildReport, buildTranscript, duration } from "../src/report.ts";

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

test("durations read naturally", () => {
  assert.equal(duration("2026-12-05T00:00:00Z", "2026-12-05T00:00:45Z"), "45 s");
  assert.equal(duration("2026-12-05T00:00:00Z", "2026-12-05T00:28:30Z"), "29 min");
  assert.equal(duration("2026-12-05T00:00:00Z", "2026-12-05T01:05:00Z"), "1 h 5 min");
});

test("the report tells the incident's story: timeline, signals, conversation, what stayed open", () => {
  const turns = [turn("2026-12-05T17:25:00.000Z"), turn("2026-12-05T17:26:00.000Z", { kind: "typed", heard: "rollback?", said: "" })];
  const embed = buildReport(incident, briefing, turns).embeds[0]!;
  assert.equal(embed.title, "Incident report · #7 CheckoutTimeoutsHigh on checkout-api");
  assert.match(embed.description, /Fired <t:\d+:t>, resolved <t:\d+:t>: \*\*29 min\*\*\./);

  const field = (name: string) => embed.fields.find((f) => f.name === name)!.value;
  const timeline = field("Timeline");
  assert.match(timeline, /Alert fired: CheckoutTimeoutsHigh on checkout-api/);
  assert.match(timeline, /Briefing posted, 1 s after the alert reached Earshot/);
  assert.match(timeline, /First responder arrived, 2 min after the alert/);
  assert.match(timeline, /First question to Earshot \(spoken\)/);
  assert.match(timeline, /Resolved, 29 min after it fired/);
  assert.match(field("What the signals showed"), /Payments steady/);
  assert.equal(field("Conversation"), "1 spoken exchange and 1 typed question. The full transcript follows.");
  assert.match(field("Still open when it was briefed"), /cause is not established/);
});

test("a quiet incident says nobody asked, and has no transcript", () => {
  const embed = buildReport(incident, briefing, []).embeds[0]!;
  assert.equal(embed.fields.find((f) => f.name === "Conversation")!.value, "Nobody asked Earshot anything during this incident.");
  assert.deepEqual(buildTranscript([]), []);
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
