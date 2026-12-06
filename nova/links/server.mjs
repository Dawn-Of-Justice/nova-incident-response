// nova-links: the public, read-only side of Nova's links. Briefings, PagerDuty pages and Nova's
// chat posts link here instead of to addresses that only work inside the network.
//
//   GET /docs/<id>            a TinkerCart record (past incident, runbook, ownership) from the
//                             corpus bucket, by its id in metadata.jsonl. Fictional demo data.
//   GET /public-dashboards/*  Grafana's read-only public dashboard, and the few paths it needs
//   GET /public/*             (its static files and its public query API), proxied to Grafana
//   *   /api/public/*         over the VPC. Only when GRAFANA_URL is set. Nothing else of Grafana
//                             is reachable: no login, no admin, no other dashboards.
//
// Runs on Cloud Run as the earshot-server service account (read access to the corpus bucket),
// with Direct VPC egress for private addresses only. No dependencies: Node's own fetch and http.

import { createServer } from "node:http";

const PORT = Number(process.env.PORT || 8080);
const BUCKET = process.env.CORPUS_BUCKET || "hackathon-510415-tinkercart-corpus";
const PREFIX = process.env.CORPUS_PREFIX || "corpus/";
const GRAFANA_URL = (process.env.GRAFANA_URL || "").replace(/\/+$/, "");
const CACHE_MS = 5 * 60_000;

// --- Google access token from the metadata server (Cloud Run), cached until near expiry ------
let token = { value: "", until: 0 };
async function accessToken() {
  if (token.value && Date.now() < token.until) return token.value;
  const res = await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", {
    headers: { "Metadata-Flavor": "Google" },
  });
  if (!res.ok) throw new Error(`metadata token: ${res.status}`);
  const body = await res.json();
  token = { value: body.access_token, until: Date.now() + (body.expires_in - 60) * 1000 };
  return token.value;
}

async function readObject(name) {
  const res = await fetch(`https://storage.googleapis.com/storage/v1/b/${BUCKET}/o/${encodeURIComponent(name)}?alt=media`, {
    headers: { authorization: `Bearer ${await accessToken()}` },
  });
  if (!res.ok) throw new Error(`gs://${BUCKET}/${name}: ${res.status}`);
  return res.text();
}

// --- The corpus index: id -> object name and title, from metadata.jsonl ----------------------
let index = { docs: new Map(), at: 0 };
async function corpusIndex() {
  if (index.docs.size && Date.now() - index.at < CACHE_MS) return index.docs;
  const text = await readObject(`${PREFIX}metadata.jsonl`);
  const docs = new Map();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    const uri = String(row.content?.uri ?? "");
    const prefix = `gs://${BUCKET}/`;
    if (!row.id || !uri.startsWith(prefix)) continue;
    docs.set(String(row.id), { object: uri.slice(prefix.length), title: String(row.structData?.title ?? row.id), status: row.structData?.status });
  }
  index = { docs, at: Date.now() };
  return docs;
}

// --- Responses ------------------------------------------------------------------------------
const SAFE = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};
// Records are static HTML written by the team: no scripts, no outside requests.
const DOC_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SAFE, "content-type": "text/plain; charset=utf-8", ...headers });
  res.end(body);
}

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const BANNER = `<div style="font:13px/1.4 system-ui,sans-serif;background:#1E1B4B;color:#fff;padding:8px 14px">
<strong>TinkerCart records</strong> · a fictional company built for the Nova demo · read-only</div>`;

async function serveDoc(res, id) {
  if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(id)) return send(res, 404, "Not found");
  const doc = (await corpusIndex()).get(id);
  if (!doc) return send(res, 404, "No such record");
  let html = await readObject(doc.object);
  html = /<body[^>]*>/i.test(html) ? html.replace(/<body[^>]*>/i, (m) => `${m}${BANNER}`) : `${BANNER}${html}`;
  send(res, 200, html, { "content-type": "text/html; charset=utf-8", "content-security-policy": DOC_CSP, "cache-control": "public, max-age=300" });
}

async function serveIndex(res) {
  const docs = await corpusIndex();
  const items = [...docs.entries()].map(([id, d]) => `<li><a href="/docs/${escape(id)}">${escape(d.title)}</a> <code>${escape(id)}</code>${d.status ? ` · ${escape(d.status)}` : ""}</li>`).join("");
  send(res, 200, `<!doctype html><meta charset="utf-8"><title>Nova · TinkerCart records</title>${BANNER}<ul style="font:15px/1.6 system-ui,sans-serif">${items}</ul>`, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": DOC_CSP,
  });
}

// --- Grafana's public dashboard, and only that ----------------------------------------------
const GRAFANA_ALLOWED = [
  { re: /^\/public-dashboards\/[A-Za-z0-9]+\/?$/, methods: ["GET", "HEAD"] },
  { re: /^\/public\/(build|img|fonts|plugins|lib)\//, methods: ["GET", "HEAD"] },
  { re: /^\/api\/public\/dashboards\/[A-Za-z0-9]+(\/.*)?$/, methods: ["GET", "HEAD", "POST"] },
  { re: /^\/api\/frontend-metrics$/, methods: ["POST"] },
];

async function proxyGrafana(req, res, url) {
  const rule = GRAFANA_URL && GRAFANA_ALLOWED.find((r) => r.re.test(url.pathname));
  if (!rule || !rule.methods.includes(req.method)) return send(res, 404, "Not found");
  const body = req.method === "POST" ? await readBody(req, 64 * 1024) : undefined;
  const upstream = await fetch(`${GRAFANA_URL}${url.pathname}${url.search}`, {
    method: req.method,
    // Nothing from the visitor's browser is passed on but what a query needs: no cookies, no auth.
    headers: { accept: req.headers.accept ?? "*/*", ...(body ? { "content-type": "application/json" } : {}) },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  const headers = { ...SAFE };
  for (const h of ["content-type", "cache-control", "etag", "last-modified"]) {
    const v = upstream.headers.get(h);
    if (v) headers[h] = v;
  }
  res.writeHead(upstream.status >= 300 && upstream.status < 400 ? 404 : upstream.status, headers);
  res.end(Buffer.from(await upstream.arrayBuffer()));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) return reject(new Error("body too large"));
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// --- Routing --------------------------------------------------------------------------------
createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://nova-links");
  try {
    if (url.pathname === "/healthz") return send(res, 200, "ok");
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/docs" || url.pathname === "/docs/")) return await serveIndex(res);
    const doc = url.pathname.match(/^\/docs\/([^/]+)\/?$/);
    if (doc && (req.method === "GET" || req.method === "HEAD")) return await serveDoc(res, decodeURIComponent(doc[1]));
    return await proxyGrafana(req, res, url);
  } catch (err) {
    console.log(JSON.stringify({ severity: "ERROR", message: "request failed", path: url.pathname, error: String(err) }));
    if (!res.headersSent) send(res, 502, "Could not load that right now");
    else res.end();
  }
}).listen(PORT, () => console.log(JSON.stringify({ severity: "INFO", message: "nova-links listening", port: PORT, grafana: Boolean(GRAFANA_URL) })));
