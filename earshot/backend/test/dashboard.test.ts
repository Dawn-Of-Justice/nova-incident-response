import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDashboardServer, startDashboard, type DashboardDeps } from "../src/api/dashboard.ts";
import { TEST_ALERT_PREFIX, TEST_FINGERPRINT, TEST_GROUP_SUFFIX } from "../src/api/replay.ts";
import { dashboardSettingsFrom, type DashboardSettings } from "../src/api/settings.ts";
import { createEarshotServer } from "../src/http/server.ts";
import { applyPayload, type IntakeResult } from "../src/intake/intake.ts";
import { parseGrafanaPayload } from "../src/intake/grafana.ts";
import { IncidentStore } from "../src/intake/store.ts";
import { createPipeline } from "../src/pipeline.ts";
import { createPrometheusClient } from "../src/evidence/prometheus.ts";
import { fileURLToPath } from "node:url";
import { fixtureJson, TEST_SECRET } from "./helpers.ts";

const fixturesPath = () => fileURLToPath(new URL("../../../fixtures", import.meta.url));

const BOT_TOKEN = "discord-bot-token-must-never-leak";

const config: DashboardDeps["config"] = {
  port: 0,
  prometheusUrl: "http://10.160.0.2:9090",
  grafana: { secret: TEST_SECRET, signatureMode: "timestamp", maxSkewSeconds: 300 },
  discord: {
    applicationId: "app1",
    token: BOT_TOKEN,
    guildId: "111",
    incidentChannelId: "222",
    voiceChannelId: "333",
    voiceLogChannelId: "333",
    oncallRoleId: "444",
    allowedUserIds: ["555"],
  },
};

let dir: string;
let store: IncidentStore;
let webhook: Server;
let dashboard: Server;
let api: string;
let webhookUrl: string;
let staticDir: string;
const intakes: IntakeResult[] = [];
let clock = Date.parse("2026-12-06T10:00:00.000Z");

const settings = (over: Partial<DashboardSettings> = {}): DashboardSettings => ({
  host: "127.0.0.1",
  port: 0,
  extraAllowedHosts: [],
  staticDir: null,
  fixturesDir: fixturesPath(),
  baseline: { seconds: null, source: "not measured" },
  ...over,
});

const listen = (server: Server) =>
  new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "earshot-dash-"));
  staticDir = join(dir, "public");
  mkdirSync(join(staticDir, "assets"), { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>spa</title>");
  writeFileSync(join(staticDir, "assets", "app-abc123.js"), "console.log(1)");
  writeFileSync(join(dir, "secret.txt"), "outside the bundle");

  // A database made by the current schema, closed, and opened again: what production does at start-up.
  const path = join(dir, "earshot.sqlite");
  new IncidentStore(path).close();
  store = new IncidentStore(path);

  webhook = createEarshotServer({
    config: { grafana: config.grafana },
    store,
    now: () => new Date(clock),
    onIntake: (r) => {
      intakes.push(r);
    },
  });
  webhookUrl = await listen(webhook);

  dashboard = createDashboardServer({
    config: { ...config, port: Number(new URL(webhookUrl).port) },
    store,
    info: { agentOn: true, voiceMode: "live" },
    settings: settings({ staticDir }),
    env: { GE_APP_ID: "app-x", GE_DATA_STORE_ID: "ds-y", GE_MODEL: "gemini-2.5-flash", DISCORD_BOT_TOKEN: BOT_TOKEN },
    webhookHost: "10.160.0.3",
    now: () => new Date(clock),
  });
  api = await listen(dashboard);
});

after(() => {
  dashboard.close();
  webhook.close();
  store.close(); // before the files go: Windows will not delete an open database
  rmSync(dir, { recursive: true, force: true });
});

async function get(path: string) {
  const res = await fetch(api + path);
  return { status: res.status, body: (await res.json()) as any };
}

