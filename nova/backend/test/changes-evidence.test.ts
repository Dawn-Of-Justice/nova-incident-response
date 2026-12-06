import { test } from "node:test";
import assert from "node:assert/strict";
import { deployLines, gatherChanges, groupErrors, logLines, type Deploy, type LogLine } from "../src/evidence/changes.ts";
import { parseGrafanaPayload } from "../src/intake/grafana.ts";
import { applyPayload } from "../src/intake/intake.ts";
import { IncidentStore } from "../src/intake/store.ts";
import { createPipeline, type Delivery } from "../src/pipeline.ts";
import type { Briefing } from "../src/agent/briefing.ts";
import { fixtureJson } from "./helpers.ts";

const line = (at: string, text: string): LogLine => ({ at, service: "checkout-api", text });
const TYPE_ERROR = (id: string, ms: number) =>
  `2026-12-06T14:41:0${ms}.000Z ERROR checkout-api POST /orders 500 ${ms}ms order=ord_${id} error="TypeError: Cannot read properties of undefined (reading 'free_delivery_from_paise')" at="delivery (file:///app/src/pricing-rules.js:18:27) < applyRegionalPricing (file:///app/src/pricing-rules.js:28:15)"`;

test("errors are grouped by what they say; normal declines at INFO are not errors", () => {
  const groups = groupErrors([
    line("2026-12-06T14:41:01Z", TYPE_ERROR("a1b2c3d4", 1)),
    line("2026-12-06T14:41:05Z", TYPE_ERROR("e5f6a7b8", 5)),
    line("2026-12-06T14:41:03Z", `2026-12-06T14:41:03.000Z INFO  checkout-api POST /orders 402 order=ord_x error="issuer declined"`),
    line("2026-12-06T14:37:00Z", `2026-12-06T14:37:00.000Z ERROR checkout-api POST /orders 500 error="error: could not extend file \\"base/16384/16385\\": No space left on device" at="async file:///app/src/checkout-api.js:143:22"`),
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0]!.count, 2, "two orders, same bug: one group");
  assert.match(groups[0]!.example, /^TypeError: .* at delivery \(file:\/\/\/app\/src\/pricing-rules\.js:18:27\)$/, "the first stack frame only");
  assert.equal(groups[0]!.first, "2026-12-06T14:41:01Z");
  assert.match(groups[1]!.example, /could not extend file "base\/16384\/16385": No space left on device/, "escaped quotes kept");
  const [l] = logLines(groups, "checkout-api", "2026-12-06T14:30:00Z");
  assert.match(l!, /^checkout-api logged “TypeError: .* at delivery \(src\/pricing-rules\.js:18:27\)” 2 times between 14:41 UTC and 14:41 UTC\. \[Logs\]$|at 14:41 UTC\. \[Logs\]$/);
});

test("deploys are told relative to the alert, newest first; none at all is said too (it rules a cause out)", () => {
  const deploys: Deploy[] = [
    { id: "dep-checkout-api-v41", service: "checkout-api", version: "v41", at: "2026-12-06T13:00:00Z", author: "arjun", summary: "Checkout copy" },
    { id: "dep-checkout-api-v42", service: "checkout-api", version: "v42", at: "2026-12-06T14:40:00Z", author: "arjun", summary: "Order validation moved to the new pricing rules client" },
    { id: "dep-payments-gateway-v7", service: "payments-gateway", version: "v7", at: "2026-12-06T14:20:00Z" },
  ];
  const lines = deployLines(deploys, "2026-12-06T14:41:00Z", "checkout-api");
  assert.equal(lines[0], 'checkout-api v42 was deployed by arjun at 14:40 UTC, just before the alert: "Order validation moved to the new pricing rules client". [Deploy]');
  assert.match(lines[1]!, /^payments-gateway v7 was deployed at 14:20 UTC, 21 minutes before the alert \(a different service from the alert's\)\. \[Deploy\]$/);
  assert.match(deployLines([{ id: "r", service: "checkout-api", version: "v41", at: "2026-12-06T14:50:00Z", rollback_of: "dep-checkout-api-v42" }], "2026-12-06T14:41:00Z", "checkout-api")[0]!, /^No new releases of any service in the 2 hours before the alert, or since\. \[Deploy\]$/, "a rollback alone is not shown");
  assert.deepEqual(deployLines([], "2026-12-06T14:41:00Z", "checkout-api"), ["No deploys of any service in the 2 hours before the alert. [Deploy]"]);
});

test("a slow or failing source is left out instead of holding up the briefing", async () => {
  const out = await gatherChanges({
    incident: { service: "checkout-api", startedAt: "2026-12-06T14:41:00Z", resolvedAt: null },
    deploys: { deploys: () => new Promise(() => {}) },
    logs: { lines: async () => { throw new Error("403"); } },
    nowMs: Date.parse("2026-12-06T14:45:00Z"),
    budgetMs: 50,
  });
  assert.deepEqual(out, { lines: [], sources: [] });
});

test("the briefing shows what changed and what the service logged, with their sources", async () => {
  const store = new IncidentStore(":memory:");
  const posted: unknown[] = [];
  const delivery: Delivery = { post: async (m) => (posted.push(m), "m1"), edit: async () => {}, postInThread: async () => {} };
  const pipeline = createPipeline({
    store,
    prometheus: { queryRange: async () => [] } as never,
    delivery,
    log: () => {},
    now: () => new Date("2026-12-05T17:30:00Z"),
    observe: {
      deploys: { deploys: async () => [{ id: "d", service: "checkout-api", version: "v42", at: "2026-12-05T17:20:00Z", author: "arjun", summary: "new pricing client" }] },
      logs: { lines: async () => [line("2026-12-05T17:21:00Z", TYPE_ERROR("aa11bb22", 1))] },
    },
  });
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json"))));
  const b = JSON.parse(store.getBriefing(1)!) as Briefing;
  const happening = b.sections["What is happening"]!.join("\n");
  assert.match(happening, /checkout-api v42 was deployed by arjun at 17:20 UTC.*\[Deploy\]/);
  assert.match(happening, /checkout-api logged “TypeError: .*pricing-rules\.js:18:27\)” 1 time .*\[Logs\]/);
  assert.ok(b.sources.some((s) => s.tag === "[Deploy]") && b.sources.some((s) => s.tag === "[Logs]"));
  const answer = (await pipeline.ask("what changed?", "u1"))!;
  assert.match(answer.text, /What changed, and what the logs say:/);
});
