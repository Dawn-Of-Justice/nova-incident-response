# Handoff to Person A (from Person B)

2026-12-05. What Earshot needs from the world, what it already relies on, and what changed on
the Discord side. Items are in the order they block things. Tick them off here, or tell me.

Earshot today (`earshot/backend`, on `main`): webhook intake with the HMAC check, incidents in
SQLite, evidence from Prometheus, briefings posted to Discord, `/ask`, and always-on voice in
the incident voice channel through Gemini Live. The briefing agent on Gemini Enterprise is next,
and it needs items 1 and 2.

---

## Needed from you

### 1. Connect the data store to the Earshot app (blocks the briefing agent)

The data store `tinkercart-corpus` exists, but the Gemini Enterprise app
`earshot_1796487678461` ("Earshot", location `global`) has **no data stores connected**. Until
it does, `streamAssist` searches nothing, and Q1/Q3 cannot be tested.

Console: Gemini Enterprise → Apps → Earshot → Connected data stores → Add → `tinkercart-corpus`.
Tell me when it is done; I run `npm run probe` straight after.

### 2. Read access to the corpus bucket for Earshot

Earshot checks every citation against `metadata.jsonl` (contract section 3), so its service
account needs to read `gs://hackathon-510415-tinkercart-corpus`. Read only, nothing else:

```sh
gcloud storage buckets add-iam-policy-binding gs://hackathon-510415-tinkercart-corpus \
  --member serviceAccount:earshot-server@hackathon-510415.iam.gserviceaccount.com \
  --role roles/storage.objectViewer
```

Run it, or say OK and I will (it is your bucket, so I am asking first).

### 3. Point the world at Earshot in production (two small changes)

Earshot now runs in production on its own VM next to yours (details below and in
[earshot/backend/deploy/README.md](../earshot/backend/deploy/README.md)):

| | |
|---|---|
| VM | `earshot`, `asia-south1-a`, same `default` network as `tinkercart-world` |
| Internal IP | `10.160.0.3` (no public IP) |
| Webhook | `http://10.160.0.3:3001/hooks/grafana` |

Your world binds every port to `127.0.0.1`, so two changes are needed on `tinkercart-world`:

1. **Webhook:** world `.env` `EARSHOT_WEBHOOK_URL=http://10.160.0.3:3001/hooks/grafana`, then
   restart Grafana. The Grafana container must be able to reach the VM's network (the default
   bridge can; `host.docker.internal` is not needed any more).
2. **Prometheus:** publish `9090` on the VM's internal address as well, e.g. in
   `docker-compose.yml` `ports: ["127.0.0.1:9090:9090", "10.160.0.2:9090:9090"]`. Earshot reads
   `http://10.160.0.2:9090`. Do not publish it on `0.0.0.0`: the world VM has a public IP.

No firewall rule is needed: the network's `default-allow-internal` rule already allows traffic
between the two VMs, and nothing of Earshot's is reachable from the internet. Until these two
are done, Earshot is live in Discord and voice but receives no real alerts, and its evidence
says it cannot reach Prometheus.

### 4. One shared webhook secret

`GRAFANA_WEBHOOK_SECRET` must be the same value in the world's `.env` and Earshot's `.env`. I
have generated one; let us agree on a single value and pass it privately (not in git, not in a
chat that is kept). Earshot verifies `timestamp + ":" + raw body`, Unix seconds, 5-minute
window: exactly what you confirmed for Q5.

### 5. The `#alerts` Discord contact point (your milestone 1, step 6)

The Discord server now has an `#alerts` channel for the raw alert storm, next to Earshot's
calm briefing in `#incidents`. It is read-only for people; webhooks still post.

- [x] Provisioning: the three ticket rules, the `discord-alerts` contact point and the route
  are in your commit `d75b0ef` (merged into `main`).