const replay = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${api}/api/replay`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-earshot-dashboard": "1", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

/** A raw request, so the path and Host header go out exactly as written (fetch tidies both). */
function raw(base: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const req = request({ host: u.hostname, port: u.port, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

function seedRealIncident() {
  const payload = parseGrafanaPayload(fixtureJson("alert-firing.json"));
  const result = applyPayload(store, payload, new Date("2026-12-06T09:00:00.000Z"));
  assert.equal(result.action, "opened");
  const id = result.incident.id;
  store.setBriefing(
    id,
    JSON.stringify({
      kind: "full",
      sections: { "What is happening": ["Checkout is slow [Alert]"], "First check now": ["Open the payments panel [Runbook]"] },
      stillOpen: ["The cause is not established."],
      sources: [
        { tag: "[Alert]", title: "Grafana alert rule", url: "http://localhost:3000/alerting" },
        { tag: "[Runbook]", title: "Checkout runbook", url: "javascript:alert(1)" },
      ],
    }),
  );
  store.setDiscordMessage(id, "999000111", "2026-12-06T09:00:05.000Z");
  store.markFirstResponder(id, "2026-12-06T09:00:40.000Z");
  store.markFirstFollowup(id, "2026-12-06T09:01:30.000Z");
  store.addTurn(id, { at: "2026-12-06T09:01:30.000Z", kind: "typed", heard: "what changed?", said: "", sources: [], interrupted: false });
  return id;
}

test("incident list and detail: timings, Discord link, briefing sections, sources, turns", async () => {
  const id = seedRealIncident();

  const list = await get("/api/incidents");
  assert.equal(list.status, 200);
  const row = list.body.incidents.find((i: any) => i.id === id);
  assert.equal(row.status, "firing");
  assert.equal(row.isTest, false);
  assert.equal(row.briefingKind, "full");
  assert.equal(row.discordUrl, "https://discord.com/channels/111/222/999000111");
  assert.equal(row.timings.alertToBriefingMs, 5000);
  assert.equal(row.timings.alertToFirstResponderMs, 40_000);
  assert.equal(row.timings.alertToFirstVerifiedCheckMs, 90_000);
  assert.equal(row.timings.briefingBeforeResponder, true);
  assert.deepEqual(row.timings.warnings, []);

  const detail = await get(`/api/incidents/${id}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.briefing.sections["First check now"], ["Open the payments panel [Runbook]"]);
  assert.equal(detail.body.briefing.sources[0].url, "http://localhost:3000/alerting");
  assert.equal(detail.body.briefing.sources[1].url, null, "a javascript: URL is never handed to the browser as a link");
  assert.equal(detail.body.turns[0].heard, "what changed?");
  assert.equal(detail.body.alerts[0].labels.service, "checkout-api");

  assert.equal((await get("/api/incidents/9999")).status, 404);
  assert.equal((await get("/api/incidents/abc")).status, 404);
});

test("an incident with no briefing yet still lists and opens", async () => {
  const other = parseGrafanaPayload(fixtureJson("alert-firing.json"));
  other.groupKey += ":another";
  const result = applyPayload(store, other, new Date());
  assert.equal(result.action, "opened");
  const detail = await get(`/api/incidents/${result.incident.id}`);
  assert.equal(detail.body.briefing, null);
  assert.equal(detail.body.discordUrl, null);
  assert.equal(detail.body.timings.alertToBriefingMs, null);
});

test("metrics: honest about the baseline and the proxy", async () => {
  const { status, body } = await get("/api/metrics");
  assert.equal(status, 200);
  assert.equal(body.firstVerifiedCheck.basis, "first-followup-proxy");
  assert.equal(body.firstVerifiedCheck.baseline.measured, false);
  assert.equal(body.firstVerifiedCheck.baseline.source, "not measured");
  assert.equal(body.firstVerifiedCheck.medianImprovementMs, null);
  assert.equal(body.testsIncluded, false);
});

