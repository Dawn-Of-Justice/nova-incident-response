// Signs a fixture the way Grafana would and posts it to a running Earshot.
// Usage: npm run send -- alert-firing.json [--now] [http://localhost:3001]
//   --now  moves startsAt to the moment `npm run fake-prometheus` was started (or now) and
//          endsAt to now, so the evidence lines up with the fake Prometheus. Set
//          ALERT_STARTS_AT to an ISO time to pin startsAt yourself.
// Needs GRAFANA_WEBHOOK_SECRET (and GRAFANA_SIGNATURE_MODE) from .env.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sign } from "../src/intake/signature.ts";

const args = process.argv.slice(2);
const now = args.includes("--now");
const positional = args.filter((a) => !a.startsWith("--"));
const name = positional[0] ?? "alert-firing.json";
const base = positional[1] ?? `http://localhost:${process.env.PORT ?? 3001}`;
const secret = process.env.GRAFANA_WEBHOOK_SECRET;
if (!secret) {
  console.error("Missing GRAFANA_WEBHOOK_SECRET (see .env.example).");
  process.exit(2);
}

let body = readFileSync(fileURLToPath(new URL(`../../../fixtures/${name}`, import.meta.url)));
if (now) {
  const payload = JSON.parse(body.toString("utf8"));
  const startsAt = process.env.ALERT_STARTS_AT ?? new Date().toISOString();
  for (const alert of payload.alerts) {
    alert.startsAt = startsAt;
    if (alert.status === "resolved") alert.endsAt = new Date().toISOString();
  }
  body = Buffer.from(JSON.stringify(payload));
}
const timestamp = String(Math.floor(Date.now() / 1000));
const withTimestamp = (process.env.GRAFANA_SIGNATURE_MODE ?? "timestamp") === "timestamp";

const res = await fetch(`${base}/hooks/grafana`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    ...(withTimestamp ? { "X-Grafana-Alerting-Timestamp": timestamp } : {}),
    "X-Grafana-Alerting-Signature": sign(body, secret, withTimestamp ? timestamp : undefined),
  },
  body,
});
console.log(res.status, await res.text());
