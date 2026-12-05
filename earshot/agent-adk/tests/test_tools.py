"""Tool tests with every network seam stubbed."""
import json
import re
from pathlib import Path

import pytest

from earshot_agent import tools

REPO = Path(__file__).resolve().parents[3]

META = (REPO / "fixtures" / "metadata.sample.jsonl").read_text(encoding="utf-8").replace("gs://BUCKET", "gs://b")
HTML = {
    "corpus/runbooks/rb-checkout-timeouts-v3.html": "<html><body><h1>Runbook v3</h1><p>Check payments p95 first.</p><script>x=1</script></body></html>",
    "corpus/runbooks/rb-checkout-timeouts-v2.html": "<p>Restart the workers first.</p>",
    "corpus/incidents/inc-2026-014.html": "<p>Workers stalled; restart fixed it.</p>",
    "corpus/other/own-services.html": "<ul><li>order-workers: priya (backup arjun)</li><li>checkout-api: arjun</li></ul>",
}


@pytest.fixture(autouse=True)
def stub_google(monkeypatch):
    tools._INDEX_CACHE.update(at=0.0, docs={})
    monkeypatch.delenv("EARSHOT_SIGNALS_STUB", raising=False)

    def fake_get(url):
        if "metadata.jsonl" in url or "metadata" in url and "corpus%2Fmetadata" in url:
            return META
        from urllib.parse import unquote
        obj = unquote(url.split("/o/")[1].split("?")[0])
        if obj == "corpus/metadata.jsonl":
            return META
        return HTML[obj]

    monkeypatch.setattr(tools, "_google_get", fake_get)


def test_signals_spec_matches_the_backend():
    ts = (REPO / "earshot" / "backend" / "src" / "evidence" / "signals.ts").read_text(encoding="utf-8")
    from earshot_agent.signals_spec import SIGNALS

    for spec in SIGNALS:
        assert spec["query"] in ts, spec["id"]
    assert len(SIGNALS) == 6


def test_get_runbook_returns_current_only(monkeypatch):
    out = tools.get_runbook("rb-checkout-timeouts")
    assert out["status"] == "ok" and out["doc_id"] == "rb-checkout-timeouts-v3"
    assert "payments p95" in out["text"] and "x=1" not in out["text"]
    assert out["superseded_ids"] == ["rb-checkout-timeouts-v2"]
    assert "Restart the workers first" not in out["text"]


def test_get_runbook_accepts_versioned_id_and_resolves_to_current():
    assert tools.get_runbook("rb-checkout-timeouts-v2")["doc_id"] == "rb-checkout-timeouts-v3"


def test_get_runbook_unknown_says_not_found():
    assert tools.get_runbook("rb-nothing")["status"] == "not_found"


def test_get_owner_finds_the_service_line():
    out = tools.get_owner("order-workers")
    assert out["doc_id"] == "own-services" and any("priya" in ln for ln in out["lines"])


def test_get_incident_rejects_non_incidents():
    assert tools.get_incident("rb-checkout-timeouts-v3")["status"] == "not_found"
    assert "restart" in tools.get_incident("inc-2026-014")["text"]


def test_deploys_is_a_stub():
    out = tools.get_recent_deploys("checkout-api")
    assert out["status"] == "not_available" and "not available" in out["message"]


def test_search_corpus_returns_doc_ids_with_status(monkeypatch):
    posted = {}

    def fake_post(url, body):
        posted.update(url=url, body=body)
        return {"results": [
            {"document": {"id": "inc-2026-014", "derivedStructData": {"snippets": [{"snippet": "<b>Workers</b> stalled"}]}}},
            {"document": {"name": "projects/1/locations/global/collections/default_collection/dataStores/d/branches/0/documents/rb-checkout-timeouts-v2",
                          "derivedStructData": {}}},
        ]}

    monkeypatch.setattr(tools, "_google_post", fake_post)
    out = tools.search_corpus("checkout timeouts")
    assert "dataStores/tinkercart-corpus/servingConfigs/default_search:search" in posted["url"]
    assert "projects/689415686498/locations/global" in posted["url"]  # the project NUMBER, not the id
    ids = [r["doc_id"] for r in out["results"]]
    assert ids == ["inc-2026-014", "rb-checkout-timeouts-v2"]
    assert out["results"][0]["snippet"] == "Workers stalled"
    assert out["results"][1]["status"] == "superseded"
    only_rb = tools.search_corpus("x", doc_type="runbook")
    assert [r["doc_id"] for r in only_rb["results"]] == ["rb-checkout-timeouts-v2"]


def test_search_corpus_failure_is_a_result_not_an_exception(monkeypatch):
    def boom(url, body):
        raise RuntimeError("403")

    monkeypatch.setattr(tools, "_google_post", boom)
    out = tools.search_corpus("x")
    assert out["status"] == "error" and out["results"] == []


def test_signals_unreachable_degrades_gracefully(monkeypatch):
    def boom(path, params):
        raise ConnectionError("timed out")

    monkeypatch.setattr(tools, "_prometheus_get", boom)
    out = tools.get_recent_signals("checkout-api", "30m")
    assert out == {"status": "unreachable", "message": "signals not reachable from here", "service": "checkout-api"}


def test_signals_summarised(monkeypatch):
    seen = []

    def fake(path, params):
        seen.append(params["query"])
        vals = [[0, "40"], [15, "2300"]] if "queue_depth" in params["query"] else [[0, "0.2"], [15, "0.2"]]
        return {"data": {"result": [{"values": vals}]}}

    monkeypatch.setattr(tools, "_prometheus_get", fake)
    out = tools.get_recent_signals("checkout-api", "45m")
    assert len(seen) == 6 and out["status"] == "ok"
    q = next(s for s in out["signals"] if s["id"] == "queue_depth")
    assert q["status"] == "changed" and "40 jobs to 2,300 jobs" in q["text"]


def test_signals_stub_mode(monkeypatch):
    monkeypatch.setenv("EARSHOT_SIGNALS_STUB", "1")
    out = tools.get_recent_signals("checkout-api")
    assert out["status"] == "ok" and any(s["status"] == "changed" for s in out["signals"])


def test_since_parsing():
    from datetime import datetime, timezone

    now = datetime(2026, 12, 6, 12, 0, tzinfo=timezone.utc)
    assert tools._parse_since("2h", now).hour == 10
    assert tools._parse_since("2026-12-05T17:22:40Z", now).day == 5


def test_agent_is_wired_with_all_tools():
    from earshot_agent.agent import root_agent

    names = {t.__name__ for t in root_agent.tools}
    assert names == {"search_corpus", "get_incident", "get_runbook", "get_owner", "get_recent_signals", "get_recent_deploys"}
    for label in ["SEEN_BEFORE", "WHAT_HELPED", "FIRST_CHECK", "CONFLICT", "STILL_OPEN"]:
        assert label in root_agent.instruction
