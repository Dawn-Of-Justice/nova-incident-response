// Earshot backend entry point: webhook -> incident store -> evidence -> briefing -> Discord.
// Without Discord settings it still runs, and prints the briefings it would post.

import { loadConfig } from "./config.ts";
import { DiscordBot } from "./discord/bot.ts";
import { createPrometheusClient } from "./evidence/prometheus.ts";
import { createEarshotServer } from "./http/server.ts";
import { IncidentStore } from "./intake/store.ts";
import { createPipeline, logDelivery } from "./pipeline.ts";

function log(message: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), message, ...fields }));
}

const config = loadConfig();
const store = new IncidentStore(config.dbPath);
const prometheus = createPrometheusClient(config.prometheusUrl);

const bot = config.discord ? new DiscordBot(config.discord, log) : null;
const pipeline = createPipeline({ store, prometheus, delivery: bot ?? logDelivery(log), log });
if (bot) {
  bot.handlers = pipeline;
  await bot.start();
} else {
  log("discord not configured: briefings will be printed, not posted");
}

const server = createEarshotServer({ config, store, log, onIntake: (result) => pipeline.onIntake(result) });

// All interfaces, so Grafana in Docker can reach us via host.docker.internal (contract section 0).
server.listen(config.port, "0.0.0.0", () => log("earshot listening", { port: config.port }));

function shutdown(): void {
  server.close(() => {
    void bot?.stop();
    store.close();
    process.exit(0);
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
