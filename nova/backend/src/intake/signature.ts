// Grafana webhook HMAC check (contract section 2).
//
// Grafana signs with HMAC-SHA256 and sends the hex digest in X-Grafana-Alerting-Signature.
// With a timestamp header configured, the signed string is `timestamp + ":" + body` and the
// timestamp is Unix seconds. Open question Q5: confirm the signed string on one real request;
// until then the mode is a setting.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { SignatureMode } from "../config.ts";

export const SIGNATURE_HEADER = "x-grafana-alerting-signature";
export const TIMESTAMP_HEADER = "x-grafana-alerting-timestamp";

export interface SignatureInput {
  rawBody: Buffer;
  signature: string | undefined;
  timestamp: string | undefined;
  secret: string;
  mode: SignatureMode;
  maxSkewSeconds: number;
  nowMs?: number;
}

export type SignatureResult =
  | { ok: true }
  | { ok: false; reason: "missing-signature" | "missing-timestamp" | "bad-timestamp" | "stale-timestamp" | "mismatch" };

export function sign(rawBody: Buffer, secret: string, timestamp?: string): string {
  const hmac = createHmac("sha256", secret);
  if (timestamp !== undefined) hmac.update(`${timestamp}:`);
  hmac.update(rawBody);
  return hmac.digest("hex");
}

export function verifySignature(input: SignatureInput): SignatureResult {
  const { rawBody, signature, timestamp, secret, mode, maxSkewSeconds } = input;
  if (!signature) return { ok: false, reason: "missing-signature" };

  let signedTimestamp: string | undefined;
  if (mode === "timestamp") {
    if (!timestamp) return { ok: false, reason: "missing-timestamp" };
    if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: "bad-timestamp" };
    const nowSeconds = (input.nowMs ?? Date.now()) / 1000;
    // Reject old requests (replays) and ones too far in the future (clock trouble).
    if (Math.abs(nowSeconds - Number(timestamp)) > maxSkewSeconds) {
      return { ok: false, reason: "stale-timestamp" };
    }
    signedTimestamp = timestamp;
  }

  const expected = Buffer.from(sign(rawBody, secret, signedTimestamp), "hex");
  const given = /^[0-9a-f]+$/i.test(signature) ? Buffer.from(signature, "hex") : Buffer.alloc(0);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: "mismatch" };
  }
  return { ok: true };
}
