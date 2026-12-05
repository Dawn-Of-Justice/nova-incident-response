# Person A — the problem: a company that really breaks

**Your folder:** `world/`. **You own:** the shop, its monitoring, its faults, its written
history, and loading that history into Gemini Enterprise.

**Your goal:** when someone runs `fault start workers-stall`, a real alert reaches Earshot
within a few minutes, the graphs show the real symptoms, and the corpus contains a past
incident that looks like it, a current runbook, and an older runbook that disagrees.

The briefing is only as convincing as this world. Hand-written sample alerts would not be.

Read [contract.md](contract.md) first. Everything you expose to Person B is defined there.

---

## What to build

### A1. The shop ("Kirana Cart")

Three small processes plus a database, in one `docker-compose.yml`:

- `checkout-api` — HTTP: `POST /orders` writes an order row and enqueues a job; `GET /orders/:id`.
- `order-queue` — Redis (or a table in the database; pick the simpler).
- `order-workers` — take a job, call the payments gateway, mark the order paid.
- `orders-db` — Postgres or SQLite.
- `payments-gateway` — a stub that sleeps a configurable time and sometimes fails.
- `loadgen` — steady fake traffic (e.g. 5 orders a second with some jitter), so the graphs are alive.

Each process exports the Prometheus metrics named in contract section 4. Any language is
fine; Node keeps it the same as Earshot.

### A2. Monitoring

- Prometheus scraping every process (port 9090).
- Grafana (port 3000) with one "shop overview" dashboard and **alert rules**, each with the
  labels and annotations from contract section 2.
- One contact point of type webhook → Earshot, with the HMAC secret and timestamp header
  from the contract. Provision all of it from files (`grafana/provisioning/`) so it rebuilds
  from nothing.
- Notification policy: group by `alertname, service`; short timings for demos
  (`group_wait 10s`, `group_interval 1m`).

Suggested alert rules:

| `alertname` | `service` | Fires when |
|---|---|---|
| `CheckoutTimeoutsHigh` | `checkout-api` | p95 latency > 2 s for 3 min |
| `CheckoutErrorRateHigh` | `checkout-api` | 5xx share > 5% for 2 min |
| `OrderQueueBacklog` | `order-queue` | `queue_depth` > 500 for 3 min |
| `WorkersNotProcessing` | `order-workers` | processed rate = 0 for 2 min while queue > 0 |
| `DbPoolSaturated` | `orders-db` | in-use / size > 0.9 for 2 min |
| `PaymentsLatencyHigh` | `payments-gateway` | p95 > 3 s for 3 min |

### A3. The failure switchboard

The admin API on port 8081 (contract section 5) plus a small CLI wrapper:
`fault start <name>`, `fault stop <name>`, `fault list`.

| Fault | What it does | What shows up |
|---|---|---|
| `workers-stall` | workers stop taking jobs | queue grows, checkout slows, then times out |
| `bad-deploy` | "deploys" a version that fails 30% of requests, and writes a deploy record | error rate jumps right after a deploy |
| `db-pool-exhausted` | holds connections open | pool saturated, latency climbs across services |
| `payments-slow` | payments stub sleeps 5 s | workers slow, queue grows more gradually |
| `novel-disk-full` | a fault with **no** matching past incident or runbook | proves the "cause still open" path |

Two faults (`workers-stall`, `payments-slow`) should look alike at first — queue grows,
checkout slows — and differ only in a second signal. That is what makes the briefing's
"which check first" worth something.

### A4. Deploy history

A table of fake releases served by `GET /deploys`. Seed it with a few weeks of history; the
`bad-deploy` fault appends a new one at the moment it starts.

### A5. The written history (the corpus)

This is the part that takes care. Target: **15-20 incident records, 6-8 runbooks in 2-3
versions each, one ownership list**. Format and metadata are in contract section 3.

How to make it realistic (see [research/incident-practice.md](research/incident-practice.md)):

- **Produce incidents by running the faults.** Run a fault, watch the graphs, write the
  record from what the metrics actually showed. Then the past records match the symptoms
  the system really produces.
- **Vary the authors and the quality.** Some records are thorough, some are five lines.
  Timelines in UTC with minute stamps. Include the wrong first guess ("suspected the
  deploy, rolled back, no change").
- **Separate trigger from root cause**, and list action items with owners, some still open.
- **Plant the conflict the deck promises:** an old incident where restarting workers
  restored service, and a current runbook (v3) that says check queue depth first because a
  restart during a payments slowdown made things worse (and say that in a later incident).
- **Stale guidance:** at least one superseded runbook version stays in the corpus,
  marked `status: superseded`.
- **Near-misses:** 3-4 records that share symptoms but have a different cause, so retrieval
  has to discriminate.
- **No precedent:** nothing about disk space anywhere.
- Invent everything. Never paste real company documents (the hackathon terms forbid
  employer data) and do not copy public postmortems; use them only as patterns.

Layout:

```
world/corpus/src/incidents/*.md      what you write
world/corpus/src/runbooks/*.md
world/corpus/build/                  generated HTML + metadata.jsonl (git-ignored or committed, your call)
world/corpus/tools/build.mjs         md -> html, front matter -> metadata.jsonl
world/corpus/tools/upload.sh         gsutil rsync + documents:import
```

Put the metadata in front matter at the top of each Markdown file; the build script turns it
into the `metadata.jsonl` line. One source of truth.

### A6. Loading into Gemini Enterprise

Steps and exact calls are in [research/gemini-enterprise.md](research/gemini-enterprise.md):
create the data store, upload to Cloud Storage, call `documents:import` with
`dataSchema: "document"` and `reconciliationMode: "FULL"`, mark the filter fields indexable,
connect the store to the app. Indexing takes minutes to hours, so reload early, not right
before a joint run.

### A7. Later: support for the extra features

- **Change investigator:** `GET /deploys` and the metrics API already cover it. Add a
  "last healthy version" field if B asks.
- **Training drill:** the fault API already covers it. Add `GET /faults/history` so a drill
  can replay a past run with the same timings.
- **Scenario scripts:** `world/scenarios/demo.sh` that starts a fault, waits, and stops it,
  for the demo video and for repeatable measurement.

---

## Order of work

1. Agree the contract with B; set up Gemini Enterprise together.
2. Shop + loadgen + Prometheus + Grafana dashboard. Check graphs move.
3. `workers-stall` and `payments-slow`, with their alert rules. Point the webhook at a
   request catcher and compare the payload to `fixtures/alert-firing.json`.
4. First six documents (two incidents, two runbook versions, one near-miss, the ownership
   list) loaded into the data store. Tell B.
5. **Joint run 1:** one fault end to end with Earshot.
6. Remaining faults, deploy history, the rest of the corpus.
7. Drill support, scenario scripts.

## Done means

- `docker compose up` in `world/` brings up everything from nothing.
- Each fault fires its alert within 5 minutes and clears after `fault stop`.
- The real webhook payload has every field in contract section 2.
- The corpus builds and uploads with one command, and every document's metadata validates
  against contract section 3.
- B has never had to open a file in `world/` to make Earshot work.

## What you do not touch

`earshot/`, the Discord bot, prompts, the dashboard. If a briefing is wrong, look at it
together: the cause is either a document (yours) or retrieval and prompting (B's).
