// Earshot backend entry point. Today: the webhook, the incident store and evidence.
// The briefing agent (B3) takes the evidence next; Discord (B4) posts the result.

import { loadConfig } from "./config.ts";
import { gatherEvidence, renderEvidence } from "./evidence/gather.ts";
import { createPrometheusClient } from "./evidence/prometheus.ts";
import { createEarshotServer } from "./http/server.ts";
import { IncidentStore } from "./intake/store.ts";

function log(message: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), message, ...fields }));
}

const config = loadConfig();
const store = new IncidentStore(config.dbPath);
const prometheus = createPrometheusClient(config.prometheusUrl);

const server = createEarshotServer({
  config,
  store,
  log,
  onIntake: async (result) => {
    if (result.action !== "opened") return;
    const { incident } = result;
    const evidence = await gatherEvidence({ incident, alerts: store.alerts(incident.id), prometheus });
    log("evidence gathered", { incidentId: incident.id, evidence: renderEvidence(evidence).split("\n") });
  },
});

// All interfaces, so Grafana in Docker can reach us via host.docker.internal (contract section 0).
server.listen(config.port, "0.0.0.0", () => log("earshot listening", { port: config.port }));

function shutdown(): void {
  server.close(() => {
    store.close();
    process.exit(0);
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
