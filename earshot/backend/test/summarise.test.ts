import { test } from "node:test";
import assert from "node:assert/strict";
import type { Point } from "../src/evidence/prometheus.ts";
import { SIGNALS, formatValue, type SignalSpec } from "../src/evidence/signals.ts";
import { describe, summarise } from "../src/evidence/summarise.ts";

const S = Date.parse("2026-12-04T20:44:00Z") / 1000; // alert started firing
const spec = (id: string): SignalSpec => SIGNALS.find((s) => s.id === id)!;

/** Points every 15 s from 30 minutes before the alert to `untilS` after it. */
function series(fn: (t: number) => number | null, untilS = 120): Point[] {
  const out: Point[] = [];
  for (let t = S - 1800; t <= S + untilS; t += 15) {
    const v = fn(t);
    if (v !== null) out.push({ t, v });
  }
  return out;
}

test("a flat series is steady", () => {
  const s = summarise(series(() => 0.4), S, spec("payments_p95"));
  assert.equal(s.status, "steady");
  assert.equal(describe(spec("payments_p95"), s), "Payments p95 latency is steady at about 0.4 s.");
});

test("noise inside the band is not a change", () => {
  const s = summarise(series((t) => 0.18 + (t % 30 === 0 ? 0.04 : -0.04)), S, spec("checkout_p95"));
  assert.equal(s.status, "steady");
});

test("a single bad sample is not a change; a sustained one is", () => {
  const blip = summarise(series((t) => (t === S - 600 ? 9 : 0.2)), S, spec("checkout_p95"));
  assert.equal(blip.status, "steady");

  const rise = summarise(series((t) => (t < S - 270 ? 0.2 : 9.6)), S, spec("checkout_p95"));
  assert.equal(rise.status, "changed");
  assert.equal(rise.direction, "up");
  assert.equal(rise.onsetAt, S - 270);
  assert.equal(
    describe(spec("checkout_p95"), rise),
    "Checkout p95 latency rose from 0.2 s to 9.6 s, starting around 20:39 UTC.",
  );
});

test("a rate that falls to zero says when, and that it stayed there", () => {
  const s = summarise(series((t) => (t < S - 300 ? 5 : 0)), S, spec("jobs_processed"));
  assert.equal(s.zeroSince, S - 300);
  assert.equal(
    describe(spec("jobs_processed"), s),
    "Jobs processed by order workers fell from 5 jobs/s to zero at 20:39 UTC and has stayed there.",
  );
});

test("a fall that does not reach zero is a plain fall", () => {
  const s = summarise(series((t) => (t < S - 420 ? 5 : 1.6)), S, spec("jobs_processed"));
  assert.equal(s.zeroSince, null);
  assert.equal(
    describe(spec("jobs_processed"), s),
    "Jobs processed by order workers fell from 5 jobs/s to 1.6 jobs/s, starting around 20:37 UTC.",
  );
});

test("a spike that has passed is reported as passed", () => {
  const s = summarise(series((t) => (t >= S - 400 && t < S - 100 ? 0.95 : 0.3)), S, spec("db_pool"));
  assert.equal(s.recovered, true);
  assert.match(describe(spec("db_pool"), s), /^Database pool in use spiked to 95% at 20:3\d UTC and is back to 30%\.$/);
});

test("the peak is mentioned only when the value has come well down from it", () => {
  const s = summarise(series((t) => (t < S - 300 ? 2 : t < S ? 2000 : 900)), S, spec("queue_depth"));
  assert.match(describe(spec("queue_depth"), s), /rose from 2 jobs to 900 jobs, starting around 20:39 UTC \(peak 2,000 jobs at 20:39 UTC\)\.$/);
});

test("no points means no data, said plainly", () => {
  const s = summarise([], S, spec("checkout_p95"));
  assert.equal(s.status, "no-data");
  assert.equal(describe(spec("checkout_p95"), s), "No data for checkout p95 latency in this window.");
});

test("a short window still finds a baseline", () => {
  const points: Point[] = [];
  for (let t = S - 120; t <= S + 60; t += 15) points.push({ t, v: t < S - 60 ? 0.2 : 8 });
  const s = summarise(points, S, spec("checkout_p95"));
  assert.equal(s.status, "changed");
  assert.equal(s.baseline, 0.2);
});

test("values are written the way people say them", () => {
  assert.equal(formatValue(0.183, "seconds"), "0.18 s");
  assert.equal(formatValue(12.4, "seconds"), "12 s");
  assert.equal(formatValue(0.004, "ratio"), "0.4%");
  assert.equal(formatValue(0.92, "ratio"), "92%");
  assert.equal(formatValue(2311.6, "jobs"), "2,312 jobs");
  assert.equal(formatValue(0.001, "jobs_per_second"), "0 jobs/s");
  assert.equal(formatValue(4.87, "jobs_per_second"), "4.9 jobs/s");
});
