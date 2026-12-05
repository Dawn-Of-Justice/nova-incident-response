"""The agent's tools. Plain functions with type hints and docstrings: ADK turns each into a
function declaration for the model. Every network call goes through one of three small seams
(`_google_get`, `_google_post`, `_prometheus_get`) so tests stub them and nothing touches
the network.

Every tool returns a dict and never raises: a failure comes back as {"status": "error"|
"unreachable"|"not_available", "message": ...} so the model can say so in STILL_OPEN.
"""
from __future__ import annotations

import json
import os
import re
import time
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from typing import Any
from urllib.parse import quote

from . import config
from .signals_spec import SIGNALS

SIGNALS_UNREACHABLE = "signals not reachable from here"
DEPLOYS_UNAVAILABLE = (
    "not available: the deploys API (GET /deploys on the world admin API) is not built yet, "
    "so what changed before the alert cannot be checked"
)

# --------------------------------------------------------------------------- seams

_SESSION = None


def _session():
    """An authorised requests session using Application Default Credentials (on Agent Runtime:
    the agent's own identity; locally: your impersonated credentials). No key files."""
    global _SESSION
    if _SESSION is None:
        import google.auth
        from google.auth.transport.requests import AuthorizedSession

        creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
        _SESSION = AuthorizedSession(creds)
        _SESSION.headers["x-goog-user-project"] = config.get("GCP_PROJECT_ID")
    return _SESSION


def _google_get(url: str) -> str:
    r = _session().get(url, timeout=20)
    r.raise_for_status()
    return r.text


def _google_post(url: str, body: dict) -> dict:
    r = _session().post(url, json=body, timeout=30)
    r.raise_for_status()
    return r.json()


def _prometheus_get(path: str, params: dict) -> dict:
    import requests

    r = requests.get(config.get("PROMETHEUS_URL").rstrip("/") + path, params=params, timeout=8)
    r.raise_for_status()
    return r.json()


# --------------------------------------------------------------------------- corpus index

_INDEX_CACHE: dict[str, Any] = {"at": 0.0, "docs": {}}
_INDEX_TTL_S = 300


def parse_metadata(jsonl: str) -> dict[str, dict]:
    """metadata.jsonl -> {id: {id, doc_type, title, url, service, date, status, version, runbook_id, uri}}"""
    docs: dict[str, dict] = {}
    for line in jsonl.splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if not row.get("id"):
            continue
        s = row.get("structData") or {}
        docs[row["id"]] = {
            "id": row["id"],
            "doc_type": str(s.get("doc_type", "")),
            "title": str(s.get("title", row["id"])),
            "url": str(s.get("url", "")),
            "service": str(s.get("service", "")),
            "date": str(s.get("date", "")),
            "status": s.get("status"),
            "version": s.get("version"),
            "runbook_id": s.get("runbook_id"),
            "uri": (row.get("content") or {}).get("uri", ""),
        }
    return docs


def _gcs_url(bucket: str, obj: str) -> str:
    return f"https://storage.googleapis.com/storage/v1/b/{quote(bucket, safe='')}/o/{quote(obj, safe='')}?alt=media"


def _index() -> dict[str, dict]:
    if _INDEX_CACHE["docs"] and time.time() - _INDEX_CACHE["at"] < _INDEX_TTL_S:
        return _INDEX_CACHE["docs"]
    text = _google_get(_gcs_url(config.get("CORPUS_BUCKET"), "corpus/metadata.jsonl"))
    _INDEX_CACHE.update(at=time.time(), docs=parse_metadata(text))
    return _INDEX_CACHE["docs"]


