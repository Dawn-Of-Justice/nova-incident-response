import { test } from "node:test";
import assert from "node:assert/strict";
import { sign, verifySignature } from "../src/intake/signature.ts";
import { fixtureBytes, TEST_SECRET } from "./helpers.ts";

// A fixed clock, so the five-minute edges never depend on when the test runs.
const NOW_S = 1_800_000_000;
const nowSeconds = (offset = 0) => String(NOW_S + offset);

const body = fixtureBytes("alert-firing.json");
const base = { secret: TEST_SECRET, mode: "timestamp" as const, maxSkewSeconds: 300, nowMs: NOW_S * 1000 };

test("accepts a body signed with the current timestamp", () => {
  const timestamp = nowSeconds();
  const result = verifySignature({ ...base, rawBody: body, timestamp, signature: sign(body, TEST_SECRET, timestamp) });
  assert.deepEqual(result, { ok: true });
});

test("rejects a changed body", () => {
  const timestamp = nowSeconds();
  const signature = sign(body, TEST_SECRET, timestamp);
  const changed = Buffer.from(body.toString("utf8").replace("checkout-api", "checkout-apx"));
  assert.deepEqual(verifySignature({ ...base, rawBody: changed, timestamp, signature }), { ok: false, reason: "mismatch" });
});

test("rejects a signature made with another secret", () => {
  const timestamp = nowSeconds();
  const signature = sign(body, "some-other-secret", timestamp);
  assert.deepEqual(verifySignature({ ...base, rawBody: body, timestamp, signature }), { ok: false, reason: "mismatch" });
});

test("rejects a timestamp older than five minutes, even when correctly signed", () => {
  const timestamp = nowSeconds(-301);
  const signature = sign(body, TEST_SECRET, timestamp);
  assert.deepEqual(verifySignature({ ...base, rawBody: body, timestamp, signature }), { ok: false, reason: "stale-timestamp" });
});

test("rejects a timestamp far in the future", () => {
  const timestamp = nowSeconds(301);
  const signature = sign(body, TEST_SECRET, timestamp);
  assert.deepEqual(verifySignature({ ...base, rawBody: body, timestamp, signature }), { ok: false, reason: "stale-timestamp" });
});

test("rejects a swapped timestamp (the timestamp is part of what is signed)", () => {
  const signature = sign(body, TEST_SECRET, nowSeconds(-10));
  assert.deepEqual(verifySignature({ ...base, rawBody: body, timestamp: nowSeconds(), signature }), { ok: false, reason: "mismatch" });
});

test("rejects missing headers and junk values", () => {
  const timestamp = nowSeconds();
  const signature = sign(body, TEST_SECRET, timestamp);
  assert.deepEqual(verifySignature({ ...base, rawBody: body, timestamp, signature: undefined }), { ok: false, reason: "missing-signature" });
  assert.deepEqual(verifySignature({ ...base, rawBody: body, timestamp: undefined, signature }), { ok: false, reason: "missing-timestamp" });
  assert.deepEqual(verifySignature({ ...base, rawBody: body, timestamp: "yesterday", signature }), { ok: false, reason: "bad-timestamp" });
  assert.deepEqual(verifySignature({ ...base, rawBody: body, timestamp, signature: "not-hex!" }), { ok: false, reason: "mismatch" });
});

test("body mode signs the body alone and ignores the timestamp header", () => {
  const signature = sign(body, TEST_SECRET);
  const result = verifySignature({ ...base, mode: "body", rawBody: body, timestamp: undefined, signature });
  assert.deepEqual(result, { ok: true });
});
