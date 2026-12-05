// Prints the evidence Earshot would gather for an alert, against whatever Prometheus is at
// PROMETHEUS_URL (the fake one, or the world's).
//
//   npm run evidence                         # alert "started" now, CheckoutTimeoutsHigh
//   npm run evidence -- 2026-12-05T02:14:00+05:30

import { gatherEvidence, renderEvidence } from "../src/evidence/gather.ts";
import { createPrometheusClient } from "../src/evidence/prometheus.ts";
import type { Incident, StoredAlert } from "../src/intake/store.ts";

const startedAt = new Date(process.argv[2] ? Date.parse(process.argv[2]) : Date.now()).toISOString();
const prometheusUrl = process.env.PROMETHEUS_URL ?? "http://localhost:9090";

const incident: Incident = {
  id: 0,
  groupKey: "manual",
  service: "checkout-api",
  alertname: "CheckoutTimeoutsHigh",
  status: "firing",
  startedAt,
  resolvedAt: null,
  discordMessageId: null,
  geSession: null,
  alertReceivedAt: startedAt,
  briefingPostedAt: null,
  firstResponderSeenAt: null,
  firstFollowupAt: null,
};
const alert: StoredAlert = {
  incidentId: 0,
  fingerprint: "manual",
  status: "firing",
  startsAt: startedAt,
  endsAt: null,
  labels: { alertname: incident.alertname, service: incident.service, severity: "page" },
  annotations: { summary: "Checkout p95 latency above 2s for 3m", runbook_id: "rb-checkout-timeouts" },
  values: {},
  generatorUrl: "",
  dashboardUrl: "",
  panelUrl: "",
};

const evidence = await gatherEvidence({ incident, alerts: [alert], prometheus: createPrometheusClient(prometheusUrl) });
console.log(`Prometheus: ${prometheusUrl}`);
console.log(
  `Window: ${new Date(evidence.window.startS * 1000).toISOString()} to ${new Date(evidence.window.endS * 1000).toISOString()}, step ${evidence.window.stepS}s\n`,
);
console.log(renderEvidence(evidence));
