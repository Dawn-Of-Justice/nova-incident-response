// Nova backend entry point: webhook -> incident store -> evidence -> briefing -> Discord.
// Without Discord settings it still runs, and prints the briefings it would post.

import { loadConfig } from "./config.ts";
import { resolveSecrets } from "./secrets.ts";
import { DiscordBot, type VoiceProviders } from "./discord/bot.ts";
import { createPrometheusClient } from "./evidence/prometheus.ts";
import { createNovaServer } from "./http/server.ts";
import { startDashboard } from "./api/dashboard.ts";
import { IncidentStore } from "./intake/store.ts";
import { createPipeline, logDelivery } from "./pipeline.ts";
import { createAgent } from "./agent/agent.ts";
import { createCorpus } from "./agent/corpus.ts";
import { createPagerDuty } from "./paging/pagerduty.ts";
import { createGitHubApp } from "./changes/github.ts";
import { createDeploysClient, createLogsClient } from "./evidence/changes.ts";
import { geminiFixModel } from "./changes/fixer.ts";
import { createEnterprise } from "./agent/enterprise.ts";
import { createGeminiModel, createPostmortem, DEFAULT_LOCATION, DEFAULT_MODEL } from "./agent/postmortem.ts";
import { createGoogleSpeech, DEFAULT_PHRASES } from "./voice/google.ts";
import { speechConfigFrom } from "./voice/settings.ts";

// One JSON object per line: Cloud Logging reads `severity` and `message` from it.
function log(message: string, fields: Record<string, unknown> = {}): void {
  const severity = /\b(failed|error|could not|giving up|lost)\b/i.test(message) ? "ERROR" : "INFO";
  console.log(JSON.stringify({ severity, at: new Date().toISOString(), message, ...fields }));
}

process.on("unhandledRejection", (err) => log("unhandled error", { error: err instanceof Error ? err.stack : String(err) }));

// sm://name values become the secrets they name (production); plain values are left alone.
const fromSecretManager = await resolveSecrets(process.env);
if (fromSecretManager.length) log("secrets read from Secret Manager", { keys: fromSecretManager });

const config = loadConfig();
const store = new IncidentStore(config.dbPath);
const prometheus = createPrometheusClient(config.prometheusUrl);

// Voice needs Google (speech, and Gemini Live for always-on), which needs the project id.
// VOICE_MODE: "live" (default) joins the voice channel with responders and talks via Gemini
// Live; "push" offers /listen instead; "off" disables voice.
let voice: VoiceProviders | null = null;
const voiceMode = (process.env.VOICE_MODE || "live") as "live" | "push" | "off";
if (config.discord && process.env.GCP_PROJECT_ID && voiceMode !== "off") {
  const { stt, tts } = createGoogleSpeech({ ...speechConfigFrom(process.env), phrases: DEFAULT_PHRASES });
  voice = {
    stt,
    tts,
    mode: voiceMode,
    live: {
      project: process.env.GCP_PROJECT_ID,
      location: process.env.LIVE_LOCATION || "us-central1",
      model: process.env.LIVE_MODEL || "gemini-3.8-live",
      voiceName: process.env.LIVE_VOICE || "Kore",
    },
  };
} else if (config.discord) {
  log("voice off", { reason: voiceMode === "off" ? "VOICE_MODE=off" : "set GCP_PROJECT_ID to enable voice" });
}

const bot = config.discord ? new DiscordBot(config.discord, log, voice) : null;
// The briefing agent: Gemini Enterprise over TinkerCart's corpus (brief B3). Needs the app, the
// data store and the bucket holding metadata.jsonl; without them briefings stay evidence-only.
const env = process.env;
const corpus = env.CORPUS_BUCKET ? createCorpus(env.CORPUS_BUCKET) : undefined;
const agent =
  env.GCP_PROJECT_ID && env.GCP_PROJECT_NUMBER && env.GE_APP_ID && env.GE_DATA_STORE_ID && env.CORPUS_BUCKET
    ? createAgent({
        enterprise: createEnterprise({
          projectId: env.GCP_PROJECT_ID,
          projectNumber: env.GCP_PROJECT_NUMBER,
          location: env.GE_LOCATION || "global",
          appId: env.GE_APP_ID,
          dataStoreId: env.GE_DATA_STORE_ID,
          model: env.GE_MODEL || "gemini-2.5-flash",
          // Path 2: AGENT_PATH=2 plus GE_AGENT_ID invokes the registered ADK agent. Unset = path 1.
          ...(env.AGENT_PATH === "2" && env.GE_AGENT_ID ? { agentId: env.GE_AGENT_ID } : {}),
        }),
        corpus: corpus!,
        log,
      })
    : undefined;
if (env.AGENT_PATH === "2" && !env.GE_AGENT_ID) log("AGENT_PATH=2 ignored: GE_AGENT_ID is not set, staying on path 1");
log(agent ? `briefing agent on (path ${env.AGENT_PATH === "2" && env.GE_AGENT_ID ? "2: custom agent " + env.GE_AGENT_ID : "1"})` :"briefing agent off: set GE_APP_ID, GE_DATA_STORE_ID, GCP_PROJECT_NUMBER and CORPUS_BUCKET");

