import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { gatherEvidence, renderEvidence } from "../src/evidence/gather.ts";
import { createPrometheusClient, PrometheusError } from "../src/evidence/prometheus.ts";
import { SIGNALS } from "../src/evidence/signals.ts";
import { parseGrafanaPayload } from "../src/intake/grafana.ts";
import { applyPayload } from "../src/intake/intake.ts";
import { IncidentStore } from "../src/intake/store.ts";
import { createFakePrometheus, paymentsSlow, workersStall, type Scenario } from "../scripts/fake-prometheus.ts";
import { fixtureJson } from "./helpers.ts";

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

async function fake(play: Scenario): Promise<string> {
  const server = createFakePrometheus(play);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The incident the firing fixture opens: CheckoutTimeoutsHigh, firing since 20:44 UTC. */
function fixtureIncident() {
  const store = new IncidentStore(":memory:");
  const result = applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json")));
  if (result.action !== "opened") throw new Error("fixture did not open an incident");
  return { incident: result.incident, alerts: store.alerts(result.incident.id) };
}

const ALERT_START_S = Date.parse("2026-12-05T17:22:40Z") / 1000;
const NOW_MS = (ALERT_START_S + 120) * 1000; // two minutes after the alert

test("workers-stall: jobs processed is the first signal, payments are steady", async () => {
  const { incident, alerts } = fixtureIncident();
  const prometheus = createPrometheusClient(await fake(workersStall(ALERT_START_S)));
  const e = await gatherEvidence({ incident, alerts, prometheus, nowMs: NOW_MS });

  assert.equal(
    e.alert.text,
    "CheckoutTimeoutsHigh on checkout-api: Checkout p95 latency above 2s for 3m. 95th percentile of http_request_duration_seconds on checkout-api POST /orders is above 2 seconds. Customers are waiting on payment confirmation; at 10 seconds checkout gives up with a 504. Firing since 17:22 UTC.",
  );
  assert.equal(e.alert.link, "http://localhost:3000/alerting/grafana/checkout-timeouts/view?orgId=1");
  assert.deepEqual(e.window, { startS: ALERT_START_S - 1800, endS: ALERT_START_S + 120, stepS: 15 });

  const byId = Object.fromEntries(e.signals.map((s) => [s.id, s]));
  assert.equal(e.signals[0]!.id, "jobs_processed");
  assert.equal(e.signals[0]!.tag, "[Signal 1]");
  assert.equal(byId.jobs_processed!.text, "Jobs processed by order workers fell from 5 jobs/s to zero at 17:17 UTC and has stayed there.");
  assert.equal(byId.payments_p95!.summary.status, "steady");
  assert.equal(byId.db_pool!.summary.status, "steady");
  assert.equal(byId.checkout_p95!.summary.direction, "up");
  assert.equal(byId.queue_depth!.summary.direction, "up");
  // Workers stop and checkout times out 30 s later: too close to call an order.
  assert.match(e.sequence!, /^All moved within a minute of each other: jobs processed by order workers \[Signal 1\], .* and .* together at 17:17 UTC\.$/);
});

test("payments-slow: payments and workers move first together; checkout follows later", async () => {
  const { incident, alerts } = fixtureIncident();
  const e = await gatherEvidence({ incident, alerts, prometheus: createPrometheusClient(await fake(paymentsSlow(ALERT_START_S))), nowMs: NOW_MS });
  const [first, ...rest] = e.sequence!.replace(/^First to move: /, "").split("; then ");
  assert.match(first!, /payments p95 latency/);
  assert.match(first!, /together at 17:15 UTC/);
  assert.match(rest.join(" "), /checkout p95 latency \[Signal \d\].* 17:17 UTC/);
});

test("a peak is mentioned only when the value has really come down from it", async () => {
  const { incident, alerts } = fixtureIncident();
  const e = await gatherEvidence({ incident, alerts, prometheus: createPrometheusClient(await fake(workersStall(ALERT_START_S))), nowMs: NOW_MS });
  assert.doesNotMatch(e.signals.find((s) => s.id === "checkout_p95")!.text, /peak/);
});

test("payments-slow: payments latency is the first signal, and workers slow without stopping", async () => {
  const { incident, alerts } = fixtureIncident();
  const prometheus = createPrometheusClient(await fake(paymentsSlow(ALERT_START_S)));
  const e = await gatherEvidence({ incident, alerts, prometheus, nowMs: NOW_MS });

  const first = e.signals[0]!;
  const workers = e.signals.find((s) => s.id === "jobs_processed")!;
  assert.ok(first.id === "payments_p95" || first.id === "jobs_processed", `first was ${first.id}`);
  assert.equal(e.signals.find((s) => s.id === "payments_p95")!.summary.onsetAt, ALERT_START_S - 420);
  assert.equal(workers.summary.zeroSince, null, "workers slowed, they did not stop");
  assert.match(workers.text, /fell from 5 jobs\/s to 1\.\d jobs\/s/);
});

test("the two faults read differently, which is the point", async () => {
  const { incident, alerts } = fixtureIncident();
  const stall = await gatherEvidence({ incident, alerts, prometheus: createPrometheusClient(await fake(workersStall(ALERT_START_S))), nowMs: NOW_MS });
  const slow = await gatherEvidence({ incident, alerts, prometheus: createPrometheusClient(await fake(paymentsSlow(ALERT_START_S))), nowMs: NOW_MS });
  const status = (e: typeof stall, id: string) => e.signals.find((s) => s.id === id)!.summary;

  assert.equal(status(stall, "payments_p95").status, "steady");
  assert.equal(status(slow, "payments_p95").status, "changed");
  assert.notEqual(status(stall, "jobs_processed").zeroSince, null);
  assert.equal(status(slow, "jobs_processed").zeroSince, null);
});

test("render gives one tagged line per fact", async () => {
  const { incident, alerts } = fixtureIncident();
  const e = await gatherEvidence({ incident, alerts, prometheus: createPrometheusClient(await fake(workersStall(ALERT_START_S))), nowMs: NOW_MS });
  const lines = renderEvidence(e).split("\n");
  assert.equal(lines.length, 1 + SIGNALS.length + 1);
  assert.match(lines[0]!, /^\[Alert\] /);
  lines.slice(1, 1 + SIGNALS.length).forEach((l, i) => assert.ok(l.startsWith(`[Signal ${i + 1}] `), l));
});

test("a query Prometheus refuses becomes a fact saying so; the others still arrive", async () => {
  const { incident, alerts } = fixtureIncident();
  const prometheus = createPrometheusClient(await fake(workersStall(ALERT_START_S)));
  const specs = [SIGNALS[0]!, { ...SIGNALS[1]!, id: "broken", label: "Broken signal", query: "syntax_error(" }];
  const e = await gatherEvidence({ incident, alerts, prometheus, nowMs: NOW_MS, specs });

  const broken = e.signals.find((s) => s.id === "broken")!;
  assert.equal(broken.error, "bad_data: parse error: unexpected identifier");
  assert.equal(broken.text, "Could not read broken signal: bad_data: parse error: unexpected identifier.");
  assert.equal(e.signals.at(-1)!.id, "broken", "failures sort last");
  assert.equal(e.signals.find((s) => s.id === "checkout_p95")!.summary.status, "changed");
});

test("Prometheus down: every signal says it could not be read, and nothing throws", async () => {
  const { incident, alerts } = fixtureIncident();
  const prometheus = createPrometheusClient("http://127.0.0.1:1", 1000);
  const e = await gatherEvidence({ incident, alerts, prometheus, nowMs: NOW_MS });
  assert.equal(e.signals.length, SIGNALS.length);
  assert.ok(e.signals.every((s) => s.error?.startsWith("cannot reach Prometheus")));
  assert.equal(e.sequence, null);
});

test("the client drops NaN points and refuses non-matrix answers", async () => {
  const nanUrl = await fake((_q, t) => (t % 30 === 0 ? NaN : 1));
  const points = await createPrometheusClient(nanUrl).queryRange("queue_depth", 0, 120, 15);
  assert.ok(points.length > 0 && points.every((p) => Number.isFinite(p.v)));

  const empty = await createPrometheusClient(await fake(() => null)).queryRange("queue_depth", 0, 120, 15);
  assert.deepEqual(empty, []);

  await assert.rejects(createPrometheusClient(nanUrl).queryRange("syntax_error(", 0, 120, 15), PrometheusError);
});

test("a resolved incident's window stops five minutes after it resolved", async () => {
  const { incident, alerts } = fixtureIncident();
  const resolved = { ...incident, status: "resolved" as const, resolvedAt: "2026-12-05T17:24:10.000Z" };
  const e = await gatherEvidence({
    incident: resolved,
    alerts,
    prometheus: createPrometheusClient(await fake(workersStall(ALERT_START_S))),
    nowMs: Date.parse("2026-12-06T09:00:00Z"),
  });
  assert.equal(e.window.endS, Date.parse("2026-12-05T17:29:10Z") / 1000);
});
