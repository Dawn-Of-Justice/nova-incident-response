import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { Briefing } from "../src/agent/briefing.ts";
import { COLORS, toMessage, type MessageJson } from "../src/discord/format.ts";
import { createPrometheusClient } from "../src/evidence/prometheus.ts";
import { parseGrafanaPayload } from "../src/intake/grafana.ts";
import { applyPayload, type IntakeResult } from "../src/intake/intake.ts";
import { IncidentStore } from "../src/intake/store.ts";
import { createPostmortem, type Postmortem } from "../src/agent/postmortem.ts";
import { createPipeline, type Delivery } from "../src/pipeline.ts";
import { createFakePrometheus, workersStall } from "../scripts/fake-prometheus.ts";
import { fixtureJson } from "./helpers.ts";

const ALERT_START_S = Date.parse("2026-12-05T17:22:40Z") / 1000;
const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

async function fakePrometheusUrl(): Promise<string> {
  const server = createFakePrometheus(workersStall(ALERT_START_S));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

class FakeDelivery implements Delivery {
  posted: MessageJson[] = [];
  edits: { id: string; message: MessageJson }[] = [];
  failPost = false;
  async post(message: MessageJson) {
    if (this.failPost) throw new Error("discord down");
    this.posted.push(message);
    return `msg-${this.posted.length}`;
  }
  async edit(id: string, message: MessageJson) {
    this.edits.push({ id, message });
  }
  threads: { under: string; name: string; messages: (MessageJson | string)[] }[] = [];
  async postInThread(under: string, name: string, messages: (MessageJson | string)[]) {
    this.threads.push({ under, name, messages });
  }
}

async function setup(prometheusUrl?: string, postmortem?: Postmortem) {
  const store = new IncidentStore(":memory:");
  const delivery = new FakeDelivery();
  const logs: string[] = [];
  const clock = { t: (ALERT_START_S + 120) * 1000 };
  const pipeline = createPipeline({
    store,
    prometheus: createPrometheusClient(prometheusUrl ?? (await fakePrometheusUrl()), 1000),
    delivery,
    log: (m) => logs.push(m),
    now: () => new Date(clock.t),
    ...(postmortem ? { postmortem } : {}),
  });
  const receive = (name: string): IntakeResult =>
    applyPayload(store, parseGrafanaPayload(fixtureJson(name)), new Date(clock.t));
  return { store, delivery, logs, clock, pipeline, receive };
}

const field = (m: MessageJson, name: string) => m.embeds[0]!.fields.find((f) => f.name === name)?.value ?? "";

test("an opened incident is briefed once, from the evidence, and the post is recorded", async () => {
  const { store, delivery, pipeline, receive } = await setup();
  await pipeline.onIntake(receive("alert-firing.json"));

  assert.equal(delivery.posted.length, 1);
  const message = delivery.posted[0]!;
  const embed = message.embeds[0]!;
  assert.equal(message.content, "Page: CheckoutTimeoutsHigh on checkout-api");
  assert.deepEqual(message.allowedMentions, { parse: [] });
  assert.equal(embed.title, "CheckoutTimeoutsHigh on checkout-api");
  assert.equal(embed.url, "http://localhost:3000/alerting/grafana/checkout-timeouts/view?orgId=1");
  assert.equal(embed.color, COLORS.firing);
  assert.match(embed.description, /Firing\*\* since 17:22 UTC \(<t:1796491360:t>, <t:1796491360:R>\)/);
  assert.match(field(message, "Sources"), /\[Signal 1–6\] \[Prometheus/);

  const happening = field(message, "What is happening");
  assert.match(happening, /^• CheckoutTimeoutsHigh on checkout-api: .* \[Alert\]/);
  assert.match(happening, /Jobs processed by order workers fell from 5 jobs\/s to zero at 17:17 UTC .* \[Signal 1\]/);
  assert.match(happening, /Normal: .*payments p95 latency \(about 0\.39 s\) \[Signal 6\]/, "steady signals are shown: they rule causes out");
  assert.match(field(message, "Still open"), /not consulted/);
  assert.match(field(message, "Still open"), /The cause is not established/);
  assert.match(field(message, "Sources"), /\[Alert\] \[Grafana alert rule\]\(http/);
  assert.equal(field(message, "Seen before?"), "", "nothing is invented for sections the agent will fill");

  const incident = store.list()[0]!;
  assert.equal(incident.discordMessageId, "msg-1");
  assert.equal(incident.briefingPostedAt, new Date((ALERT_START_S + 120) * 1000).toISOString());
  assert.match(embed.footer.text, /incident #1 · briefed 0s after the alert/);
  assert.equal((JSON.parse(store.getBriefing(incident.id)!) as Briefing).kind, "evidence-only");
});

test("a repeat of the same alert does not post a second briefing", async () => {
  const { delivery, pipeline, receive } = await setup();
  await pipeline.onIntake(receive("alert-firing.json"));
  await pipeline.onIntake(receive("alert-firing.json"));
  assert.equal(delivery.posted.length, 1);
});

test("resolved edits the same message: green, resolved time and duration, same content", async () => {
  const { delivery, pipeline, receive } = await setup();
  await pipeline.onIntake(receive("alert-firing.json"));
  await pipeline.onIntake(receive("alert-resolved.json"));

  assert.equal(delivery.posted.length, 1);
  assert.equal(delivery.edits.length, 1);
  const { id, message } = delivery.edits[0]!;
  assert.equal(id, "msg-1");
  assert.equal(message.content, "Resolved: CheckoutTimeoutsHigh on checkout-api");
  assert.equal(message.embeds[0]!.title, "Resolved: CheckoutTimeoutsHigh on checkout-api");
  assert.equal(message.embeds[0]!.color, COLORS.resolved);
  assert.match(message.embeds[0]!.description, /Resolved\*\* at 17:24 UTC \(<t:1796491450:t>\), after 2 min/);
  assert.equal(field(message, "What is happening"), field(delivery.posted[0]!, "What is happening"), "the briefing itself is kept");
});

test("if evidence gathering itself breaks, the alert's own facts are posted, never nothing", async () => {
  const store = new IncidentStore(":memory:");
  const delivery = new FakeDelivery();
  const pipeline = createPipeline({
    store,
    prometheus: {
      queryRange() {
        throw new Error("client bug");
      },
    },
    delivery,
    log: () => {},
  });
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json"))));

  assert.equal(delivery.posted.length, 1);
  const message = delivery.posted[0]!;
  assert.equal(message.embeds[0]!.color, COLORS.unavailable);
  assert.match(message.embeds[0]!.description, /could not be built; these are the alert's own facts/);
  assert.equal(field(message, "What is happening"), "• Checkout p95 latency above 2s for 3m [Alert]");
  assert.match(field(message, "Still open"), /Briefing unavailable: client bug/);
});

test("Prometheus down: the briefing still posts, and says so once, not once per signal", async () => {
  const { delivery, pipeline, receive } = await setup("http://127.0.0.1:1");
  await pipeline.onIntake(receive("alert-firing.json"));
  assert.equal(delivery.posted.length, 1);
  assert.match(field(delivery.posted[0]!, "What is happening"), /\[Alert\]/);
  const open = field(delivery.posted[0]!, "Still open");
  assert.match(open, /Could not read 6 of the signals: cannot reach Prometheus at http:\/\/127\.0\.0\.1:1/);
  assert.equal(open.match(/cannot reach Prometheus/g)!.length, 1);
});

test("/ask goes to the latest open incident, marks the first follow-up, and is honest about the agent", async () => {
  const { store, pipeline, receive, clock } = await setup();
  await pipeline.onIntake(receive("alert-firing.json"));
  clock.t += 30_000;
  const answer = (await pipeline.ask("is it the workers?", "u1"))!.text;

  assert.match(answer, /^\*\*About incident #1\*\*, CheckoutTimeoutsHigh on checkout-api, firing since 17:22 UTC\./);
  assert.match(answer, /> is it the workers\?/);
  assert.match(answer, /Past incidents and runbooks have not been consulted for this incident yet/);
  assert.match(answer, /\[Signal 1\]/);
  assert.equal(store.list()[0]!.firstFollowupAt, new Date(clock.t).toISOString());

  clock.t += 30_000;
  await pipeline.ask("again", "u1");
  assert.equal(store.list()[0]!.firstFollowupAt, new Date(clock.t - 30_000).toISOString(), "only the first counts");
});

test("the spoken answer is short, has no tags, and names what moved and what did not", async () => {
  const { pipeline, receive } = await setup();
  await pipeline.onIntake(receive("alert-firing.json"));
  const { spoken } = (await pipeline.ask("what's going on?", "u1"))!;

  // The clock is 2 minutes after the alert; the fake stall began 5 minutes before it.
  assert.equal(
    spoken,
    "Incident 1, checkout timeouts on checkout A P I, firing for 2 minutes. " +
      "Jobs processed by order workers dropped to zero 7 minutes ago. " +
      "Order queue depth is up from 2 jobs to 2,102 jobs, since 7 minutes ago. " +
      "Database pool in use is normal. " +
      "No runbook check yet; details are in the channel.",
  );
  // About 15 characters a second for Chirp 3 HD: keep it near 20 seconds at most, not 30+.
  assert.ok(spoken.length <= 300, `spoken is ${spoken.length} characters`);
});

test("a reply counts only when it replies to a briefing", async () => {
  const { pipeline, receive } = await setup();
  await pipeline.onIntake(receive("alert-firing.json"));
  assert.equal(await pipeline.ask("hm", "u1", { replyToMessageId: "someone-elses-message" }), null);
  assert.match((await pipeline.ask("hm", "u1", { replyToMessageId: "msg-1" }))!.text, /About incident #1/);
});

test("voice transcripts are filed under the most recent open incident, or nowhere when none is open", async () => {
  const { pipeline, receive } = await setup();
  assert.equal(pipeline.currentIncident(), null);
  await pipeline.onIntake(receive("alert-firing.json"));
  const current = pipeline.currentIncident()!;
  assert.equal(current.id, 1);
  assert.equal(current.discordMessageId, "msg-1", "the briefing message the thread grows from");
  await pipeline.onIntake(receive("alert-resolved.json"));
  assert.equal(pipeline.currentIncident(), null);
});

test("when an incident resolves, its report and whole conversation go in a thread under its briefing", async () => {
  const { delivery, pipeline, receive, store, clock } = await setup();
  await pipeline.onIntake(receive("alert-firing.json"));
  clock.t += 30_000;
  const incident = pipeline.recordVoiceTurn({ heard: "Nova, status?", said: "Workers stopped.", sources: ["[Signal 1]"], interrupted: false });
  assert.equal(incident!.id, 1);
  clock.t += 30_000;
  await pipeline.ask("rollback?", "u1");
  await pipeline.onIntake(receive("alert-resolved.json"));

  assert.equal(delivery.threads.length, 1);
  const thread = delivery.threads[0]!;
  assert.equal(thread.under, "msg-1", "under this incident's own briefing");
  assert.equal(thread.name, "DRAFT postmortem · #1 CheckoutTimeoutsHigh on checkout-api");
  const [report, ...transcript] = thread.messages;
  assert.match((report as MessageJson).embeds[0]!.title, /^DRAFT postmortem · #1/);
  const followUps = (report as MessageJson).embeds[0]!.fields.find((f) => f.name === "Suggested follow-ups")!.value;
  assert.match(followUps, /Follow-ups not drafted: no model is configured/);
  assert.match(String(transcript[0]), /Heard:\*\* “Nova, status\?”[\s\S]*Asked \(typed\):\*\* “rollback\?”/);
  assert.equal(store.turns(1).length, 2);
});

async function resolvedWithConversation(postmortem: Postmortem) {
  const t = await setup(undefined, postmortem);
  await t.pipeline.onIntake(t.receive("alert-firing.json"));
  t.clock.t += 30_000;
  t.pipeline.recordVoiceTurn({ heard: "Nova, status?", said: "Workers stopped.", sources: ["[Signal 1]"], interrupted: false });
  t.clock.t += 30_000;
  await t.pipeline.ask("rollback?", "u1");
  await t.pipeline.onIntake(t.receive("alert-resolved.json"));
  return t;
}

function assertDraftPosted(delivery: FakeDelivery, followUpsNote: RegExp) {
  assert.equal(delivery.threads.length, 1, "the report is posted even though the model failed");
  const messages = delivery.threads[0]!.messages.filter((m): m is MessageJson => typeof m !== "string");
  const embeds = messages.flatMap((m) => m.embeds);
  assert.match(embeds[0]!.title, /^DRAFT postmortem · #1 /);
  assert.match(embeds[0]!.fields.find((f) => f.name === "Suggested follow-ups")!.value, followUpsNote);
  const timeline = embeds.find((e) => e.title.startsWith("Timeline"))!.description;
  assert.match(timeline, /Alert fired: CheckoutTimeoutsHigh on checkout-api · \[Alert\]/);
  assert.match(timeline, /Asked aloud: “Nova, status\?”.*· voice transcript \d\d:\d\d UTC \[Signal 1\]/);
  assert.match(timeline, /Asked in the channel: “rollback\?” · typed question \d\d:\d\d UTC/);
  assert.match(timeline, /Resolved, .* · \[Alert\]/);
}

test("if the follow-up model fails, the draft postmortem is still posted with its cited timeline", async () => {
  const model = {
    generate: async (): Promise<string> => {
      throw new Error("503 model overloaded");
    },
  };
  const { delivery } = await resolvedWithConversation(createPostmortem({ model }));
  assertDraftPosted(delivery, /Follow-ups not drafted: 503 model overloaded/);
});

test("if building the postmortem itself fails, the deterministic draft is posted instead", async () => {
  const broken: Postmortem = {
    build: async () => {
      throw new Error("boom");
    },
  };
  const { delivery, logs } = await resolvedWithConversation(broken);
  assertDraftPosted(delivery, /Follow-ups not drafted: no model is configured/);
  assert.ok(logs.includes("postmortem build failed, posting the deterministic draft"));
});

test("Gemini's tool calls are not counted as questions until the exchange reaches the room", async () => {
  const { pipeline, receive, store } = await setup();
  await pipeline.onIntake(receive("alert-firing.json"));
  await pipeline.ask("did you restart it?", "voice", { voice: true });
  assert.equal(store.list()[0]!.firstFollowupAt, null);
  assert.equal(store.turns(1).length, 0);
  pipeline.recordVoiceTurn({ heard: "Nova, status?", said: "Firing.", sources: [], interrupted: false });
  assert.notEqual(store.list()[0]!.firstFollowupAt, null);
  assert.equal(store.turns(1)[0]!.kind, "voice");
});

test("a spoken exchange with nothing open is not filed anywhere", async () => {
  const { pipeline } = await setup();
  assert.equal(pipeline.recordVoiceTurn({ heard: "hi", said: "hello", sources: [], interrupted: false }), null);
});

test("with no incidents at all, /ask says so", async () => {
  const { pipeline } = await setup();
  assert.equal((await pipeline.ask("anything?", "u1"))!.text, "There have been no incidents yet.");
});

test("Nova answers about closed incidents: the last one, one by number, and the latest when none is open", async () => {
  const { pipeline, receive, clock } = await setup();
  await pipeline.onIntake(receive("alert-firing.json"));
  clock.t += 10 * 60_000;
  await pipeline.onIntake(receive("alert-resolved.json"));
  clock.t += 5 * 60_000;
  const latest = (await pipeline.ask("what happened?", "u1"))!;
  assert.match(latest.text, /About incident #1[^0-9].*resolved at/, "nothing open: the most recent incident");
  assert.match(latest.spoken, /^Incident 1, .* resolved [0-9]+ minutes ago, after [0-9]+ minutes[.]/);
  assert.match((await pipeline.ask("tell me about the last incident", "u1"))!.text, /About incident #1[^0-9]/);
  assert.match((await pipeline.ask("what was incident #1 about?", "u1"))!.text, /About incident #1[^0-9]/);
  assert.match((await pipeline.ask("what about incident 99?", "u1"))!.text, /About incident #1[^0-9]/, "an unknown number falls back to the latest");
});

test("the first responder is recorded once, by reaction or voice, only while firing", async () => {
  const { store, pipeline, receive, clock } = await setup();
  await pipeline.onIntake(receive("alert-firing.json"));
  clock.t += 45_000;
  pipeline.responderSeen("u1", "reaction", "msg-1");
  const first = store.list()[0]!.firstResponderSeenAt;
  assert.equal(first, new Date(clock.t).toISOString());

  clock.t += 60_000;
  pipeline.responderSeen("u2", "voice");
  assert.equal(store.list()[0]!.firstResponderSeenAt, first);

  await pipeline.onIntake(receive("alert-resolved.json"));
  const resolvedBefore = store.list()[0]!.firstResponderSeenAt;
  pipeline.responderSeen("u3", "reaction", "msg-1");
  assert.equal(store.list()[0]!.firstResponderSeenAt, resolvedBefore);
});

test("the message stays inside Discord's limits however long the lines are", () => {
  const store = new IncidentStore(":memory:");
  const result = applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json")));
  assert.equal(result.action, "opened");
  if (result.action !== "opened") return;
  const long = "x".repeat(400);
  const message = toMessage(result.incident, {
    kind: "evidence-only",
    sections: { "What is happening": Array.from({ length: 20 }, () => `${long} [Signal 1]`) },
    stillOpen: [long],
    sources: [],
  });
  const embed = message.embeds[0]!;
  for (const f of embed.fields) assert.ok(f.value.length <= 1024, `${f.name} is ${f.value.length}`);
  const total = embed.title.length + embed.description.length + embed.footer.text.length +
    embed.fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
  assert.ok(total <= 6000, `total ${total}`);
  assert.match(embed.fields[0]!.value, /…and \d+ more$/);
});

test("a database from before briefing_json existed is upgraded in place", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { DatabaseSync } = await import("node:sqlite");
  const path = join(mkdtempSync(join(tmpdir(), "nova-")), "old.sqlite");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE incidents (id INTEGER PRIMARY KEY AUTOINCREMENT, group_key TEXT NOT NULL, service TEXT NOT NULL,
    alertname TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, resolved_at TEXT, discord_message_id TEXT,
    ge_session TEXT, alert_received_at TEXT NOT NULL, briefing_posted_at TEXT, first_responder_seen_at TEXT,
    first_followup_at TEXT, updated_at TEXT NOT NULL)`);
  old.close();
  const store = new IncidentStore(path);
  const result = applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json")));
  if (result.action !== "opened") throw new Error("not opened");
  store.setBriefing(result.incident.id, "{}");
  assert.equal(store.getBriefing(result.incident.id), "{}");
  store.close();
});

// ---------- step two: the briefing agent ----------

import type { BriefingAgent } from "../src/agent/agent.ts";

const FULL: Briefing = {
  kind: "full",
  sections: {
    "Seen before?": ["Stalled order workers on 2026-08-14. [inc-2026-014]"],
    "What helped then": ["Restarting the workers, after checking payments. [inc-2026-014]"],
    "First check now": ["Check queue depth and worker throughput, then payments p95. [rb-checkout-timeouts-v3]"],
  },
  stillOpen: ["The cause is not established."],
  sources: [{ tag: "[inc-2026-014]", title: "Checkout timeouts from stalled order workers", url: "https://wiki/inc-2026-014" }],
};

async function setupWithAgent(agent: BriefingAgent) {
  const store = new IncidentStore(":memory:");
  const delivery = new FakeDelivery();
  const clock = { t: (ALERT_START_S + 120) * 1000 };
  const pipeline = createPipeline({
    store,
    prometheus: createPrometheusClient(await fakePrometheusUrl(), 1000),
    delivery,
    log: () => {},
    now: () => new Date(clock.t),
    agent,
    jobs: { backoffMs: () => 0 }, // retries run at once; the timing itself is tested in jobs.test.ts
  });
  const receive = (name: string) => applyPayload(store, parseGrafanaPayload(fixtureJson(name)), new Date(clock.t));
  return { store, delivery, pipeline, receive };
}

test("two steps: the quick briefing says it is consulting, then the same message becomes the full one", async () => {
  const runbooks: (string | undefined)[] = [];
  const { store, delivery, pipeline, receive } = await setupWithAgent({
    consult: async (_e, base, runbookId) => (runbooks.push(runbookId), { briefing: { ...FULL, sections: { ...base.sections, ...FULL.sections } }, session: "sess-1" }),
  });
  await pipeline.onIntake(receive("alert-firing.json"));

  assert.equal(delivery.posted.length, 1);
  assert.match(delivery.posted[0]!.embeds[0]!.description, /Consulting past incidents and runbooks…/);
  assert.equal(delivery.edits.length, 1, "edited in place, not a second message");
  const full = delivery.edits[0]!;
  assert.equal(full.id, "msg-1");
  assert.match(full.message.embeds[0]!.description, /From the alert, the metrics and TinkerCart's incident records and runbooks/);
  assert.match(field(full.message, "Seen before?"), /\[inc-2026-014\]/);
  assert.match(field(full.message, "First check now"), /\[rb-checkout-timeouts-v3\]/);
  assert.match(field(full.message, "What is happening"), /\[Alert\]/, "the evidence stays");
  assert.deepEqual(runbooks, ["rb-checkout-timeouts"], "the alert's runbook_id is passed on");
  assert.equal(store.list()[0]!.geSession, "sess-1", "kept for follow-ups");
});

test("if the agent fails, the quick briefing stays and says why the records were not consulted", async () => {
  const { delivery, pipeline, receive } = await setupWithAgent({
    consult: async () => {
      throw new Error("streamAssist 503: unavailable");
    },
  });
  await pipeline.onIntake(receive("alert-firing.json"));
  const edited = delivery.edits[0]!.message;
  assert.doesNotMatch(edited.embeds[0]!.description, /Consulting/);
  assert.match(field(edited, "Still open"), /Past incidents and runbooks could not be consulted: streamAssist 503: unavailable/);
});

test("follow-ups reuse the records: /ask shows them and the spoken answer gives the first check", async () => {
  const { pipeline, receive } = await setupWithAgent({ consult: async (_e, base) => ({ briefing: { ...FULL, sections: { ...base.sections, ...FULL.sections } }, session: null }) });
  await pipeline.onIntake(receive("alert-firing.json"));
  const answer = (await pipeline.ask("what does the runbook say?", "u1"))!;
  assert.match(answer.text, /From TinkerCart's records:\n• \*\*Seen before\?\*\* Stalled order workers/);
  assert.match(answer.text, /• \*\*First check now\*\* Check queue depth/);
  assert.match(answer.spoken, /The current runbook says: Check queue depth and worker throughput, then payments p ninety-five\. Details are in the channel\.$/);
  assert.doesNotMatch(answer.spoken, /\[/);
});