test("config: whitelisted fields only; neither the bot token nor the webhook secret is ever sent", async () => {
  const res = await fetch(`${api}/api/config`);
  const text = await res.text();
  assert.ok(!text.includes(BOT_TOKEN), "bot token leaked");
  assert.ok(!text.includes(TEST_SECRET), "webhook secret leaked");
  const body = JSON.parse(text);
  assert.equal(body.webhook.url, `http://10.160.0.3:${new URL(webhookUrl).port}/hooks/grafana`);
  assert.equal(body.webhook.secret, "set (hidden)");
  assert.equal(body.discord.oncallRoleId, "444");
  assert.equal(body.discord.incidentChannelId, "222");
  assert.equal(body.agent.on, true);
  assert.equal(body.agent.dataStoreId, "ds-y");
  assert.equal(body.voiceMode, "live");
  assert.equal(body.dashboard.localOnly, true);
});

test("replay: goes through the webhook (signature, intake) as a marked test incident, apart from real ones", async () => {
  const before = store.list().length;
  const real = store.findOpenByGroupKey(String(fixtureJson("alert-firing.json").groupKey))!;
  const realAlert = store.alerts(real.id)[0]!;
  intakes.length = 0;

  clock += 60_000;
  const res = await replay({ kind: "firing" });
  const body = (await res.json()) as any;
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.equal(body.webhookStatus, 202);
  assert.equal(body.action, "opened");

  // The intake handler (the briefing pipeline, in production) was called by the webhook, not by the dashboard.
  await new Promise((r) => setImmediate(r));
  assert.equal(intakes.length, 1);
  const incident = store.get(body.incidentId)!;
  assert.equal(store.list().length, before + 1);
  assert.ok(incident.groupKey.endsWith(TEST_GROUP_SUFFIX));
  assert.ok(incident.alertname.startsWith(TEST_ALERT_PREFIX), "Discord shows the alert name, so [TEST] must be in it");
  assert.equal(incident.service, "checkout-api", "service is untouched so the evidence still works");
  const alert = store.alerts(incident.id)[0]!;
  assert.equal(alert.fingerprint, TEST_FINGERPRINT);
  assert.ok(alert.annotations.summary!.startsWith(TEST_ALERT_PREFIX));
  assert.equal(alert.annotations.runbook_id, "rb-checkout-timeouts");
  assert.equal(incident.startedAt, new Date(clock).toISOString(), "fresh timestamps");

  // The real incident for the same rule was not touched.
  assert.deepEqual(store.alerts(real.id)[0], realAlert);

  // Shown as a test, and kept out of the headline numbers unless asked.
  const list = await get("/api/incidents");
  assert.equal(list.body.incidents.find((i: any) => i.id === incident.id).isTest, true);
  const m = await get("/api/metrics");
  assert.equal(m.body.testIncidentsExcluded, 1);
  assert.equal((await get("/api/metrics?tests=1")).body.incidents.total, m.body.incidents.total + 1);

  // Resolving the test closes it, and only it.
  clock += 60_000;
  const closed = (await (await replay({ kind: "resolved" })).json()) as any;
  assert.equal(closed.ok, true);
  assert.equal(closed.action, "resolved");
  assert.equal(store.get(incident.id)!.status, "resolved");
  assert.equal(store.get(real.id)!.status, "firing");
});

test("replay: a wrong secret is rejected by the webhook's signature check; nothing is stored", async () => {
  clock += 60_000;
  const wrong = createDashboardServer({
    config: { ...config, port: Number(new URL(webhookUrl).port), grafana: { ...config.grafana, secret: "not-the-secret" } },
    store,
    info: { agentOn: false, voiceMode: "off" },
    settings: settings(),
    now: () => new Date(clock),
  });
  const url = await listen(wrong);
  const before = store.list().length;
  intakes.length = 0;
  const res = await fetch(`${url}/api/replay`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-earshot-dashboard": "1" },
    body: JSON.stringify({ kind: "firing" }),
  });
  const body = (await res.json()) as any;
  wrong.close();
  assert.equal(res.status, 502);
  assert.equal(body.ok, false);
  assert.equal(body.webhookStatus, 401);
  assert.match(body.error, /mismatch/);
  assert.equal(store.list().length, before);
  assert.equal(intakes.length, 0);
});

