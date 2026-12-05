// Signs a fixture the way Grafana would and posts it to a running Earshot.
// Usage: npm run send -- alert-firing.json [http://localhost:3001]
// Needs GRAFANA_WEBHOOK_SECRET (and GRAFANA_SIGNATURE_MODE) from .env.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sign } from "../src/intake/signature.ts";

const name = process.argv[2] ?? "alert-firing.json";
const base = process.argv[3] ?? `http://localhost:${process.env.PORT ?? 3001}`;
const secret = process.env.GRAFANA_WEBHOOK_SECRET;
if (!secret) {
  console.error("Missing GRAFANA_WEBHOOK_SECRET (see .env.example).");
  process.exit(2);
}

const body = readFileSync(fileURLToPath(new URL(`../../../fixtures/${name}`, import.meta.url)));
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
