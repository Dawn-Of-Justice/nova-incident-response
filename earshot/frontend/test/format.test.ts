import { test } from "node:test";
import assert from "node:assert/strict";
import { describeShare, formatDuration, formatShare, formatTime, safeHref, withOffset } from "../src/format.ts";

test("durations: a missing value is a dash, never zero", () => {
  assert.equal(formatDuration(null), "–");
  assert.equal(formatDuration(undefined), "–");
  assert.equal(formatDuration(Number.NaN), "–");
  assert.equal(formatDuration(0), "0 ms");
});

test("durations read naturally", () => {
  assert.equal(formatDuration(400), "400 ms");
  assert.equal(formatDuration(4200), "4.2 s");
  assert.equal(formatDuration(42_000), "42 s");
  assert.equal(formatDuration(125_000), "2 m 05 s");
  assert.equal(formatDuration(3_720_000), "1 h 02 m");
});

test("share: null is a dash, not 0%", () => {
  assert.equal(formatShare(null), "–");
  assert.equal(formatShare(0), "0%");
  assert.equal(formatShare(0.75), "75%");
});

test("describeShare says what is missing", () => {
  assert.equal(describeShare({ eligible: 0, before: 0, share: null, noResponderYet: 2 }), "No responder seen yet");
  assert.equal(describeShare({ eligible: 0, before: 0, share: null, noResponderYet: 0 }), "No incidents yet");
  assert.equal(describeShare({ eligible: 4, before: 3, share: 0.75, noResponderYet: 0 }), "3 of 4 (75%)");
});

test("times: missing or unreadable is a dash", () => {
  assert.equal(formatTime(null), "–");
  assert.equal(formatTime("garbage"), "–");
  assert.notEqual(formatTime("2026-12-06T10:00:00.000Z", "en-GB"), "–");
  assert.equal(withOffset(null, 5), "–");
  assert.match(withOffset("2026-12-06T10:00:05.000Z", 4200), /\(\+4\.2 s\)$/);
});

test("only http(s) links are links", () => {
  assert.equal(safeHref("javascript:alert(1)"), null);
  assert.equal(safeHref("data:text/html,x"), null);
  assert.equal(safeHref(null), null);
  assert.equal(safeHref("https://discord.com/channels/1/2/3"), "https://discord.com/channels/1/2/3");
});