test("replay: the client picks only firing/resolved; browsers' cross-site requests are refused", async () => {
  clock += 60_000;
  assert.equal((await replay({ kind: "firing", groupKey: "x" }, { "x-earshot-dashboard": "" })).status, 403, "no custom header");
  assert.equal((await replay({ kind: "firing" }, { "content-type": "text/plain" })).status, 415);
  assert.equal((await replay({ kind: "bogus" })).status, 400);
  assert.equal((await replay("not json")).status, 400);
  assert.equal((await replay({ kind: "firing" }, { origin: "https://evil.example" })).status, 403, "cross-origin");
  assert.equal((await fetch(`${api}/api/replay`)).status, 405, "GET is not a replay");
  assert.equal((await fetch(`${api}/api/incidents`, { method: "POST" })).status, 405);
});

test("replay: a second one inside the cooldown is refused", async () => {
  clock += 60_000;
  assert.equal((await replay({ kind: "resolved" })).status, 200);
  clock += 1000;
  const again = await replay({ kind: "resolved" });
  assert.equal(again.status, 429);
});

test("replay: says so when the fixtures are not on the machine", async () => {
  const bare = createDashboardServer({
    config: { ...config, port: Number(new URL(webhookUrl).port) },
    store,
    info: { agentOn: false, voiceMode: "off" },
    settings: settings({ fixturesDir: null }),
  });
  const url = await listen(bare);
  const res = await fetch(`${url}/api/replay`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-earshot-dashboard": "1" },
    body: JSON.stringify({ kind: "firing" }),
  });
  bare.close();
  assert.equal(res.status, 502);
  assert.match(((await res.json()) as any).error, /fixtures were not found/);
});

test("a request naming another host (DNS rebinding) is refused", async () => {
  const port = new URL(api).port;
  assert.equal((await raw(api, "/api/config", { host: `evil.example:${port}` })).status, 403);
  assert.equal((await raw(api, "/api/config", { host: `localhost:${port}` })).status, 200);
});

