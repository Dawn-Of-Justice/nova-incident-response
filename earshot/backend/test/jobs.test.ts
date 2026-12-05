import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { Briefing } from "../src/agent/briefing.ts";
import type { BriefingAgent } from "../src/agent/agent.ts";
import { COLORS, type MessageJson } from "../src/discord/format.ts";
import { createPrometheusClient } from "../src/evidence/prometheus.ts";
import { parseGrafanaPayload } from "../src/intake/grafana.ts";
import { applyPayload } from "../src/intake/intake.ts";
import { IncidentStore } from "../src/intake/store.ts";
import { createPipeline, type Delivery } from "../src/pipeline.ts";
import { createFakePrometheus, workersStall } from "../scripts/fake-prometheus.ts";
import { fixtureJson } from "./helpers.ts";

const ALERT_START_S = Date.parse("2026-12-05T17:22:40Z") / 1000;
const servers: Server[] = [];
const dirs: string[] = [];
after(() => {
  servers.forEach((s) => s.close());
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

async function prometheusUrl(): Promise<string> {
  const server = createFakePrometheus(workersStall(ALERT_START_S));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

class FakeDelivery implements Delivery {
  posted: MessageJson[] = [];
  edits: { id: string; message: MessageJson }[] = [];
  threads: { under: string; name: string; messages: (MessageJson | string)[] }[] = [];
  /** How many of the next post() calls fail. */
  failPosts = 0;
  /** Every post() attempt, failed or not. */
  postCalls = 0;
  async post(message: MessageJson) {
    this.postCalls++;
    if (this.failPosts > 0) {
      this.failPosts--;
      throw new Error("discord down");
    }
    this.posted.push(message);
    return `msg-${this.posted.length}`;
  }
  async edit(id: string, message: MessageJson) {
    this.edits.push({ id, message });
  }
  async postInThread(under: string, name: string, messages: (MessageJson | string)[]) {
    this.threads.push({ under, name, messages });
  }
}

const FULL: Briefing = {
  kind: "full",
  sections: { "First check now": ["Check queue depth. [rb-checkout-timeouts-v3]"] },
  stillOpen: ["The cause is not established."],
  sources: [],
};

const field = (m: MessageJson, name: string) => m.embeds[0]!.fields.find((f) => f.name === name)?.value ?? "";

async function setup(options: { agent?: BriefingAgent; store?: IncidentStore; delivery?: FakeDelivery; clock?: { t: number } } = {}) {
  const store = options.store ?? new IncidentStore(":memory:");
  const delivery = options.delivery ?? new FakeDelivery();
  const logs: string[] = [];
  const clock = options.clock ?? { t: (ALERT_START_S + 120) * 1000 };
  const pipeline = createPipeline({
    store,
    prometheus: createPrometheusClient(await prometheusUrl(), 1000),
    delivery,
    log: (m) => logs.push(m),
    now: () => new Date(clock.t),
    ...(options.agent ? { agent: options.agent } : {}),
  });
  const receive = (name: string) => applyPayload(store, parseGrafanaPayload(fixtureJson(name)), new Date(clock.t));
  return { store, delivery, logs, clock, pipeline, receive };
}

test("a transient Discord failure is retried with backoff and ends in exactly one message", async () => {
  const { store, delivery, logs, clock, pipeline, receive } = await setup();
  delivery.failPosts = 2;
  const opened = receive("alert-firing.json");
  assert.deepEqual(store.jobs().map((j) => j.kind), ["brief", "page"], "queued by the intake itself, before any worker runs");
  await pipeline.onIntake(opened);

  assert.equal(delivery.posted.length, 0);
  const job = store.jobs(1)[0]!;
  assert.equal(job.state, "pending");
  assert.equal(job.attempts, 1);
  assert.match(job.lastError!, /discord down/);
  assert.equal(Date.parse(job.nextAt), clock.t + 5_000);
  assert.ok(logs.includes("job failed, will retry"));

  await pipeline.jobs.tick();
  assert.equal(delivery.postCalls, 1, "not due yet: nothing is tried early");

  clock.t += 5_000;
  await pipeline.jobs.tick();
  assert.equal(delivery.postCalls, 2);
  assert.equal(Date.parse(store.jobs(1)[0]!.nextAt), clock.t + 15_000, "backoff grows");

  clock.t += 15_000;
  await pipeline.jobs.tick();
  assert.equal(delivery.posted.length, 1);
  assert.equal(store.jobs(1)[0]!.state, "done");
  assert.equal(store.get(1)!.discordMessageId, "msg-1");

  clock.t += 600_000;
  await pipeline.jobs.tick();
  assert.equal(delivery.posted.length, 1, "never a second briefing");
});

test("a restart in the middle of a job resumes it without a second post", async () => {
  const dir = mkdtempSync(join(tmpdir(), "earshot-jobs-"));
  dirs.push(dir);
  const path = join(dir, "earshot.db");
  const clock = { t: (ALERT_START_S + 120) * 1000 };

  // Process one stores the incident, claims the job, and dies before doing anything.
  const first = new IncidentStore(path);
  applyPayload(first, parseGrafanaPayload(fixtureJson("alert-firing.json")), new Date(clock.t));
  assert.equal(first.claimDueJobs(new Date(clock.t).toISOString()).length, 1);
  first.close();

  const second = await setup({ store: new IncidentStore(path), clock });
  assert.equal(second.pipeline.jobs.recover(), 1);
  await second.pipeline.jobs.tick();
  assert.equal(second.delivery.posted.length, 1);
  assert.equal(second.store.jobs(1)[0]!.state, "done");
  assert.equal(second.store.jobs(1)[0]!.attempts, 1, "the cut-short attempt is not counted against it");
  second.store.close();

  // A process posts, then dies before the job is marked done: the next one must not post again.
  const crash = new IncidentStore(path);
  assert.ok(crash.enqueueJob(1, "brief", new Date(0).toISOString()));
  crash.claimDueJobs(new Date(clock.t).toISOString());
  crash.close();

  const third = await setup({ store: new IncidentStore(path), clock });
  third.pipeline.jobs.recover();
  await third.pipeline.jobs.tick();
  assert.equal(third.delivery.postCalls, 0, "discord_message_id is set, so nothing is posted");
  assert.equal(third.store.jobs(1).at(-1)!.state, "done");
  third.store.close();
});

test("when the briefing can never be posted normally, the alert's own facts are posted instead", async () => {
  const { store, delivery, logs, clock, pipeline, receive } = await setup();
  delivery.failPosts = 5; // the five tries of the briefing; the unavailable message then goes through
  await pipeline.onIntake(receive("alert-firing.json"));
  for (const wait of [5, 15, 45, 135]) {
    assert.equal(delivery.posted.length, 0);
    clock.t += wait * 1000;
    await pipeline.jobs.tick();
  }

  assert.equal(delivery.postCalls, 6);
  assert.equal(delivery.posted.length, 1);
  const message = delivery.posted[0]!;
  assert.equal(message.embeds[0]!.color, COLORS.unavailable);
  assert.match(field(message, "Still open"), /Briefing unavailable: discord down/);
  assert.equal(store.get(1)!.discordMessageId, "msg-1");
  assert.equal(store.jobs(1)[0]!.state, "failed");
  assert.ok(logs.includes("job failed, giving up"));
});

test("if the agent fails every time, the evidence-only briefing stays with the reason", async () => {
  let calls = 0;
  const agent: BriefingAgent = {
    consult: async () => {
      calls++;
      throw new Error("streamAssist 503");
    },
  };
  const { store, delivery, clock, pipeline, receive } = await setup({ agent });
  await pipeline.onIntake(receive("alert-firing.json"));
  assert.equal(calls, 1);
  assert.equal(delivery.edits.length, 0, "still consulting; retried later");
  for (const wait of [5, 15]) {
    clock.t += wait * 1000;
    await pipeline.jobs.tick();
  }
  assert.equal(calls, 3);
  assert.equal(delivery.posted.length, 1);
  const edited = delivery.edits.at(-1)!.message;
  assert.doesNotMatch(edited.embeds[0]!.description, /Consulting/);
  assert.match(field(edited, "Still open"), /Past incidents and runbooks could not be consulted: streamAssist 503/);
  assert.equal((JSON.parse(store.getBriefing(1)!) as Briefing).kind, "evidence-only");
});

test("a briefing that is already full is never consulted for again", async () => {
  let calls = 0;
  const agent: BriefingAgent = {
    consult: async () => {
      calls++;
      return { briefing: FULL, session: null };
    },
  };
  const { store, delivery, pipeline, receive } = await setup({ agent });
  await pipeline.onIntake(receive("alert-firing.json"));
  assert.equal(calls, 1);
  assert.equal((JSON.parse(store.getBriefing(1)!) as Briefing).kind, "full");

  store.enqueueJob(1, "consult", new Date(0).toISOString());
  await pipeline.jobs.tick();
  assert.equal(calls, 1);
  assert.equal(delivery.posted.length, 1);
});

test("a resolve that arrives while the briefing is pending waits, then redraws and posts one report", async () => {
  const { store, delivery, clock, pipeline, receive } = await setup();
  delivery.failPosts = 1;
  await pipeline.onIntake(receive("alert-firing.json"));
  await pipeline.onIntake(receive("alert-resolved.json"));

  assert.equal(store.get(1)!.status, "resolved");
  assert.equal(delivery.edits.length, 0, "the resolve does not overtake the briefing");
  assert.equal(delivery.threads.length, 0);
  assert.deepEqual(
    store.jobs(1).map((j) => [j.kind, j.state]),
    [["brief", "pending"], ["page", "done"], ["resolve", "pending"], ["unpage", "done"]],
  );

  clock.t += 5_000;
  await pipeline.jobs.tick();
  assert.equal(delivery.posted.length, 1);
  assert.equal(delivery.edits.length, 1);
  assert.match(delivery.edits[0]!.message.embeds[0]!.title, /^Resolved:/);
  assert.equal(delivery.threads.length, 1);
  assert.equal(delivery.threads[0]!.under, "msg-1");
  assert.ok(store.get(1)!.reportPostedAt);

  // The same resolve job running again (a retry after a crash) must not post a second report.
  store.enqueueJob(1, "resolve", new Date(0).toISOString());
  await pipeline.jobs.tick();
  assert.equal(delivery.threads.length, 1);
});

test("a failed report is retried", async () => {
  const { store, delivery, clock, pipeline, receive } = await setup();
  await pipeline.onIntake(receive("alert-firing.json"));
  const real = delivery.postInThread.bind(delivery);
  let failures = 1;
  delivery.postInThread = async (...args) => {
    if (failures-- > 0) throw new Error("thread failed");
    return real(...args);
  };
  await pipeline.onIntake(receive("alert-resolved.json"));
  assert.equal(delivery.threads.length, 0);
  assert.equal(store.get(1)!.reportPostedAt ?? null, null);
  clock.t += 5_000;
  await pipeline.jobs.tick();
  assert.equal(delivery.threads.length, 1);
  assert.equal(store.jobs(1).find((j) => j.kind === "resolve")!.state, "done");
});

test("enqueue keeps one active job per incident and kind", () => {
  const store = new IncidentStore(":memory:");
  const opened = applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json")));
  assert.equal(opened.action, "opened");
  assert.equal(store.enqueueJob(1, "brief", new Date(0).toISOString()), null, "already queued by the intake");
  assert.deepEqual(store.jobs().map((j) => j.kind), ["brief", "page"]);
  applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json")));
  assert.equal(store.jobs().length, 2, "a repeat of the alert queues nothing");
});

test("a database made by the previous schema opens, migrates and is usable", () => {
  const dir = mkdtempSync(join(tmpdir(), "earshot-old-"));
  dirs.push(dir);
  const path = join(dir, "old.db");
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT, group_key TEXT NOT NULL, service TEXT NOT NULL, alertname TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('firing', 'resolved')), started_at TEXT NOT NULL, resolved_at TEXT,
      discord_message_id TEXT, ge_session TEXT, alert_received_at TEXT NOT NULL, briefing_posted_at TEXT,
      first_responder_seen_at TEXT, first_followup_at TEXT, briefing_json TEXT, updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX incidents_one_open_per_group ON incidents (group_key) WHERE status = 'firing';
    INSERT INTO incidents (group_key, service, alertname, status, started_at, resolved_at, discord_message_id, alert_received_at, updated_at)
    VALUES ('g', 'checkout-api', 'CheckoutTimeoutsHigh', 'resolved', '2026-12-05T17:22:40.000Z', '2026-12-05T17:24:00.000Z', '123', '2026-12-05T17:22:41.000Z', '2026-12-05T17:24:00.000Z');
  `);
  old.close();

  for (let i = 0; i < 2; i++) {
    const store = new IncidentStore(path); // twice: the migration is idempotent
    const incident = store.get(1)!;
    assert.equal(incident.discordMessageId, "123");
    assert.equal(incident.reportPostedAt ?? null, i === 0 ? null : "2026-12-06T00:00:00.000Z");
    if (i === 0) {
      assert.equal(store.jobs().length, 0, "old incidents get no jobs: nothing is re-posted on upgrade");
      assert.ok(store.enqueueJob(1, "resolve", new Date(0).toISOString()));
      assert.equal(store.claimDueJobs(new Date().toISOString()).length, 1);
      store.markReportPosted(1, "2026-12-06T00:00:00.000Z");
    }
    assert.equal(store.get(1)!.reportPostedAt ?? null, "2026-12-06T00:00:00.000Z");
    assert.equal(store.jobs().length, 1);
    store.close();
  }
});
