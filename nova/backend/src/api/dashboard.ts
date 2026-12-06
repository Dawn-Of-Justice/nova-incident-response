// The dashboard (brief B6): a small read-only API, a replay button, and the static frontend,
// on its own listener (see settings.ts for who can reach it).
//
//   GET  /api/incidents        the list, with each incident's timings
//   GET  /api/incidents/:id    one incident: alerts, briefing sections and sources, turns
//   GET  /api/metrics          the measurement numbers (?tests=1 to count replayed test alerts)
//   GET  /api/config           settings at a glance, never a secret
//   POST /api/replay           {"kind":"firing"|"resolved"}: the test alert, see replay.ts
//   GET  /healthz
//
// Nothing here writes to the store: the only way to change anything is the replay, and that
// goes through the webhook like a real alert.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import type { Config } from "../config.ts";
import type { Briefing } from "../agent/briefing.ts";
import type { Incident, IncidentStore } from "../intake/store.ts";
import { summarise, timingsFor } from "../metrics/metrics.ts";
import { isTestIncident, replayTestAlert, type ReplayKind } from "./replay.ts";
import { dashboardSettingsFrom, isLoopbackHost, type DashboardSettings } from "./settings.ts";
import { serveStatic } from "./static.ts";

export interface DashboardInfo {
  /** Is the Gemini Enterprise briefing agent configured? */
  agentOn: boolean;
  voiceMode: "live" | "push" | "off";
}

export interface DashboardDeps {
  config: Pick<Config, "port" | "prometheusUrl" | "grafana" | "discord">;
  store: IncidentStore;
  info: DashboardInfo;
  settings: DashboardSettings;
  /** Environment values shown as plain settings (ids only: never a secret). */
  env?: NodeJS.ProcessEnv;
  /** Where Nova's webhook listener is, from this machine. Default http://127.0.0.1:<config.port>. */
  webhookBase?: string;
  /** The host Grafana should use for the webhook URL. Default: this machine's first non-loopback IPv4 address. */
  webhookHost?: string;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  now?: () => Date;
  /** Re-renders every posted briefing with the current format and link rules (POST /api/redraw-briefings). */
  redrawBriefings?: () => Promise<{ redrawn: number; failed: number }>;
  /** Resolves a stuck firing incident by hand (POST /api/incidents/<id>/resolve). */
  resolveIncident?: (id: number, reason: string) => Promise<{ id: number; status: string } | null>;
  fetchFn?: typeof fetch;
}

const REPLAY_COOLDOWN_MS = 5000;
const MAX_REPLAY_BODY = 1024;
// Required on POST: a web page in the user's browser cannot add it to a cross-origin request
// without a CORS preflight, which this server never grants.
const CSRF_HEADER = "x-nova-dashboard";

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(text);
}

function readSmallBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_REPLAY_BODY) {
        req.destroy();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function internalAddress(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  }
  return "localhost";
}

/** Only http(s) links reach the browser as links: a source URL is data, not a script. */
function safeUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function discordUrl(config: DashboardDeps["config"], incident: Incident): string | null {
  const d = config.discord;
  if (!d || !incident.discordMessageId || !/^\d+$/.test(incident.discordMessageId)) return null;
  return `https://discord.com/channels/${d.guildId}/${d.incidentChannelId}/${incident.discordMessageId}`;
}

function parseBriefing(json: string | null): Briefing | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as Briefing;
  } catch {
    return null;
  }
}