test("static: serves the bundle, falls back to index.html, never leaves the directory", async () => {
  const index = await fetch(`${api}/`);
  assert.equal(index.status, 200);
  assert.match(await index.text(), /<title>spa<\/title>/);
  assert.match(index.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  const asset = await fetch(`${api}/assets/app-abc123.js`);
  assert.equal(asset.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.match(asset.headers.get("cache-control") ?? "", /immutable/);
  assert.match(await (await fetch(`${api}/incidents/7`)).text(), /<title>spa<\/title>/, "client-side route");
  assert.equal((await fetch(`${api}/assets/missing.js`)).status, 404);
  for (const path of ["/../secret.txt", "/..%2fsecret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt", "/..%5csecret.txt", "/%00"]) {
    const r = await raw(api, path);
    assert.ok(!r.text.includes("outside the bundle"), `${path} leaked`);
  }
});

test("static: with no bundle built, / explains it and the API still works", async () => {
  const bare = createDashboardServer({
    config: { ...config, port: 1 },
    store,
    info: { agentOn: false, voiceMode: "off" },
    settings: settings({ staticDir: null }),
  });
  const url = await listen(bare);
  const page = await fetch(`${url}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /not built/);
  assert.equal((await fetch(`${url}/api/incidents`)).status, 200);
  bare.close();
});

test("the webhook listener never serves the dashboard", async () => {
  for (const path of ["/", "/api/incidents", "/api/config", "/api/metrics", "/api/replay", "/index.html"]) {
    for (const method of ["GET", "POST"]) {
      const res = await fetch(webhookUrl + path, { method });
      assert.equal(res.status, 404, `${method} ${path} on the webhook listener`);
    }
  }
});

test("startDashboard binds the loopback address only, on its own port", async () => {
  const probe = await new Promise<number>((resolve) => {
    const s = createEarshotServer({ config: { grafana: config.grafana }, store });
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
  const logs: string[] = [];
  const server = startDashboard(
    { config: { ...config, port: 3001 }, store, info: { agentOn: false, voiceMode: "off" }, log: (m) => logs.push(m) },
    { DASHBOARD_PORT: String(probe), DASHBOARD_STATIC_DIR: staticDir, DASHBOARD_FIXTURES_DIR: fixturesPath() },
  )!;
  await new Promise((r) => server.once("listening", r));
  try {
    const addr = server.address() as AddressInfo;
    assert.equal(addr.address, "127.0.0.1");
    assert.equal(addr.port, probe);
    assert.equal((await fetch(`http://127.0.0.1:${probe}/api/config`)).status, 200);
  } finally {
    server.close();
  }
});

test("startDashboard: off, a bad port, or the webhook's own port means no dashboard, and no crash", () => {
  const deps = { config: { ...config, port: 3001 }, store, info: { agentOn: false, voiceMode: "off" as const }, log: () => {} };
  assert.equal(startDashboard(deps, { DASHBOARD_PORT: "off" }), null);
  assert.equal(startDashboard(deps, { DASHBOARD_PORT: "banana" }), null);
  assert.equal(startDashboard(deps, { DASHBOARD_PORT: "3001" }), null);
  assert.throws(() => dashboardSettingsFrom({ DASHBOARD_PORT: "3001" }, 3001), /webhook port/);
});

test("startDashboard: a port that is already taken is logged, not thrown", async () => {
  const taken = createEarshotServer({ config: { grafana: config.grafana }, store });
  const url = await listen(taken);
  const logs: string[] = [];
  const server = startDashboard(
    { config: { ...config, port: 3001 }, store, info: { agentOn: false, voiceMode: "off" }, log: (m) => logs.push(m) },
    { DASHBOARD_PORT: new URL(url).port },
  )!;
  await new Promise((r) => setTimeout(r, 200));
  taken.close();
  server.close();
  assert.ok(logs.some((l) => /failed to listen/.test(l)), logs.join("|"));
});

test("defaults: loopback host, port 8080", () => {
  const s = dashboardSettingsFrom({}, 3001)!;
  assert.equal(s.host, "127.0.0.1");
  assert.equal(s.port, 8080);
  assert.ok(s.fixturesDir, "the repository's fixtures/ is found from a checkout");
});

test("a replayed alert, run through the real pipeline, reaches Discord marked [TEST]", async () => {
  const pstore = new IncidentStore(":memory:");
  const posted: any[] = [];
  const delivery = {
    async post(m: any) { posted.push(m); return "msg-1"; },
    async edit() {},
    async postInThread() {},
  };
  const pipeline = createPipeline({
    store: pstore,
    prometheus: createPrometheusClient("http://127.0.0.1:1", 500),
    delivery,
    log: () => {},
  });
  const hook = createEarshotServer({ config: { grafana: config.grafana }, store: pstore, onIntake: (r) => pipeline.onIntake(r) });
  const hookUrl = await listen(hook);
  const dash = createDashboardServer({
    config: { ...config, port: Number(new URL(hookUrl).port) },
    store: pstore,
    info: { agentOn: false, voiceMode: "off" },
    settings: settings(),
  });
  const url = await listen(dash);
  const res = await fetch(`${url}/api/replay`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-earshot-dashboard": "1" },
    body: JSON.stringify({ kind: "firing" }),
  });
  assert.equal(res.status, 200);
  for (let i = 0; i < 50 && posted.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
  hook.close();
  dash.close();
  assert.equal(posted.length, 1, "the briefing was posted");
  const text = JSON.stringify(posted[0]);
  assert.match(posted[0].embeds[0].title, /\[TEST\]/);
  assert.ok(!text.includes("[TEST] [TEST]"), "the tag is not doubled");
  pstore.close();
});
