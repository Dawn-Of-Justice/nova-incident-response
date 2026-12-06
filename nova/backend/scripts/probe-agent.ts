// Runs the briefing agent once against the real Gemini Enterprise app and corpus, with
// evidence from the fake Prometheus (a workers-stall or payments-slow shape), and prints the
// verified briefing: what was cited, what was dropped, what moved to "Still open".
//
//   npm run probe-agent                  # workers-stall
//   npm run probe-agent -- payments-slow
//   npm run probe-agent -- healthy       # nothing moved: tests the "none found" path

import type { AddressInfo } from "node:net";
import { createAgent } from "../src/agent/agent.ts";
import { fromEvidence } from "../src/agent/briefing.ts";
import { createCorpus } from "../src/agent/corpus.ts";
import { createEnterprise } from "../src/agent/enterprise.ts";
import { gatherEvidence } from "../src/evidence/gather.ts";
import { createPrometheusClient } from "../src/evidence/prometheus.ts";
import { parseGrafanaPayload } from "../src/intake/grafana.ts";
import { applyPayload } from "../src/intake/intake.ts";
import { IncidentStore } from "../src/intake/store.ts";
import { createFakePrometheus, healthy, paymentsSlow, workersStall } from "./fake-prometheus.ts";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const shape = process.argv[2] ?? "workers-stall";
const env = process.env;
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("../../../fixtures/alert-firing.json", import.meta.url)), "utf8"));
const startS = Date.parse(fixture.alerts[0].startsAt) / 1000;
const play = shape === "payments-slow" ? paymentsSlow(startS) : shape === "healthy" ? healthy() : workersStall(startS);

const server = createFakePrometheus(play);
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const prometheus = createPrometheusClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);

const store = new IncidentStore(":memory:");
const opened = applyPayload(store, parseGrafanaPayload(fixture));
if (opened.action !== "opened") throw new Error("fixture did not open");
const alerts = store.alerts(opened.incident.id);
const evidence = await gatherEvidence({ incident: opened.incident, alerts, prometheus, nowMs: (startS + 120) * 1000 });
const base = fromEvidence(evidence);

const agent = createAgent({
  enterprise: createEnterprise({
    projectId: env.GCP_PROJECT_ID!,
    projectNumber: env.GCP_PROJECT_NUMBER!,
    location: env.GE_LOCATION || "global",
    appId: env.GE_APP_ID!,
    dataStoreId: env.GE_DATA_STORE_ID!,
    model: env.GE_MODEL || "gemini-2.5-flash",
  }, { timeoutMs: 90_000 }),
  corpus: createCorpus(env.CORPUS_BUCKET!),
  log: (m, f) => console.log(m, JSON.stringify(f)),
});

console.log(`shape: ${shape}\n`);
const { briefing, session } = await agent.consult(evidence, base, alerts[0]?.annotations.runbook_id);
for (const [heading, lines] of Object.entries(briefing.sections)) {
  console.log(`\n${heading}`);
  for (const l of lines ?? []) console.log(`  • ${l}`);
}
console.log("\nStill open");
for (const l of briefing.stillOpen) console.log(`  • ${l}`);
console.log("\nSources");
for (const s of briefing.sources) console.log(`  ${s.tag} ${s.title}${s.url ? ` <${s.url}>` : ""}`);
console.log(`\nsession: ${session ?? "(none)"}`);
server.close();
