import { test } from "node:test";
import assert from "node:assert/strict";
import { deployLines, nextStepFor, suspectDeploy, type Deploy } from "../src/evidence/changes.ts";
import { happeningForDisplay, incidentButtons, toMessage } from "../src/discord/format.ts";
import { heardIn, shortDiagnosis } from "../src/discord/bot.ts";
import type { Briefing } from "../src/agent/briefing.ts";
import type { Incident } from "../src/intake/store.ts";

// Incident #8: v47 out, rolled back to v46, v48 out again just before the alert.
const DEPLOYS: Deploy[] = [
  { id: "a", service: "checkout-api", version: "v47", at: "2026-12-06T15:40:00Z", author: "arjun", summary: "Order validation moved to the new pricing rules client" },
  { id: "b", service: "checkout-api", version: "v46", at: "2026-12-06T15:40:30Z", author: "arjun", summary: "Rollback of v47 to v46", rollback_of: "a" },
  { id: "c", service: "checkout-api", version: "v48", at: "2026-12-06T15:43:00Z", author: "arjun", summary: "Order validation moved to the new pricing rules client" },
  { id: "d", service: "payments-gateway", version: "v7", at: "2026-12-06T14:30:00Z" },
];
const ALERT = "2026-12-06T15:43:30Z";

test("releases close together are one line, without the rollbacks; other services follow", () => {
  const lines = deployLines(DEPLOYS, ALERT, "checkout-api");
  assert.equal(lines.length, 2);
  assert.equal(
    lines[0],
    'checkout-api: v47 deployed at 15:40 UTC, then v48 at 15:43 UTC; the last just before the alert: "Order validation moved to the new pricing rules client". [Deploy]',
  );
  assert.match(lines[1]!, /^payments-gateway v7 was deployed at 14:30 UTC, 74 minutes before the alert \(a different service/);
});

test("a busy afternoon is one short line: how many releases and the latest; reverts are not shown", () => {
  const day: Deploy[] = [];
  for (let i = 0; i < 12; i++) day.push({ id: `r${i}`, service: "checkout-api", version: `v${44 + i}`, at: `2026-12-06T16:${String(i * 2).padStart(2, "0")}:00Z`, author: "arjun", summary: `change ${i}` });
  day.push({ id: "rb", service: "checkout-api", version: "v53", at: "2026-12-06T16:25:00Z", rollback_of: "r11", summary: "Rollback" });
  day.push({ id: "rv", service: "checkout-api", version: "v56", at: "2026-12-06T16:26:00Z", author: "tinkerbotics-nova[bot]", summary: 'Revert "Fix pricing rules client"' });
  const [line, ...rest] = deployLines(day, "2026-12-06T16:35:00Z", "checkout-api");
  assert.equal(rest.length, 0);
  assert.equal(line, 'checkout-api: 12 releases between 16:00 UTC and 16:22 UTC; the latest, v55, 13 minutes before the alert: "change 11". [Deploy]');
  assert.doesNotMatch(line!, /revert|roll/i);
});

test("a release just before the alert is the suspect, with the version to roll back to", () => {
  const s = suspectDeploy(DEPLOYS, ALERT, "checkout-api")!;
  assert.deepEqual(s, { service: "checkout-api", version: "v48", previous: "v46", at: "2026-12-06T15:43:00Z" });
  assert.match(nextStepFor(s), /^checkout-api v48 went out shortly before the alert: roll it back to v46 .*Fix this/);
  assert.equal(suspectDeploy(DEPLOYS, "2026-12-06T17:30:00Z", "checkout-api"), null, "over an hour before: not a suspect");
  assert.equal(suspectDeploy(DEPLOYS.slice(0, 2), ALERT, "checkout-api"), null, "the last release was a rollback");
});

test("the briefing reads alert, what changed, what moved, then one Normal line", () => {
  const shown = happeningForDisplay([
    "Firing since 15:43 UTC. [Alert]",
    "Share of checkout requests failing rose from 0% to 15%. [Signal 1]",
    "Checkout p95 latency is steady at about 0.31 s. [Signal 2]",
    "Order queue depth is steady at about 0 jobs. [Signal 3]",
    "checkout-api v48 was deployed by arjun at 15:43 UTC, just before the alert. [Deploy]",
    "checkout-api logged “TypeError” 12 times at 15:44 UTC. [Logs]",
  ]);
  assert.deepEqual(shown, [
    "Firing since 15:43 UTC. [Alert]",
    "checkout-api v48 was deployed by arjun at 15:43 UTC, just before the alert. [Deploy]",
    "checkout-api logged “TypeError” 12 times at 15:44 UTC. [Logs]",
    "Share of checkout requests failing rose from 0% to 15%. [Signal 1]",
    "Normal: checkout p95 latency (about 0.31 s) [Signal 2]; order queue depth (about 0 jobs) [Signal 3].",
  ]);
});

const incident = (status: "firing" | "resolved"): Incident =>
  ({ id: 8, status, alertname: "CheckoutErrorsHigh", service: "checkout-api", startedAt: ALERT, alertReceivedAt: ALERT, resolvedAt: status === "resolved" ? "2026-12-06T16:10:00Z" : null, briefingPostedAt: ALERT }) as Incident;

const briefing: Briefing = {
  kind: "full",
  sections: { "What is happening": ["Firing. [Alert]"], "First check now": ["Recent deploys of checkout-api in the hour before the alert. [rb-checkout-errors-v1]"] },
  stillOpen: [],
  sources: [],
  nextStep: "checkout-api v48 went out shortly before the alert: roll it back to v46. [Deploy]",
  rollback: { service: "checkout-api", from: "v48", to: "v46" },
};

test("a firing briefing has a next step and buttons; the runbook's 'check deploys' says it is done", () => {
  const m = toMessage(incident("firing"), briefing);
  const fields = m.embeds[0]!.fields;
  assert.deepEqual(fields.map((f) => f.name), ["What is happening", "Suggested next step", "First check now"]);
  assert.equal(fields[2]!.value, "• Recent deploys: listed above. [rb-checkout-errors-v1]");
  assert.deepEqual(m.components![0]!.components.map((b) => [b.label, b.custom_id]), [
    ["Fix this", "inc:fix:8"],
    ["Roll back to v46", "inc:rollback:8:checkout-api:v48:v46"],
    ["Resolve", "inc:resolve:8"],
  ]);
});

test("without a rollback the second button raises a CR; a resolved briefing has no buttons or next step", () => {
  const { rollback: _r, nextStep: _n, ...plain } = briefing;
  assert.equal(incidentButtons(incident("firing"), plain)[0]!.components[1]!.custom_id, "inc:cr:8");
  const m = toMessage(incident("resolved"), briefing);
  assert.deepEqual(m.components, []);
  assert.ok(!m.embeds[0]!.fields.some((f) => f.name === "Suggested next step"));
});

test("the PR card keeps whole sentences; a mixed-language transcript says which language", () => {
  const long = "The checkout-api is failing with a TypeError. ".repeat(3) + "x".repeat(400);
  const short = shortDiagnosis(long);
  assert.ok(short.length <= 320 && short.endsWith("TypeError."));
  assert.equal(shortDiagnosis("Short."), "Short.");
  assert.equal(heardIn("റിവ്യൂവിനെ വെയിറ്റ് ചെയ്യ"), "Malayalam");
  assert.equal(heardIn("Nova, what changed?"), null);
});
