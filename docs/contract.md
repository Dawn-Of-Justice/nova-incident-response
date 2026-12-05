# The contract between `world/` and `earshot/`

Version 0.1 (draft, 2026-12-05). Both people agree to this before building. A change here is a
commit of its own, announced to the other person the same day.

Six interfaces: the Google Cloud names, the vocabulary, the alert, the documents, the metrics
API and the world admin API.

---

## 0. Google Cloud (one shared project)

One project for both halves. Both people use the same env var names; values go in each
person's own `.env`, never in git.

| Env var | What | Set up by |
|---|---|---|
| `GCP_PROJECT_ID` | project id | together |
| `GCP_PROJECT_NUMBER` | project number (data store paths need the number) | together |
| `GE_LOCATION` | `global` | together |
| `GE_APP_ID` | the Gemini Enterprise app (engine) id; cannot be changed later | together |
| `GE_DATA_STORE_ID` | the corpus data store | A |
| `CORPUS_BUCKET` | Cloud Storage bucket for the corpus | A |
| `GOOGLE_APPLICATION_CREDENTIALS` | path to the server's credentials file | each, own machine |

- **A** creates the bucket and the data store, imports documents, and marks the filter fields
  indexable in the schema.
- **Together** (first session): project, billing, licence or trial, the app, and connecting
  the data store to it.
- **B** only reads: queries the app, never writes to the store or the bucket.

**Where joint runs happen:** both halves on one machine (`docker compose` for the world,
Earshot beside it), so `<world>` and `<earshot>` below are `localhost`. For working apart,
B uses `fixtures/`; A points the webhook at a request catcher.

---

## 1. Names (the vocabulary both halves use)

Services of the fake company ("Kirana Cart", a small online shop):

| `service` label | What it is |
|---|---|
| `checkout-api` | HTTP API that takes orders |
| `order-queue` | job queue between the API and the workers |
| `order-workers` | background workers that process orders |
| `orders-db` | the database |
| `payments-gateway` | the outside payment provider (simulated) |

Severities: `page` (wakes someone) and `ticket` (does not). Earshot briefs only `page`.

Document ids: lowercase letters, digits and hyphens, 1-63 characters, starting with a letter.
This is our convention; Gemini Enterprise documents that rule for structured-data ids, and
following it everywhere is the safe choice. Patterns:

- incident record: `inc-2026-014`
- runbook: `rb-order-queue-backlog-v3` (the version is part of the id; each version is its own document)
- ownership list: `own-services`
- deploy note: `dep-checkout-api-v41`

---

## 2. The alert (world → Earshot)

Monitoring is Prometheus for metrics and **Grafana alerting** for the webhook. We chose
Grafana's webhook because its payload and signature are documented in full
(see [research/alerting-and-metrics.md](research/alerting-and-metrics.md)).

- **Endpoint:** `POST http://<earshot>:3001/hooks/grafana`
- **Signature:** HMAC-SHA256, hex, in header `X-Grafana-Alerting-Signature`.
  Timestamp header `X-Grafana-Alerting-Timestamp` (we set this name in the contact point).
  Signed string is `timestamp + ":" + raw body`. Earshot rejects a timestamp older than 5 minutes.
  The exact signed string must be confirmed against one real request (open question Q5).
- **Secret:** env var `GRAFANA_WEBHOOK_SECRET` on both sides. Never in git.
- **Resolved messages:** sent (do not tick "Disable resolved message").
- **Grouping:** Grafana notification policy groups by `alertname` and `service`.

Body: Grafana's default webhook payload, unchanged. Earshot reads these fields:

| Field | Use |
|---|---|
| `status` | `firing` opens or updates an incident, `resolved` closes it |
| `groupKey` | **incident key**: one incident per groupKey while it is firing |
| `alerts[].fingerprint` | one alert inside the incident; repeats update, never duplicate |
| `alerts[].startsAt` | start of the alert window |
| `alerts[].labels` | must carry the labels below |
| `alerts[].annotations` | must carry the annotations below |
| `alerts[].values` | the numbers that crossed the threshold |
| `alerts[].generatorURL`, `dashboardURL` | the `[Alert]` citation link |

Every alert rule A writes **must** set:

| Kind | Key | Example |
|---|---|---|
| label | `alertname` | `CheckoutTimeoutsHigh` |
| label | `service` | `checkout-api` (from the table in section 1) |
| label | `severity` | `page` |
| annotation | `summary` | `Checkout p95 latency above 2s for 3m` |
| annotation | `description` | one or two sentences on what is measured |
| annotation | `runbook_id` | `rb-checkout-timeouts` (id **without** version; Earshot finds the current one) |

Sample payloads live in [`fixtures/`](../fixtures): `alert-firing.json`, `alert-resolved.json`.
B builds against these until the world exists. A must make the real alerts match them.

---

## 3. The documents (world → Gemini Enterprise → Earshot)

A writes the corpus and loads it into one Gemini Enterprise data store. B queries it and cites it.

