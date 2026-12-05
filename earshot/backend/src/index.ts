// Earshot backend entry point. Today: the webhook and incident store.
// The briefing agent (B3) and Discord (B4) plug into `onIntake` next.

import { loadConfig } from "./config.ts";
import { createEarshotServer } from "./http/server.ts";
import { IncidentStore } from "./intake/store.ts";

function log(message: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), message, ...fields }));
}

const config = loadConfig();
const store = new IncidentStore(config.dbPath);

const server = createEarshotServer({
  config,
  store,
  log,
  onIntake: (result) => {
    if (result.action === "opened") log("briefing would start here", { incidentId: result.incident.id });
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
