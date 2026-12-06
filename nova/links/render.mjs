// Renders TinkerCart's records (the corpus HTML: a <header> of "Field: value" lines and an
// <article>) as pages of an internal engineering wiki. Inline CSS only: the pages are served
// with a content security policy that allows no scripts and no outside requests.

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const strip = (html) => html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
const slug = (s) => strip(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

const TYPE = {
  runbook: { label: "Runbook", plural: "Runbooks", icon: "▤" },
  incident: { label: "Incident review", plural: "Incident reviews", icon: "◉" },
  ownership: { label: "Ownership", plural: "Ownership", icon: "◎" },
  deploy: { label: "Deploy log", plural: "Deploy logs", icon: "⇡" },
};

/** The header's "Field: value" lines, as an object with lower-case keys. */
export function headerFields(html) {
  const header = html.match(/<header>([\s\S]*?)<\/header>/i)?.[1] ?? "";
  const fields = {};
  for (const m of header.matchAll(/<p><strong>([^<:]+):<\/strong>\s*([\s\S]*?)<\/p>/gi)) fields[m[1].trim().toLowerCase()] = strip(m[2]);
  return fields;
}

const CSS = `
:root{--ink:#1b1a33;--muted:#5d5b7a;--line:#e6e4f2;--bg:#f7f6fc;--card:#fff;--brand:#1E1B4B;--accent:#FF6B4A;--lav:#A5B4FC;--ok:#0f7b52;--okbg:#e5f6ee;--warn:#9a5b00;--warnbg:#fff4e0;--bad:#b42318;--badbg:#fdeceb}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 "Segoe UI",Inter,Roboto,system-ui,-apple-system,sans-serif}
a{color:#3b3bb8;text-decoration:none}a:hover{text-decoration:underline}
.top{background:var(--brand);color:#fff}
.top .in{max-width:1180px;margin:0 auto;padding:12px 24px;display:flex;align-items:center;gap:14px}
.logo{display:flex;align-items:center;gap:10px;font-weight:700;letter-spacing:-.2px;color:#fff}
.logo b{display:inline-grid;place-items:center;width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg,var(--accent),#ff9a7a);color:#fff;font-size:15px}
.top .sub{color:#c7c9ff;font-size:14px}
.top .right{margin-left:auto;font-size:13px;color:#c7c9ff}
.crumbs{max-width:1180px;margin:0 auto;padding:18px 24px 0;font-size:14px;color:var(--muted)}
.crumbs a{color:var(--muted)}
.wrap{max-width:1180px;margin:0 auto;padding:10px 24px 64px;display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:32px}
@media(max-width:960px){.wrap{grid-template-columns:1fr}}
.doc{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:34px 42px;box-shadow:0 1px 2px rgba(27,26,51,.04),0 8px 28px rgba(27,26,51,.05)}
.kicker{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px}
.pill{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;padding:3px 10px;border-radius:999px;border:1px solid var(--line);background:#fafaff;color:var(--muted);text-transform:uppercase;letter-spacing:.4px}
.pill.type{background:#eef0ff;border-color:#dfe2ff;color:#3b3bb8}
.pill.ok{background:var(--okbg);border-color:#bfe8d4;color:var(--ok)}
.pill.warn{background:var(--warnbg);border-color:#ffd9a3;color:var(--warn)}
.pill.sev{background:var(--badbg);border-color:#f7c7c3;color:var(--bad)}
h1{font-size:30px;line-height:1.25;letter-spacing:-.4px;margin:4px 0 18px}
.doc h2{font-size:21px;letter-spacing:-.2px;margin:34px 0 10px;padding-top:6px;border-top:1px solid var(--line)}
.doc h2:first-of-type{border-top:0}
.doc h3{font-size:17px;margin:24px 0 6px}
.doc p,.doc li{max-width:78ch}
.doc code{font:13.5px/1.4 "Cascadia Code",Consolas,ui-monospace,monospace;background:#f2f1fa;border:1px solid #e7e5f5;border-radius:6px;padding:1px 6px;color:#2b2a52;word-break:break-word}
.doc pre{background:#16133A;color:#e8e7ff;border-radius:10px;padding:14px 16px;overflow:auto}
.doc pre code{background:none;border:0;color:inherit;padding:0}
.doc ol,.doc ul{padding-left:26px}.doc li{margin:6px 0}
.doc ol>li::marker{font-weight:700;color:var(--brand)}
.doc table{border-collapse:collapse;width:100%;margin:14px 0;font-size:14.5px}
.doc th,.doc td{border-bottom:1px solid var(--line);padding:9px 10px;text-align:left;vertical-align:top}
.doc th{background:#f6f5fd;font-weight:600;color:var(--muted);font-size:13px;text-transform:uppercase;letter-spacing:.3px}
.doc blockquote{margin:14px 0;padding:10px 16px;border-left:4px solid var(--lav);background:#f6f6ff;border-radius:0 8px 8px 0;color:#3a3960}
.doc li[data-human-check]{background:var(--warnbg);border:1px solid #ffd9a3;border-radius:10px;padding:10px 14px 10px 14px;margin:10px 0;list-style-position:outside}
.doc li[data-human-check]::before{content:"Needs a person to confirm";display:block;font-size:11.5px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:var(--warn);margin-bottom:4px}
.doc ol.options{list-style:none;padding:0;counter-reset:opt;display:grid;gap:12px}
.doc ol.options>li{counter-increment:opt;border:1px solid var(--line);border-radius:12px;padding:14px 16px 12px;margin:0;background:#fcfcff;position:relative}
.doc ol.options>li::before{content:"Option " counter(opt);display:block;font-size:11.5px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:#3b3bb8;margin-bottom:4px}
.doc ol.options>li[data-human-check]{background:var(--warnbg);border-color:#ffd9a3}
.doc ol.options>li[data-human-check]::before{content:"Option " counter(opt) " · needs a person to confirm";color:var(--warn)}
.banner{border-radius:12px;padding:14px 16px;margin:0 0 22px;font-size:15px;display:flex;gap:12px;align-items:flex-start}
.banner.warn{background:var(--warnbg);border:1px solid #ffd9a3;color:#5c3a00}
.banner b{font-size:18px;line-height:1}
.side .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px 20px;margin-bottom:16px;position:sticky;top:16px}
.side h4{margin:0 0 10px;font-size:12px;letter-spacing:.6px;text-transform:uppercase;color:var(--muted)}
.meta{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;font-size:14px;margin:0}
.meta dt{color:var(--muted)}.meta dd{margin:0;font-weight:600;word-break:break-word}
.toc{list-style:none;margin:0;padding:0;font-size:14px}.toc li{margin:4px 0}.toc a{color:#3a3960}
.foot{max-width:1180px;margin:0 auto;padding:0 24px 40px;color:var(--muted);font-size:13px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(320px,100%),1fr));gap:14px;margin:10px 0 28px}
.tile{display:block;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;color:var(--ink);transition:border-color .15s,transform .15s}
.tile:hover{border-color:#c9ccff;transform:translateY(-1px);text-decoration:none}
.tile .t{font-weight:650;margin:6px 0 4px;line-height:1.35}.tile .s{font-size:13px;color:var(--muted)}
.idx h2{font-size:19px;margin:26px 0 4px}
/* Phones: last, so it wins over the rules above */
@media(max-width:640px){.doc{padding:22px}.foot{padding-left:14px;padding-right:14px}.top .sub,.top .right{display:none}.wrap,.crumbs,.top .in{padding-left:14px;padding-right:14px}.doc table{display:block;overflow-x:auto}.side .card{position:static}h1{font-size:25px}}
`;

function shell({ title, crumbs, body, side = "" }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · TinkerCart Engineering</title><style>${CSS}</style></head><body>
<div class="top"><div class="in"><a class="logo" href="/docs"><b>T</b>TinkerCart Engineering</a><span class="sub">Runbooks &amp; incident reviews</span>
<span class="right">Read-only · linked from Nova</span></div></div>
<div class="crumbs">${crumbs}</div>
<div class="wrap"><main>${body}</main><aside class="side">${side}</aside></div>
<div class="foot">TinkerCart is a fictional company built for the Nova demo. These pages are its written history, served read-only to the people Nova pages.</div>
</body></html>`;
}

function statusPill(type, f) {
  const s = (f.status || "").toLowerCase();
  if (!s) return "";
  if (s === "current") return `<span class="pill ok">● Current</span>`;
  if (s === "superseded") return `<span class="pill warn">▲ Superseded</span>`;
  if (s === "resolved") return `<span class="pill ok">✓ Resolved</span>`;
  return `<span class="pill">${esc(cap(s))}</span>`;
}

/**
 * One record as a wiki page. `doc` is its index entry ({ type, title, status, runbookId, ... });
 * `current` is the current version of the same runbook when this one is superseded.
 */
export function renderDoc(html, { id, type, current }) {
  const f = headerFields(html);
  let article = html.match(/<article>([\s\S]*?)<\/article>/i)?.[1] ?? html.replace(/^[\s\S]*<body[^>]*>|<\/body>[\s\S]*$/gi, "");
  const t = TYPE[type] ?? { label: cap(type || "Record"), plural: cap(type || "Records") };
  const h1 = article.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const title = h1 ? strip(h1[1]) : f.title || id;
  article = article.replace(/<h1[^>]*>[\s\S]*?<\/h1>/i, "");
  // Section anchors and the contents list.
  const toc = [];
  article = article.replace(/<h2>([\s\S]*?)<\/h2>/gi, (_m, inner) => {
    const a = slug(inner) || `s${toc.length + 1}`;
    toc.push({ a, text: strip(inner) });
    return `<h2 id="${a}">${inner}</h2>`;
  });
  const kicker = [`<span class="pill type">${t.icon ?? ""} ${esc(t.label)}</span>`, statusPill(type, f), f.severity ? `<span class="pill sev">${esc(f.severity)}</span>` : "", f.version ? `<span class="pill">v${esc(f.version)}</span>` : ""].join("");
  const banner =
    (f.status || "").toLowerCase() === "superseded"
      ? `<div class="banner warn"><b>▲</b><div><strong>This runbook is superseded.</strong> Do not follow it during an incident.${current ? ` The current version is <a href="/docs/${esc(current.id)}">${esc(current.title)}</a>.` : ""}</div></div>`
      : "";
  const metaRows = [
    ["Service", f.service && `<code>${esc(f.service)}</code>`],
    ["Owner", f.owner && esc(cap(f.owner))],
    ["Runbook", f.runbook && `<code>${esc(f.runbook)}</code>`],
    ["Version", f.version],
    ["Date", f.date],
    ["Severity", f.severity],
    ["Symptoms", f.symptoms && esc(f.symptoms)],
    ["Document", `<code>${esc(id)}</code>`],
  ].filter(([, v]) => v);
  const side = `<div class="card"><h4>Details</h4><dl class="meta">${metaRows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>
${toc.length ? `<h4 style="margin-top:18px">On this page</h4><ul class="toc">${toc.map((s) => `<li><a href="#${s.a}">${esc(s.text)}</a></li>`).join("")}</ul>` : ""}</div>`;
  const crumbs = `<a href="/docs">Engineering wiki</a> / <a href="/docs#${type}">${esc(t.plural)}</a> / ${esc(id)}`;
  return shell({ title, crumbs, side, body: `<article class="doc"><div class="kicker">${kicker}</div><h1>${esc(title)}</h1>${banner}${article}</article>` });
}

/** The front page: every record, grouped by type, newest first. */
export function renderIndex(docs) {
  const groups = new Map();
  for (const [id, d] of docs) {
    const key = d.type || "other";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ id, ...d });
  }
  const order = ["runbook", "incident", "ownership", "deploy"];
  const keys = [...groups.keys()].sort((a, b) => (order.indexOf(a) + 99 * (order.indexOf(a) < 0)) - (order.indexOf(b) + 99 * (order.indexOf(b) < 0)));
  const sections = keys
    .map((k) => {
      const t = TYPE[k] ?? { plural: cap(k) };
      const items = groups.get(k).sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")) || a.id.localeCompare(b.id));
      const tiles = items
        .map(
          (d) => `<a class="tile" href="/docs/${esc(d.id)}"><div class="kicker">${statusPill(k, d)}${d.service ? `<span class="pill">${esc(d.service)}</span>` : ""}</div>
<div class="t">${esc(d.title)}</div><div class="s"><code>${esc(d.id)}</code>${d.owner ? ` · ${esc(cap(d.owner))}` : ""}${d.date ? ` · ${esc(d.date)}` : ""}</div></a>`,
        )
        .join("");
      return `<h2 id="${k}">${esc(t.plural)} <span style="color:var(--muted);font-weight:500">(${items.length})</span></h2><div class="grid">${tiles}</div>`;
    })
    .join("");
  return shell({
    title: "Engineering wiki",
    crumbs: "Engineering wiki",
    body: `<div class="idx"><h1>Engineering wiki</h1><p style="color:var(--muted);margin-top:-8px">Runbooks, incident reviews and ownership for TinkerCart's checkout path.</p>${sections}</div>`,
  });
}