// The postmortem draft after resolve: follow-ups from a flash model on Vertex (needs the project id),
// runbook status and owners from the corpus index. Either missing is said in the draft, never fatal.
const flash = env.GCP_PROJECT_ID
  ? createGeminiModel({ project: env.GCP_PROJECT_ID, location: env.POSTMORTEM_LOCATION || DEFAULT_LOCATION, model: env.POSTMORTEM_MODEL || DEFAULT_MODEL })
  : undefined;
const postmortem = createPostmortem({
  ...(flash ? { model: flash } : {}),
  ...(corpus ? { corpus } : {}),
  log,
});

// Change requests: drafted with the same flash model, filed on TinkerCart's repository through
// the "tinkerbotics-nova" GitHub App (docs/github-app.md) once a second engineer approves.
const github =
  env.GITHUB_APP_ID && env.GITHUB_APP_INSTALLATION_ID && env.GITHUB_APP_PRIVATE_KEY && env.GITHUB_REPOSITORY
    ? createGitHubApp({ appId: env.GITHUB_APP_ID, installationId: env.GITHUB_APP_INSTALLATION_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY, repository: env.GITHUB_REPOSITORY })
    : undefined;
log(github ? "change requests file on GitHub" : "change requests are not filed: set the GITHUB_APP_* settings", github ? { repository: github.repository } : {});

// The code-fix agent: a stronger model reads TinkerCart's code through the GitHub App and opens a
// pull request for review (FIX_MODEL; gemini-4-* models answer only in location "us").
const fixModelName = env.FIX_MODEL || "gemini-3.1-pro-preview";
const fixer =
  github && env.GCP_PROJECT_ID
    ? {
        model: geminiFixModel({ project: env.GCP_PROJECT_ID, location: env.FIX_LOCATION || "global", model: fixModelName }),
        name: fixModelName,
        reviewers: (env.FIX_REVIEWERS ?? "").split(",").map((r) => r.trim()).filter(Boolean),
      }
    : undefined;
log(fixer ? "code-fix agent on" : "code-fix agent off: needs the GitHub App and GCP_PROJECT_ID", fixer ? { model: fixModelName, reviewers: fixer.reviewers } : {});

// "What changed?": TinkerCart's deploy history (admin API, world token) and the shop's logs in
// Cloud Logging. Either may be missing; briefings and answers then leave that part out.
const observe = {
  ...(env.WORLD_URL && env.WORLD_TOKEN ? { deploys: createDeploysClient({ url: env.WORLD_URL, token: env.WORLD_TOKEN }) } : {}),
  ...(env.GCP_PROJECT_ID && env.SHOP_LOGS !== "off" ? { logs: createLogsClient({ project: env.GCP_PROJECT_ID }) } : {}),
};
log("what changed", { deploys: Boolean(observe.deploys), logs: Boolean(observe.logs) });

// Paging the on-call engineer through PagerDuty (Events API v2): on whenever the integration key
// is set. The page links to the Discord bridge, so it needs the Discord ids.
const pager =
  env.PAGERDUTY_ROUTING_KEY && config.discord
    ? createPagerDuty({
        routingKey: env.PAGERDUTY_ROUTING_KEY,
        links: { guildId: config.discord.guildId, incidentChannelId: config.discord.incidentChannelId, voiceChannelId: config.discord.voiceChannelId },
      })
    : undefined;
log(pager ? "paging on (PagerDuty)" : "paging off: set PAGERDUTY_ROUTING_KEY to page the on-call engineer");

const pipeline = createPipeline({
  store,
  prometheus,
  delivery: bot ?? logDelivery(log),
  log,
  postmortem,
  ...(agent ? { agent } : {}),
  ...(corpus ? { corpus } : {}),
  ...(pager ? { pager } : {}),
  observe,
  changes: { ...(flash ? { model: flash } : {}), ...(github ? { github } : {}), ...(fixer ? { fixer } : {}), allowSelfApprove: env.CR_ALLOW_SELF_APPROVE === "1" },
});
if (bot) {
  bot.handlers = pipeline;
  await bot.start();
} else {
  log("discord not configured: briefings will be printed, not posted");
}

// Jobs that were queued or running when the last process stopped carry on from here.
pipeline.jobs.recover();
pipeline.jobs.start();

const server = createNovaServer({ config, store, log, onIntake: (result) => pipeline.onIntake(result) });

// All interfaces, so Grafana in Docker can reach us via host.docker.internal (contract section 0).
server.listen(config.port, "0.0.0.0", () => log("nova listening", { port: config.port }));

// The dashboard (briefs B6, B7) is a second listener on the loopback address only: the webhook
// listener above is reachable from the world VM and must never serve it. See src/api/settings.ts.
const dashboard = startDashboard(
  { config, store, log, info: { agentOn: Boolean(agent), voiceMode: voice ? voiceMode : "off" }, redrawBriefings: () => pipeline.redrawAll(),
    resolveIncident: async (id, reason) => {
      const incident = await pipeline.resolveManually(id, reason);
      return incident ? { id: incident.id, status: incident.status } : null;
    },
  },
  process.env,
);

function shutdown(): void {
  pipeline.jobs.stop();
  dashboard?.closeAllConnections();
  dashboard?.close();
  server.close(() => {
    void bot?.stop();
    store.close();
    process.exit(0);
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