class _Text(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts: list[str] = []
        self._skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self._skip += 1
        elif tag in ("p", "li", "br", "tr", "h1", "h2", "h3", "h4", "div"):
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in ("script", "style") and self._skip:
            self._skip -= 1

    def handle_data(self, data):
        if not self._skip:
            self.parts.append(data)


def html_to_text(html: str) -> str:
    p = _Text()
    p.feed(html)
    text = "".join(p.parts)
    return re.sub(r"\n\s*\n+", "\n", re.sub(r"[ \t]+", " ", text)).strip()


def _document_text(doc: dict, limit: int = 6000) -> str:
    uri = doc.get("uri", "")
    m = re.match(r"gs://([^/]+)/(.+)$", uri)
    if not m:
        raise ValueError(f"document {doc['id']} has no gs:// content uri")
    return html_to_text(_google_get(_gcs_url(m.group(1), m.group(2))))[:limit]


def _strip_marks(s: str) -> str:
    return re.sub(r"<[^>]+>", "", s).replace("&nbsp;", " ").replace("&#39;", "'").replace("&quot;", '"').replace("&amp;", "&")


# --------------------------------------------------------------------------- tools


def search_corpus(query: str, doc_type: str = "") -> dict:
    """Search TinkerCart's incident records, runbooks and ownership list.

    Search by SYMPTOMS (for example "checkout timeouts queue depth rising workers idle"), not
    by the alert's service name: a past incident is filed under the service where the cause
    was, which is often not the service where the alert fired.

    Args:
        query: Free-text symptoms or topic.
        doc_type: Optional filter applied after the search: "incident", "runbook" or
            "ownership". Leave empty for all.

    Returns:
        {"status": "ok", "results": [{"doc_id", "title", "doc_type", "status", "date",
        "snippet", "url"}]}. Cite a result by writing its doc_id in square brackets.
        A result whose status is "superseded" is an OUTDATED runbook version: compare it,
        never present its steps as what to do.
    """
    try:
        serving = (
            f"projects/{config.get('GCP_PROJECT_NUMBER')}/locations/{config.get('GE_LOCATION')}"
            f"/collections/default_collection/dataStores/{config.get('GE_DATA_STORE_ID')}"
            "/servingConfigs/default_search"
        )
        host = "discoveryengine.googleapis.com"
        loc = config.get("GE_LOCATION")
        if loc != "global":
            host = f"{loc}-{host}"
        body = {"query": query, "pageSize": 8, "contentSearchSpec": {"snippetSpec": {"returnSnippet": True}}}
        data = _google_post(f"https://{host}/v1/{serving}:search", body)
        try:
            index = _index()
        except Exception:
            index = {}
        results = []
        for r in data.get("results", []):
            d = r.get("document", {})
            doc_id = d.get("id") or (d.get("name", "").split("/")[-1])
            if not doc_id:
                continue
            derived = d.get("derivedStructData", {})
            meta = index.get(doc_id, {})
            if doc_type and meta.get("doc_type") and meta["doc_type"] != doc_type:
                continue
            snippets = [_strip_marks(s.get("snippet", "")) for s in derived.get("snippets", []) if s.get("snippet")]
            answers = [_strip_marks(a.get("content", "")) for a in derived.get("extractive_answers", [])]
            results.append({
                "doc_id": doc_id,
                "title": meta.get("title") or derived.get("title") or doc_id,
                "doc_type": meta.get("doc_type", ""),
                "status": meta.get("status"),
                "date": meta.get("date", ""),
                "snippet": " ".join(snippets + answers)[:700],
                "url": meta.get("url", ""),
            })
        return {"status": "ok", "results": results, "note": "none found" if not results else ""}
    except Exception as e:  # never raise into the model loop
        return {"status": "error", "message": f"corpus search failed: {type(e).__name__}: {e}", "results": []}


def get_incident(incident_id: str) -> dict:
    """Read one past incident record in full (what happened, what fixed it).

    Args:
        incident_id: A document id such as "inc-2026-014" (from search_corpus).
    """
    try:
        doc = _index().get(incident_id)
        if not doc or doc["doc_type"] != "incident":
            return {"status": "not_found", "message": f"no incident record {incident_id}"}
        return {"status": "ok", "doc_id": doc["id"], "title": doc["title"], "date": doc["date"],
                "service": doc["service"], "text": _document_text(doc)}
    except Exception as e:
        return {"status": "error", "message": f"{type(e).__name__}: {e}"}


def get_runbook(runbook_id: str) -> dict:
    """Read the CURRENT version of a runbook. Never returns a superseded version's text.

    Args:
        runbook_id: The alert's runbook id without version (for example
            "rb-checkout-timeouts"). A versioned id such as "rb-checkout-timeouts-v3" is
            accepted and resolved to its runbook's current version.

    Returns:
        {"status": "ok", "doc_id", "version", "status": "current", "text",
        "superseded_ids": [...]} where superseded_ids are older versions listed only so you can
        flag a conflict with past practice: they must never be presented as the step to take.
        {"status": "not_found"} if the corpus has no current version.
    """
    try:
        docs = _index()
        wanted = (docs.get(runbook_id) or {}).get("runbook_id") or runbook_id
        versions = [d for d in docs.values() if d["doc_type"] == "runbook" and d.get("runbook_id") == wanted]
        current = [d for d in versions if d.get("status") == "current"]
        if not current:
            return {"status": "not_found", "message": f"no current runbook for {runbook_id}; say none found"}
        best = max(current, key=lambda d: d.get("version") or 0)
        return {
            "status": "ok", "doc_id": best["id"], "title": best["title"], "version": best.get("version"),
            "runbook_status": "current", "text": _document_text(best),
            "superseded_ids": sorted(d["id"] for d in versions if d.get("status") != "current"),
        }
    except Exception as e:
        return {"status": "error", "message": f"{type(e).__name__}: {e}"}


def get_owner(service: str) -> dict:
    """Who owns a service, from the ownership list document (own-services).

    Args:
        service: A service label such as "order-workers" or "checkout-api".

    Returns:
        {"status": "ok", "doc_id": "own-services", "lines": [lines of the list that mention
        the service], "text": full list}. Cite as [own-services].
    """
    try:
        doc = _index().get("own-services")
        if not doc:
            return {"status": "not_found", "message": "the ownership list is not in the corpus"}
        text = _document_text(doc)
        lines = [ln.strip() for ln in text.splitlines() if service.lower() in ln.lower()]
        return {"status": "ok", "doc_id": doc["id"], "service": service, "lines": lines,
                "text": text[:2500]}
    except Exception as e:
        return {"status": "error", "message": f"{type(e).__name__}: {e}"}


def get_recent_deploys(service: str, since: str = "") -> dict:
    """Recent deploys of a service. NOT AVAILABLE yet: the world's GET /deploys is not built.

    Args:
        service: A service label.
        since: Start of the window (ignored for now).
    """
    return {"status": "not_available", "message": DEPLOYS_UNAVAILABLE, "deploys": []}


# --- signals

def _parse_since(since: str, now: datetime) -> datetime:
    s = (since or "30m").strip()
    m = re.fullmatch(r"(\d+)\s*([smhd])", s)
    if m:
        n, unit = int(m.group(1)), m.group(2)
        return now - timedelta(**{{"s": "seconds", "m": "minutes", "h": "hours", "d": "days"}[unit]: n})
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def _fmt(v: float, unit: str) -> str:
    tidy = lambda x: str(float(f"{x:.2g}"))  # noqa: E731
    if unit == "seconds":
        return f"{v:.0f} s" if v >= 10 else f"{tidy(v)} s"
    if unit == "ratio":
        pct = v * 100
        return f"{round(pct, 1) if pct < 10 else round(pct)}%".replace(".0%", "%")
    if unit == "jobs":
        return f"{round(v):,} jobs"
    return f"{'0' if abs(v) < 0.005 else tidy(v)} jobs/s"


_TOLERANCE = {"seconds": 0.1, "ratio": 0.01, "jobs": 20, "jobs_per_second": 0.2}


def summarise(spec: dict, values: list[float]) -> dict:
    if not values:
        return {"id": spec["id"], "status": "no-data", "text": f"{spec['label']}: no data in the window"}
    first, last = values[0], values[-1]
    changed = abs(last - first) > _TOLERANCE[spec["unit"]]
    if changed:
        text = f"{spec['label']} went from {_fmt(first, spec['unit'])} to {_fmt(last, spec['unit'])} (peak {_fmt(max(values), spec['unit'])})"
    else:
        text = f"{spec['label']} steady at about {_fmt(last, spec['unit'])}"
    return {"id": spec["id"], "status": "changed" if changed else "steady", "text": text}


def _stub_values(spec_id: str) -> list[float]:
    """Canned workers-stall shape, used only when EARSHOT_SIGNALS_STUB=1 (local runs)."""
    return {
        "checkout_p95": [0.18, 0.2, 1.9, 6.4, 9.8],
        "checkout_failing": [0.0, 0.0, 0.0, 0.0, 0.0],
        "queue_depth": [40, 55, 600, 1500, 2300],
        "jobs_processed": [8.5, 8.2, 0.4, 0.0, 0.0],
        "db_pool": [0.31, 0.3, 0.32, 0.3, 0.31],
        "payments_p95": [0.21, 0.2, 0.22, 0.2, 0.21],
    }[spec_id]


def get_recent_signals(service: str, since: str = "30m") -> dict:
    """Read the six live metrics Earshot uses, from Prometheus, from `since` until now.

    The signals are fixed (checkout p95 latency, share of checkout failing, order queue
    depth, jobs processed by workers, database pool use, payments p95 latency). They are NOT
    documents: describe them as live facts, never cite them with a [doc-id].

    Args:
        service: The alerting service label (for context; the signal set is fixed).
        since: Start of the window: a duration like "30m" or "2h", or an RFC 3339 time.

    Returns:
        {"status": "ok", "signals": [{"id", "status": "changed|steady|no-data", "text"}]}, or
        {"status": "unreachable", "message": "signals not reachable from here"}. In the second
        case say so under STILL_OPEN.
    """
    now = datetime.now(timezone.utc)
    try:
        start = _parse_since(since, now)
    except Exception:
        return {"status": "error", "message": f"could not read the time window '{since}'"}
    out, reached = [], False
    for spec in SIGNALS:
        try:
            if os.environ.get("EARSHOT_SIGNALS_STUB") == "1":
                values = _stub_values(spec["id"])
            else:
                data = _prometheus_get("/api/v1/query_range", {
                    "query": spec["query"], "start": start.timestamp(), "end": now.timestamp(), "step": "15s",
                })
                series = (data.get("data", {}).get("result") or [])
                values = [float(v[1]) for v in (series[0]["values"] if series else []) if v[1] not in ("NaN", "+Inf", "-Inf")]
            reached = True
            out.append(summarise(spec, values))
        except Exception:
            out.append({"id": spec["id"], "status": "no-data", "text": f"{spec['label']}: could not be read"})
    if not reached:
        return {"status": "unreachable", "message": SIGNALS_UNREACHABLE, "service": service}
    return {"status": "ok", "service": service, "since": start.isoformat(), "signals": out}


TOOLS = [search_corpus, get_incident, get_runbook, get_owner, get_recent_signals, get_recent_deploys]