- [ ] The real webhook: in Discord, `#alerts` → Edit Channel → Integrations → Webhooks →
  New Webhook, name it "Grafana", copy the URL into the world `.env` as
  `DISCORD_ALERTS_WEBHOOK_URL`, restart Grafana. The URL is a secret: `.env` only. Until then
  tickets fail against the placeholder, as you noted. You need Manage Webhooks on the server
  for this; I can give your account the right role, or create the webhook and hand you the URL
  privately.

### 6. Keep the deploy history in step with Discord

To make the server look lived-in, `#deploys` was seeded with three releases
(`earshot/backend/scripts/seed-discord.ts`):

| Release | When | By |
|---|---|---|
| `order-workers` v18 | 28 Nov 2026, 11:20 IST | priya |
| `payments-gateway` client v7 | 2 Dec 2026, 16:05 IST | arjun |
| `checkout-api` v41 | 4 Dec 2026, 14:40 IST | arjun |

When you build `GET /deploys`, use these (plus anything earlier), or tell me what you want and
I change the seed. `checkout-api` v41 matches the contract's example deploy id.

### 7. Keep the corpus in step with `#announcements`

`#announcements` says `rb-checkout-timeouts` **v3** is current since **20 Oct 2026**: check
order queue depth and payments latency before restarting workers, because a restart during a
payments slowdown made it worse; v2 ("restart first") is superseded. That is the conflict your
brief plants, so the corpus should say the same. `#oncall-handoff` also mentions payments p95
around 2 s for 20 minutes one night, recovered, no page: harmless, but do not contradict it.

### 8. Join the Discord server

Server "Tinkercart". To talk to Earshot you need the **On-call Engineer** role (Earshot listens
to and answers only that role). I will invite you and give you the role. Optional, for the
demo: nicknames that match the corpus owners, e.g. "Priya · Orders", "Arjun · Checkout".

Channels: `#incidents` (briefings; posting is on-call only), `#alerts`, `#deploys`,
`#oncall-handoff`, `#welcome`, `#announcements`, team channels, and the voice channels
`incident-bridge` (Earshot joins here; the transcript of each spoken exchange goes in this
voice channel's own text chat, so `#incidents` stays briefings only) and `standup`.

---

## What Earshot reads from the world (please keep these stable)

**Prometheus** (contract section 4), as Earshot queries them today:

| Signal | Query |
|---|---|
| Checkout p95 latency | `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{service="checkout-api"}[1m])))` |
| Checkout failure share | `sum(rate(http_requests_total{service="checkout-api",status=~"5.."}[1m])) / sum(rate(http_requests_total{service="checkout-api"}[1m]))` |
| Order queue depth | `sum(queue_depth)` |
| Jobs processed | `sum(rate(worker_jobs_processed_total[1m]))` |
| Database pool in use | `sum(db_pool_in_use) / sum(db_pool_size)` |
| Payments p95 latency | `histogram_quantile(0.95, sum by (le) (rate(payments_request_duration_seconds_bucket[1m])))` |

Only the `http_*` metrics are filtered by `service`. If a name or label differs in the world,
tell me rather than renaming; I will change the query.

**Webhook** (contract section 2). Thank you for the real bodies. Earshot already ignores
unknown fields and labels, treats `groupKey` as opaque, and accepts `Z` times. One thing I am
fixing now from contract 0.4: on `resolved`, Earshot will keep the alert's original `startsAt`
instead of taking the resolve time.

**Behaviour Earshot assumes:** a timed-out order's job is skipped, so `queue_depth` grows during
`workers-stall`. Your world does exactly that, which matches the evidence Earshot writes.

---

## For your information

- Gemini Enterprise runs on a **30-day trial** that ends about **4 Jan 2027** (Q2).
- `earshot-server` holds `discoveryengine.user`, `serviceusage.serviceUsageConsumer`,
  `speech.client` and `aiplatform.user` (Gemini Live), and nothing on your resources yet.
- Earshot listens on `0.0.0.0:3001`. The dashboard (5173) is not built yet.
- Each corpus reload: tell me, as the contract says; indexing took you about 7 minutes (Q7).
