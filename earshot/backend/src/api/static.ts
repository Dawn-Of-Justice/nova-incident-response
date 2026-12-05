// Serves the built dashboard frontend (earshot/frontend, built into `public/` by the Dockerfile).
// Plain files, no build step in the backend. Unknown paths without a file extension fall back to
// index.html so the single-page app can route; a missing bundle says so instead of failing.

import { readFile, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const NOT_BUILT = `<!doctype html><meta charset="utf-8"><title>Earshot dashboard</title>
<body style="font:16px system-ui;max-width:40rem;margin:3rem auto;padding:0 1rem">
<h1>Earshot dashboard</h1>
<p>The dashboard frontend is not built on this machine, so there is no page to show. The API works:
<a href="/api/incidents">/api/incidents</a>, <a href="/api/metrics">/api/metrics</a>, <a href="/api/config">/api/config</a>.</p>
<p>Build it with <code>npm ci &amp;&amp; npm run build</code> in <code>earshot/frontend</code> and copy <code>dist/</code> to
<code>earshot/backend/public</code>, or set <code>DASHBOARD_STATIC_DIR</code>. The Docker image does this.</p>`;

function plain(res: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}, headOnly = false): void {
  res.writeHead(status, {
    "content-type": type,
    "content-length": Buffer.byteLength(body),
    "x-content-type-options": "nosniff",
    "content-security-policy": CSP,
    ...extra,
  });
  res.end(headOnly ? undefined : body);
}

export async function serveStatic(root: string | null, urlPath: string, res: ServerResponse, headOnly = false): Promise<void> {
  if (!root) return plain(res, urlPath === "/" ? 200 : 404, "text/html; charset=utf-8", NOT_BUILT, { "cache-control": "no-store" }, headOnly);

  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return plain(res, 400, "text/plain; charset=utf-8", "bad path", {}, headOnly);
  }
  if (decoded.includes("\0")) return plain(res, 400, "text/plain; charset=utf-8", "bad path", {}, headOnly);

  const base = resolve(root);
  const wanted = resolve(join(base, normalize(decoded === "/" ? "/index.html" : decoded)));
  // Whatever the path says, the file must be inside the bundle directory.
  if (wanted !== base && !wanted.startsWith(base + sep)) return plain(res, 404, "text/plain; charset=utf-8", "not found", {}, headOnly);

  let file = wanted;
  let isFile = await stat(file).then((s) => s.isFile(), () => false);
  if (!isFile) {
    if (extname(decoded)) return plain(res, 404, "text/plain; charset=utf-8", "not found", {}, headOnly);
    file = join(base, "index.html"); // single-page app fallback
    isFile = await stat(file).then((s) => s.isFile(), () => false);
    if (!isFile) return plain(res, 200, "text/html; charset=utf-8", NOT_BUILT, { "cache-control": "no-store" }, headOnly);
  }

  const body = await readFile(file);
  const hashed = file.includes(`${sep}assets${sep}`);
  plain(res, 200, TYPES[extname(file).toLowerCase()] ?? "application/octet-stream", body, {
    "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
  }, headOnly);
}
