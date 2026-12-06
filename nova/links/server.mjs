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
import { renderDoc, renderIndex } from "./render.mjs";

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
    const s = row.structData ?? {};
    docs.set(String(row.id), {
      object: uri.slice(prefix.length),
      title: String(s.title ?? row.id),
      type: s.doc_type,
      status: s.status,
      service: s.service,
      owner: s.owner,
      date: s.date,
      runbookId: s.runbook_id,
      version: s.version,
    });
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

async function serveDoc(res, id) {
  if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(id)) return send(res, 404, "Not found");
  const docs = await corpusIndex();
  const doc = docs.get(id);
  if (!doc) return send(res, 404, "No such record");
  const html = await readObject(doc.object);
  // A superseded runbook points to the current version of the same runbook.
  const current =
    doc.type === "runbook" && doc.status === "superseded"
      ? [...docs.entries()].map(([cid, d]) => ({ id: cid, ...d })).find((d) => d.runbookId === doc.runbookId && d.status === "current")
      : undefined;
  send(res, 200, renderDoc(html, { id, type: doc.type, current }), {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": DOC_CSP,
    "cache-control": "public, max-age=300",
  });
}

async function serveIndex(res) {
  send(res, 200, renderIndex(await corpusIndex()), { "content-type": "text/html; charset=utf-8", "content-security-policy": DOC_CSP, "cache-control": "public, max-age=120" });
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
    // /runbooks/<runbook_id>: the current version of a runbook (alerts know the id, not the version).
    const rb = url.pathname.match(/^\/runbooks\/([a-z0-9-]{3,60})\/?$/);
    if (rb && (req.method === "GET" || req.method === "HEAD")) {
      const docs = await corpusIndex();
      const current = [...docs.entries()].find(([, d]) => d.type === "runbook" && d.runbookId === rb[1] && d.status === "current");
      if (!current) return send(res, 404, "No current version of that runbook");
      res.writeHead(302, { ...SAFE, location: `/docs/${current[0]}`, "cache-control": "public, max-age=60" });
      return res.end();
    }
    const doc = url.pathname.match(/^\/docs\/([^/]+)\/?$/);
    if (doc && (req.method === "GET" || req.method === "HEAD")) return await serveDoc(res, decodeURIComponent(doc[1]));
    return await proxyGrafana(req, res, url);
  } catch (err) {
    console.log(JSON.stringify({ severity: "ERROR", message: "request failed", path: url.pathname, error: String(err) }));
    if (!res.headersSent) send(res, 502, "Could not load that right now");
    else res.end();
  }
}).listen(PORT, () => console.log(JSON.stringify({ severity: "INFO", message: "nova-links listening", port: PORT, grafana: Boolean(GRAFANA_URL) })));
