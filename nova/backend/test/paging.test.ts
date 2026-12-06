import { test } from "node:test";
import assert from "node:assert/strict";
import { createPagerDuty, dedupKey, EVENTS_URL, triggerEvent, type Pager } from "../src/paging/pagerduty.ts";
import { parseGrafanaPayload } from "../src/intake/grafana.ts";
import { applyPayload } from "../src/intake/intake.ts";
import { IncidentStore, type Incident } from "../src/intake/store.ts";
import { createPipeline, type Delivery } from "../src/pipeline.ts";
import { fixtureJson } from "./helpers.ts";

const LINKS = { guildId: "g1", incidentChannelId: "c-inc", voiceChannelId: "c-voice" };

function opened(): { store: IncidentStore; incident: Incident } {
  const store = new IncidentStore(":memory:");
  const r = applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json")));
  assert.equal(r.action, "opened");
  return { store, incident: store.get(1)! };
}

test("the page says what is firing and links to the bridge where Nova waits, and the briefing", () => {
  const { store, incident } = opened();
  const e = triggerEvent("rk", LINKS, { ...incident, discordMessageId: "m9" }, store.alerts(1));
  assert.equal(e.routing_key, "rk");
  assert.equal(e.event_action, "trigger");
  assert.equal(e.dedup_key, "nova-incident-1");
  assert.match(e.payload.summary, /^TinkerCart incident #1: CheckoutTimeoutsHigh on checkout-api/);
  assert.ok(e.payload.summary.length <= 1024);
  assert.equal(e.payload.severity, "critical");
  assert.equal(e.payload.component, "checkout-api");
  assert.deepEqual(e.links[0], { href: "https://discord.com/channels/g1/c-voice", text: "Join the incident bridge (Nova is waiting)" });
  assert.equal(e.links[1]!.href, "https://discord.com/channels/g1/c-inc/m9");
  assert.equal(e.client_url, "https://discord.com/channels/g1/c-inc/m9");
});

test("before the briefing is posted, the page links to the incident channel instead", () => {
  const { store, incident } = opened();
  const e = triggerEvent("rk", LINKS, incident, store.alerts(1));
  assert.deepEqual(e.links[1], { href: "https://discord.com/channels/g1/c-inc", text: "#incidents" });
});

test("PagerDuty's 202 is success; anything else is an error the queue retries", async () => {
  const { store, incident } = opened();
  const sent: { url: string; body: any }[] = [];
  let status = 202;
  const pager = createPagerDuty({
    routingKey: "rk",
    links: LINKS,
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(status === 202 ? '{"status":"success"}' : '{"status":"invalid event"}', { status });
    }) as typeof fetch,
  });
  await pager.trigger(incident, store.alerts(1));
  await pager.resolve(incident);
  assert.equal(sent[0]!.url, EVENTS_URL);
  assert.equal(sent[0]!.body.event_action, "trigger");
  assert.deepEqual(sent[1]!.body, { routing_key: "rk", event_action: "resolve", dedup_key: dedupKey(incident) });
  status = 400;
  await assert.rejects(pager.trigger(incident, store.alerts(1)), /PagerDuty answered 400: .*invalid event/);
});

function quietDelivery(): Delivery & { opened: number[]; resolved: number[] } {
  let n = 0;
  const d = {
    opened: [] as number[],
    resolved: [] as number[],
    post: async () => `m${++n}`,
    edit: async () => {},
    postInThread: async () => {},
    incidentOpened: (i: Incident) => void d.opened.push(i.id),
    incidentResolved: (i: Incident) => void d.resolved.push(i.id),
  };
  return d;
}

const noPrometheus = { queryRange: async () => [] } as never;

test("an incident pages once, closes the page on resolve, and sends Nova to the bridge", async () => {
  const store = new IncidentStore(":memory:");
  const calls: string[] = [];
  const pager: Pager = { trigger: async (i) => void calls.push(`trigger ${i.id}`), resolve: async (i) => void calls.push(`resolve ${i.id}`) };
  const delivery = quietDelivery();
  const pipeline = createPipeline({ store, prometheus: noPrometheus, delivery, log: () => {}, pager });

  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json"))));
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json")))); // a repeat
  assert.deepEqual(calls, ["trigger 1"], "one page, the repeat adds nothing");
  assert.deepEqual(delivery.opened, [1]);

  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-resolved.json"))));
  assert.deepEqual(calls, ["trigger 1", "resolve 1"]);
  assert.deepEqual(delivery.resolved, [1]);
});

test("a page that failed until the incident resolved is not sent late", async () => {
  const store = new IncidentStore(":memory:");
  const calls: string[] = [];
  let fail = true;
  const pager: Pager = {
    trigger: async (i) => {
      if (fail) throw new Error("PagerDuty answered 503");
      calls.push(`trigger ${i.id}`);
    },
    resolve: async (i) => void calls.push(`resolve ${i.id}`),
  };
  let t = Date.parse("2026-12-06T10:00:00Z");
  const pipeline = createPipeline({ store, prometheus: noPrometheus, delivery: quietDelivery(), log: () => {}, pager, now: () => new Date(t), jobs: { backoffMs: () => 1_000 } });
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json"))));
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-resolved.json"))));
  fail = false;
  t += 2_000;
  await pipeline.jobs.tick();
  assert.deepEqual(calls, ["resolve 1"], "the retried page sees the incident resolved and stays quiet");
});

test("without a pager, the page jobs finish and do nothing", async () => {
  const store = new IncidentStore(":memory:");
  const pipeline = createPipeline({ store, prometheus: noPrometheus, delivery: quietDelivery(), log: () => {} });
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json"))));
  assert.equal(store.jobs(1).find((j) => j.kind === "page")!.state, "done");
});

test("redrawAll re-renders every posted briefing, and one failure does not stop the rest", async () => {
  const store = new IncidentStore(":memory:");
  const edits: string[] = [];
  let n = 0;
  const delivery: Delivery = {
    post: async () => `m${++n}`,
    edit: async (id) => {
      if (id === "m1") throw new Error("Discord 500");
      edits.push(id);
    },
    postInThread: async () => {},
  };
  const pipeline = createPipeline({ store, prometheus: noPrometheus, delivery, log: () => {} });
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json"))));
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-resolved.json"))));
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json"))));
  edits.length = 0;
  assert.deepEqual(await pipeline.redrawAll(), { redrawn: 1, failed: 1 });
  assert.deepEqual(edits, ["m2"]);
});

test("a stuck incident can be resolved by hand: report, page closed, Nova leaves", async () => {
  const store = new IncidentStore(":memory:");
  const calls: string[] = [];
  const pager: Pager = { trigger: async (i) => void calls.push(`trigger ${i.id}`), resolve: async (i) => void calls.push(`resolve ${i.id}`) };
  const delivery = quietDelivery();
  const pipeline = createPipeline({ store, prometheus: noPrometheus, delivery, log: () => {}, pager });
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json"))));
  const done = await pipeline.resolveManually(1, "test");
  assert.equal(done?.status, "resolved");
  assert.deepEqual(calls, ["trigger 1", "resolve 1"]);
  assert.deepEqual(delivery.resolved, [1]);
  assert.ok(store.get(1)!.reportPostedAt, "the report thread was posted");
  assert.equal(await pipeline.resolveManually(1, "again"), null, "not firing any more");
});
