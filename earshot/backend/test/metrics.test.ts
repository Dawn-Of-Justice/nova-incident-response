import { test } from "node:test";
import assert from "node:assert/strict";
import { baselineFromEnv, stats, summarise, timingsFor } from "../src/metrics/metrics.ts";
import type { Incident } from "../src/intake/store.ts";

function incident(id: number, over: Partial<Incident> = {}): Incident {
  return {
    id,
    groupKey: `g${id}`,
    service: "checkout-api",
    alertname: "CheckoutTimeoutsHigh",
    status: "firing",
    startedAt: "2026-12-06T10:00:00.000Z",
    resolvedAt: null,
    discordMessageId: null,
    geSession: null,
    alertReceivedAt: "2026-12-06T10:00:00.000Z",
    briefingPostedAt: null,
    firstResponderSeenAt: null,
    firstFollowupAt: null,
    ...over,
  };
}

const at = (seconds: number) => new Date(Date.parse("2026-12-06T10:00:00.000Z") + seconds * 1000).toISOString();

test("timings: each duration runs from the alert being received", () => {
  const t = timingsFor(
    incident(1, { briefingPostedAt: at(4), firstResponderSeenAt: at(60), firstFollowupAt: at(95), resolvedAt: at(600), status: "resolved" }),
  );
  assert.equal(t.alertToBriefingMs, 4000);
  assert.equal(t.alertToFirstResponderMs, 60_000);
  assert.equal(t.alertToFirstFollowupMs, 95_000);
  assert.equal(t.alertToFirstVerifiedCheckMs, 95_000);
  assert.equal(t.alertToResolvedMs, 600_000);
  assert.equal(t.briefingBeforeResponder, true);
  assert.deepEqual(t.warnings, []);
});

test("timings: missing timestamps are null, not zero", () => {
  const t = timingsFor(incident(1));
  assert.equal(t.alertToBriefingMs, null);
  assert.equal(t.alertToFirstResponderMs, null);
  assert.equal(t.alertToFirstFollowupMs, null);
  assert.equal(t.alertToFirstVerifiedCheckMs, null);
  assert.equal(t.alertToResolvedMs, null);
  assert.equal(t.briefingBeforeResponder, null, "no responder yet: undecided");
});

test("timings: a responder with no briefing counts as not before; same instant counts as before", () => {
  assert.equal(timingsFor(incident(1, { firstResponderSeenAt: at(30) })).briefingBeforeResponder, false);
  assert.equal(timingsFor(incident(1, { briefingPostedAt: at(30), firstResponderSeenAt: at(30) })).briefingBeforeResponder, true);
  assert.equal(timingsFor(incident(1, { briefingPostedAt: at(31), firstResponderSeenAt: at(30) })).briefingBeforeResponder, false);
});

test("timings: unreadable or out-of-order timestamps give null and a warning", () => {
  const garbled = timingsFor(incident(1, { briefingPostedAt: "not a date", firstResponderSeenAt: at(10) }));
  assert.equal(garbled.alertToBriefingMs, null);
  assert.equal(garbled.briefingBeforeResponder, null, "cannot tell");
  assert.match(garbled.warnings.join(" "), /briefing: timestamp could not be read/);

  const early = timingsFor(incident(1, { firstFollowupAt: at(-5) }));
  assert.equal(early.alertToFirstFollowupMs, null);
  assert.equal(early.warnings.length, 1);
});

test("summary: the share is over incidents with a responder; none yet is null, not 0%", () => {
  const empty = summarise([]);
  assert.equal(empty.briefingBeforeResponder.share, null);
  assert.equal(empty.alertToBriefing.medianMs, null);

  const noResponders = summarise([incident(1, { briefingPostedAt: at(5) })]);
  assert.equal(noResponders.briefingBeforeResponder.share, null);
  assert.equal(noResponders.briefingBeforeResponder.noResponderYet, 1);

  const s = summarise([
    incident(1, { briefingPostedAt: at(5), firstResponderSeenAt: at(40) }), // before
    incident(2, { briefingPostedAt: at(5), firstResponderSeenAt: at(3) }), // responder first
    incident(3, { firstResponderSeenAt: at(20) }), // responder, no briefing
    incident(4, { briefingPostedAt: at(5) }), // no responder yet: left out
    incident(5, { briefingPostedAt: at(5), firstResponderSeenAt: at(9), status: "resolved", resolvedAt: at(100) }), // before
  ]);
  const b = s.briefingBeforeResponder;
  assert.deepEqual([b.eligible, b.before, b.notBefore, b.noBriefing, b.noResponderYet], [4, 2, 2, 1, 1]);
  assert.equal(b.share, 0.5);
  assert.deepEqual(s.incidents, { total: 5, open: 4, resolved: 1 });
});

test("summary: duration stats use only incidents that have the value", () => {
  const s = summarise([
    incident(1, { briefingPostedAt: at(2) }),
    incident(2, { briefingPostedAt: at(4) }),
    incident(3, { briefingPostedAt: at(9) }),
    incident(4), // no briefing: not a zero
  ]);
  assert.equal(s.alertToBriefing.n, 3);
  assert.equal(s.alertToBriefing.medianMs, 4000);
  assert.equal(s.alertToBriefing.minMs, 2000);
  assert.equal(s.alertToBriefing.maxMs, 9000);
  assert.equal(s.alertToBriefing.meanMs, 5000);
  assert.equal(stats([1000, 3000]).medianMs, 2000, "even count: mean of the middle two");
});

test("first verified check: a labelled proxy, baseline 'not measured', no comparison invented", () => {
  const s = summarise([incident(1, { firstFollowupAt: at(90) }), incident(2, { firstFollowupAt: at(30) })]);
  const v = s.firstVerifiedCheck;
  assert.equal(v.basis, "first-followup-proxy");
  assert.match(v.basisNote, /proxy/);
  assert.equal(v.earshot.medianMs, 60_000);
  assert.equal(v.baseline.measured, false);
  assert.equal(v.baseline.seconds, null);
  assert.equal(v.baseline.source, "not measured");
  assert.equal(v.medianImprovementMs, null);
});

test("first verified check: a configured baseline gives a difference only when Earshot has a number too", () => {
  const baseline = baselineFromEnv({ MANUAL_TRIAGE_BASELINE_S: "300" });
  assert.deepEqual(baseline, { seconds: 300, source: "MANUAL_TRIAGE_BASELINE_S" });
  const s = summarise([incident(1, { firstFollowupAt: at(100) })], baseline);
  assert.equal(s.firstVerifiedCheck.baseline.measured, true);
  assert.equal(s.firstVerifiedCheck.medianImprovementMs, 200_000);
  assert.equal(summarise([incident(1)], baseline).firstVerifiedCheck.medianImprovementMs, null);
});

test("baseline from env: only a positive number counts", () => {
  for (const bad of ["", "  ", undefined]) assert.equal(baselineFromEnv({ MANUAL_TRIAGE_BASELINE_S: bad }).seconds, null);
  for (const bad of ["abc", "0", "-5", "NaN", "Infinity"]) {
    const b = baselineFromEnv({ MANUAL_TRIAGE_BASELINE_S: bad });
    assert.equal(b.seconds, null, bad);
    assert.match(b.source, /^not measured/);
  }
});