export function createDashboardServer(deps: DashboardDeps): Server {
  const { config, store, info, settings } = deps;
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => new Date());
  const webhookBase = deps.webhookBase ?? `http://127.0.0.1:${config.port}`;
  const allowedHosts = new Set(["localhost", "127.0.0.1", "[::1]", ...settings.extraAllowedHosts]);
  let lastReplayAt = 0;

  function incidentRow(incident: Incident, briefingJson: string | null) {
    const briefing = parseBriefing(briefingJson);
    return {
      id: incident.id,
      service: incident.service,
      alertname: incident.alertname,
      status: incident.status,
      isTest: isTestIncident(incident),
      startedAt: incident.startedAt,
      timings: timingsFor(incident),
      briefingKind: briefing?.kind ?? null,
      discordUrl: discordUrl(config, incident),
    };
  }

  function listIncidents() {
    return store
      .list()
      .reverse()
      .map((i) => incidentRow(i, store.getBriefing(i.id)));
  }

  function incidentDetail(id: number) {
    const incident = store.get(id);
    if (!incident) return null;
    const briefingJson = store.getBriefing(id);
    const briefing = parseBriefing(briefingJson);
    return {
      ...incidentRow(incident, briefingJson),
      groupKey: incident.groupKey,
      resolvedAt: incident.resolvedAt,
      alerts: store.alerts(id).map((a) => ({
        fingerprint: a.fingerprint,
        status: a.status,
        startsAt: a.startsAt,
        endsAt: a.endsAt,
        labels: a.labels,
        annotations: a.annotations,
        values: a.values,
        generatorUrl: safeUrl(a.generatorUrl),
        dashboardUrl: safeUrl(a.dashboardUrl),
        panelUrl: safeUrl(a.panelUrl),
      })),
      briefing: briefing
        ? {
            kind: briefing.kind,
            consulting: briefing.consulting ?? false,
            sections: briefing.sections,
            stillOpen: briefing.stillOpen,
            sources: (briefing.sources ?? []).map((s) => ({ tag: s.tag, title: s.title, url: safeUrl(s.url) })),
          }
        : null,
      turns: store.turns(id).map((t) => ({ ...t, sources: t.sources })),
    };
  }

  function metrics(includeTests: boolean) {
    const all = store.list();
    const counted = includeTests ? all : all.filter((i) => !isTestIncident(i));
    return { ...summarise(counted, settings.baseline), testsIncluded: includeTests, testIncidentsExcluded: includeTests ? 0 : all.length - counted.length };
  }

  /** An explicit list of what to show: never `config` itself, which holds the bot token and the webhook secret. */
  function configView() {
    const d = config.discord;
    const env = deps.env ?? {};
    return {
      webhook: {
        url: `http://${deps.webhookHost ?? internalAddress()}:${config.port}/hooks/grafana`,
        urlNote: "Grafana posts here from the world VM. The host is this machine's internal address.",
        port: config.port,
        signatureMode: config.grafana.signatureMode,
        maxSkewSeconds: config.grafana.maxSkewSeconds,
        secret: "set (hidden)",
      },
      dashboard: { host: settings.host, port: settings.port, localOnly: isLoopbackHost(settings.host) },
      discord: d
        ? {
            configured: true,
            guildId: d.guildId,
            oncallRoleId: d.oncallRoleId,
            allowedUserIds: d.allowedUserIds,
            incidentChannelId: d.incidentChannelId,
            voiceChannelId: d.voiceChannelId,
            voiceLogChannelId: d.voiceLogChannelId,
          }
        : { configured: false },
      agent: {
        on: info.agentOn,
        ...(info.agentOn ? { appId: env.GE_APP_ID ?? null, dataStoreId: env.GE_DATA_STORE_ID ?? null, model: env.GE_MODEL ?? null } : {}),
      },
      voiceMode: info.voiceMode,
      prometheusUrl: config.prometheusUrl,
      baseline: settings.baseline,
      replayAvailable: settings.fixturesDir !== null,
    };
  }

  async function handleReplay(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!req.headers[CSRF_HEADER]) return send(res, 403, { error: `missing ${CSRF_HEADER} header` });
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      return send(res, 415, { error: "content-type must be application/json" });
    }
    let kind: ReplayKind;
    try {
      const body = JSON.parse(await readSmallBody(req)) as { kind?: unknown };
      if (body.kind !== "firing" && body.kind !== "resolved") throw new Error();
      kind = body.kind;
    } catch {
      return send(res, 400, { error: 'body must be {"kind":"firing"} or {"kind":"resolved"}' });
    }
    const at = now();
    const wait = REPLAY_COOLDOWN_MS - (at.getTime() - lastReplayAt);
    if (wait > 0) return send(res, 429, { error: `Wait ${Math.ceil(wait / 1000)} s between test alerts.`, retryAfterMs: wait });
    lastReplayAt = at.getTime();

    const outcome = await replayTestAlert({
      kind,
      fixturesDir: settings.fixturesDir,
      webhookBase,
      secret: config.grafana.secret,
      signatureMode: config.grafana.signatureMode,
      now: at,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    });
    log("dashboard replayed a test alert", { kind, ok: outcome.ok, webhookStatus: outcome.webhookStatus });
    send(res, outcome.ok ? 200 : 502, outcome);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // DNS-rebinding guard: a page on another origin that resolves its name to 127.0.0.1 still
    // sends its own name in Host.
    const hostName = String(req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
    if (!allowedHosts.has(hostName)) return send(res, 403, { error: "unexpected Host header" });
    const origin = req.headers.origin;
    if (origin && req.method !== "GET" && req.method !== "HEAD") {
      let originHost = "";
      try {
        originHost = new URL(String(origin)).host.toLowerCase();
      } catch {
        // falls through to the refusal below
      }
      if (originHost !== String(req.headers.host ?? "").toLowerCase()) return send(res, 403, { error: "cross-origin request refused" });
    }

    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (path === "/healthz" && method === "GET") return send(res, 200, { ok: true });
    const resolveMatch = /^\/api\/incidents\/(\d+)\/resolve$/.exec(path);
    if (resolveMatch) {
      if (method !== "POST") return send(res, 405, { error: "POST only" });
      if (!req.headers[CSRF_HEADER]) return send(res, 403, { error: `missing ${CSRF_HEADER} header` });
      if (!deps.resolveIncident) return send(res, 404, { error: "not available" });
      const done = await deps.resolveIncident(Number(resolveMatch[1]), "resolved by hand from the dashboard");
      return done ? send(res, 200, done) : send(res, 409, { error: "that incident is not firing" });
    }
    if (path === "/api/redraw-briefings") {
      if (method !== "POST") return send(res, 405, { error: "POST only" });
      if (!req.headers[CSRF_HEADER]) return send(res, 403, { error: `missing ${CSRF_HEADER} header` });
      if (!deps.redrawBriefings) return send(res, 404, { error: "not available" });
      const result = await deps.redrawBriefings();
      log("dashboard redrew briefings", result);
      return send(res, 200, result);
    }
    if (path === "/api/replay") {
      if (method !== "POST") return send(res, 405, { error: "POST only" });
      return handleReplay(req, res);
    }
    if (path.startsWith("/api/")) {
      if (method !== "GET") return send(res, 405, { error: "GET only" });
      if (path === "/api/incidents") return send(res, 200, { incidents: listIncidents() });
      const m = /^\/api\/incidents\/(\d+)$/.exec(path);
      if (m) {
        const detail = incidentDetail(Number(m[1]));
        return detail ? send(res, 200, detail) : send(res, 404, { error: "no such incident" });
      }
      if (path === "/api/metrics") return send(res, 200, metrics(url.searchParams.get("tests") === "1"));
      if (path === "/api/config") return send(res, 200, configView());
      return send(res, 404, { error: "not found" });
    }
    if (method !== "GET" && method !== "HEAD") return send(res, 405, { error: "GET only" });
    return serveStatic(settings.staticDir, path, res, method === "HEAD");
  }

  return createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      log("dashboard request failed", { error: err instanceof Error ? err.stack : String(err) });
      if (!res.headersSent) send(res, 500, { error: "internal error" });
      else res.end();
    });
  });
}

/**
 * Starts the dashboard listener from the environment. Never throws and never takes the process
 * down: a bad setting, or a port that is taken, is logged and the dashboard is simply off.
 */
export function startDashboard(
  deps: Omit<DashboardDeps, "settings" | "env">,
  env: NodeJS.ProcessEnv,
): Server | null {
  const log = deps.log ?? (() => {});
  let settings: DashboardSettings | null;
  try {
    settings = dashboardSettingsFrom(env, deps.config.port);
  } catch (err) {
    log("dashboard off: bad setting", { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
  if (!settings) {
    log("dashboard off: DASHBOARD_PORT=off");
    return null;
  }
  const server = createDashboardServer({ ...deps, settings, env });
  server.on("error", (err: Error) => log("dashboard failed to listen", { host: settings.host, port: settings.port, error: err.message }));
  server.listen(settings.port, settings.host, () => {
    log("dashboard listening", { host: settings.host, port: settings.port, localOnly: isLoopbackHost(settings.host), frontend: settings.staticDir !== null, replay: settings.fixturesDir !== null });
    if (!isLoopbackHost(settings.host)) log("WARNING: dashboard is bound beyond localhost and has no password", { host: settings.host });
  });
  return server;
}