**Storage layout** (one Cloud Storage bucket, name in env `CORPUS_BUCKET`):

```
gs://<bucket>/corpus/incidents/inc-2026-014.html
gs://<bucket>/corpus/runbooks/rb-order-queue-backlog-v3.html
gs://<bucket>/corpus/other/own-services.html
gs://<bucket>/corpus/metadata.jsonl
```

**File type:** HTML (`text/html`). Markdown is not on Gemini Enterprise's supported list, so A
writes in Markdown under `world/corpus/src/` and a build script converts to HTML.

**Metadata:** one line per document in `metadata.jsonl`, in Gemini Enterprise's own format:

```json
{"id":"inc-2026-014","structData":{"doc_type":"incident","service":"order-workers","title":"Checkout timeouts from stalled order workers","date":"2026-08-14","severity":"page","status":"resolved","symptoms":["checkout timeouts","queue depth rising"],"owner":"priya","url":"https://wiki.kiranacart.example/incidents/inc-2026-014"},"content":{"mimeType":"text/html","uri":"gs://<bucket>/corpus/incidents/inc-2026-014.html"}}
```

`structData` fields (all strings unless noted):

| Field | Required | Values |
|---|---|---|
| `doc_type` | yes | `incident`, `runbook`, `ownership`, `deploy` |
| `service` | yes | from section 1; `all` for the ownership list |
| `title` | yes | shown in citations |
| `date` | yes | `YYYY-MM-DD`; incident date, or the date a runbook version took effect |
| `url` | yes | the link Earshot shows as the source |
| `owner` | yes | a name from the ownership list |
| `status` | runbooks, incidents | runbook: `current` or `superseded`; incident: `resolved` |
| `version` | runbooks | integer, e.g. `3` |
| `runbook_id` | runbooks | id without version, e.g. `rb-order-queue-backlog` (matches the alert annotation) |
| `symptoms` | incidents | array of short phrases |
| `severity` | incidents | `page` or `ticket` |

The fields `doc_type`, `service`, `status` and `runbook_id` must be marked **indexable** in the
data store schema so Earshot can filter on them (for example
`structData.doc_type: ANY("runbook") AND structData.status: ANY("current")`).

**Inside each document** the first lines repeat id, title, service, date and (for runbooks)
version and status in plain text, so the model can read them even if metadata is not surfaced.

Sample: [`fixtures/metadata.sample.jsonl`](../fixtures/metadata.sample.jsonl).

**Reload:** A reloads with `reconciliationMode: FULL` and tells B. B never writes to the store.

---

## 4. Metrics API (Earshot reads from the world)

Plain Prometheus HTTP API, read-only, at `http://<world>:9090`.

- `GET /api/v1/query_range?query=...&start=...&end=...&step=15s`
- `GET /api/v1/query?query=...`

Metric names A guarantees (labels: `service`):

| Metric | Type | Meaning |
|---|---|---|
| `http_request_duration_seconds` | histogram | request latency (`checkout-api`) |
| `http_requests_total{status}` | counter | requests by status code |
| `queue_depth` | gauge | jobs waiting in `order-queue` |
| `worker_jobs_processed_total` | counter | jobs done by `order-workers` |
| `worker_active` | gauge | workers alive |
| `db_pool_in_use`, `db_pool_size` | gauge | database connections |
| `payments_request_duration_seconds` | histogram | latency of calls to the payment provider |

Earshot asks for the 30 minutes before `startsAt` and up to now.

---

## 5. World admin API (Earshot reads; only A's tools write)

At `http://<world>:8081`. JSON. Protected by header `X-World-Token` (env `WORLD_TOKEN`).

| Call | Returns | Used by |
|---|---|---|
| `GET /deploys?service=<s>&since=<RFC3339>` | `[{"id":"dep-checkout-api-v41","service":"checkout-api","version":"v41","at":"...","author":"arjun","summary":"..."}]` | change investigator |
| `GET /owners` | `[{"service":"order-workers","owner":"priya","backup":"arjun","discord_id":"..."}]` | "who owns this" |
| `GET /faults` | list of fault names and whether each is active | drills, demo |
| `POST /faults/<name>/start` `{"duration_s":600}` | `{"ok":true}` | A's switchboard; later the drill feature |
| `POST /faults/<name>/stop` | `{"ok":true}` | same |

Fault names (fixed): `workers-stall`, `bad-deploy`, `db-pool-exhausted`, `payments-slow`,
`novel-disk-full` (the one with no precedent in the corpus).

---

## 6. What each side may assume

- **B may assume:** every `page` alert has the labels and annotations in section 2; every
  document has the metadata in section 3; the metric names in section 4 exist.
- **A may assume:** Earshot answers the webhook with `2xx` within 5 seconds and does its work
  afterwards; Earshot never writes to the world except through `POST /faults/...` for drills.
- **Neither assumes** anything about the other's code, folder layout or language.

## 7. Change log

- 0.1 — first draft.
