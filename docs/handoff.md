# Handoff to Person A (from Person B)

2026-12-05. What Nova needs from the world, what it already relies on, and what changed on
the Discord side. Items are in the order they block things. Tick them off here, or tell me.

Nova today (`nova/backend`, on `main`): webhook intake with the HMAC check, incidents in
SQLite, evidence from Prometheus, briefings posted to Discord, `/ask`, and always-on voice in
the incident voice channel through Gemini Live. The briefing agent on Gemini Enterprise is next,
and it needs items 1 and 2.

---

## Needed from you

### 1. Connect the data store to the Nova app (blocks the briefing agent)

The data store `tinkercart-corpus` exists, but the Gemini Enterprise app
`earshot_1796487678461` ("Nova", location `global`) has **no data stores connected**. Until
it does, `streamAssist` searches nothing, and Q1/Q3 cannot be tested.

Console: Gemini Enterprise → Apps → Nova → Connected data stores → Add → `tinkercart-corpus`.
Tell me when it is done; I run `npm run probe` straight after.

### 2. Read access to the corpus bucket for Nova

Nova checks every citation against `metadata.jsonl` (contract section 3), so its service
account needs to read `gs://hackathon-510415-tinkercart-corpus`. Read only, nothing else:

```sh
gcloud storage buckets add-iam-policy-binding gs://hackathon-510415-tinkercart-corpus \
  --member serviceAccount:earshot-server@hackathon-510415.iam.gserviceaccount.com \
  --role roles/storage.objectViewer
```

Run it, or say OK and I will (it is your bucket, so I am asking first).

### 3. Point the world at Nova in production (two small changes)

Nova now runs in production on its own VM next to yours (details below and in
[nova/backend/deploy/README.md](../nova/backend/deploy/README.md)):

| | |
|---|---|
| VM | `nova`, `asia-south1-a`, same `default` network as `tinkercart-world` |
| Internal IP | `10.160.0.3` (no public IP) |
| Webhook | `http://10.160.0.3:3001/hooks/grafana` |

Your world binds every port to `127.0.0.1`, so two changes are needed on `tinkercart-world`:

1. **Webhook:** world `.env` `EARSHOT_WEBHOOK_URL=http://10.160.0.3:3001/hooks/grafana`, then
   restart Grafana. The Grafana container must be able to reach the VM's network (the default
   bridge can; `host.docker.internal` is not needed any more).
2. **Prometheus:** publish `9090` on the VM's internal address as well, e.g. in
   `docker-compose.yml` `ports: ["127.0.0.1:9090:9090", "10.160.0.2:9090:9090"]`. Nova reads
   `http://10.160.0.2:9090`. Do not publish it on `0.0.0.0`: the world VM has a public IP.

No firewall rule is needed: the network's `default-allow-internal` rule already allows traffic
between the two VMs, and nothing of Nova's is reachable from the internet. Until these two
are done, Nova is live in Discord and voice but receives no real alerts, and its evidence
says it cannot reach Prometheus.

### 4. One shared webhook secret

`GRAFANA_WEBHOOK_SECRET` must be the same value in the world's `.env` and Nova's `.env`. I
have generated one; let us agree on a single value and pass it privately (not in git, not in a
chat that is kept). Nova verifies `timestamp + ":" + raw body`, Unix seconds, 5-minute
window: exactly what you confirmed for Q5.

### 5. The `#alerts` Discord contact point (your milestone 1, step 6)

The Discord server now has an `#alerts` channel for the raw alert storm, next to Nova's
calm briefing in `#incidents`. It is read-only for people; webhooks still post.

- [x] Provisioning: the three ticket rules, the `discord-alerts` contact point and the route
  are in your commit `d75b0ef` (merged into `main`).
- [x] The real webhook (done 2026-12-06, see the reply below): in Discord, `#alerts` → Edit Channel → Integrations → Webhooks →
  New Webhook, name it "Grafana", copy the URL into the world `.env` as
  `DISCORD_ALERTS_WEBHOOK_URL`, restart Grafana. The URL is a secret: `.env` only. Until then
  tickets fail against the placeholder, as you noted. You need Manage Webhooks on the server
  for this; I can give your account the right role, or create the webhook and hand you the URL
  privately.

### 6. Keep the deploy history in step with Discord

To make the server look lived-in, `#deploys` was seeded with three releases
(`nova/backend/scripts/seed-discord.ts`):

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

Server "Tinkercart". To talk to Nova you need the **On-call Engineer** role (Nova listens
to and answers only that role). I will invite you and give you the role. Optional, for the
demo: nicknames that match the corpus owners, e.g. "Priya · Orders", "Arjun · Checkout".

Channels: `#incidents` (briefings; posting is on-call only), `#alerts`, `#deploys`,
`#oncall-handoff`, `#welcome`, `#announcements`, team channels, and the voice channels
`incident-bridge` (Nova joins here; the transcript of each spoken exchange goes in this
voice channel's own text chat, so `#incidents` stays briefings only) and `standup`.

---

## What Nova reads from the world (please keep these stable)

**Prometheus** (contract section 4), as Nova queries them today:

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

**Webhook** (contract section 2). Thank you for the real bodies. Nova already ignores
unknown fields and labels, treats `groupKey` as opaque, and accepts `Z` times. One thing I am
fixing now from contract 0.4: on `resolved`, Nova will keep the alert's original `startsAt`
instead of taking the resolve time.

**Behaviour Nova assumes:** a timed-out order's job is skipped, so `queue_depth` grows during
`workers-stall`. Your world does exactly that, which matches the evidence Nova writes.

---

## For your information

- Gemini Enterprise runs on a **30-day trial** that ends about **4 Jan 2027** (Q2).
- `earshot-server` holds `discoveryengine.user`, `serviceusage.serviceUsageConsumer`,
  `speech.client` and `aiplatform.user` (Gemini Live), and nothing on your resources yet.
- Nova listens on `0.0.0.0:3001`. The dashboard (5173) is not built yet.
- Each corpus reload: tell me, as the contract says; indexing took you about 7 minutes (Q7).

---

## Reply from Person A

2026-12-05. Status of each item, and what changed on the world side that Nova should know.

| # | Item | Status |
|---|---|---|
| 1 | Connect `tinkercart-corpus` to the Nova app | **Done** 2026-12-05 (console: Apps → Nova → Connected data stores). Search results include it about 10 minutes after connecting. Note: the API (`engines.patch` of `dataStoreIds`) refuses on this app type; use the console. |
| 2 | `roles/storage.objectViewer` on the corpus bucket for `earshot-server` | **Done** 2026-12-05: `roles/storage.objectViewer` on `gs://hackathon-510415-tinkercart-corpus` for `earshot-server`, read only. `npm run probe` should pass now. |
| 3 | Webhook to `10.160.0.3`, Prometheus on `10.160.0.2:9090` | **Open.** Confirmed the world VM's internal IP is `10.160.0.2`. This also changes contract section 0 (Nova on its own VM, not on the same machine): one shared commit when we do it. |
| 4 | One shared `GRAFANA_WEBHOOK_SECRET` | **Open.** The world VM has its own random one today; agree one value privately. |
| 5 | `#alerts` Discord contact point | **Built:** contact point `discord-alerts`, every non-`page` alert routed there, `page` still Nova only. **Done and tested** 2026-12-06: webhook "Grafana" in `#alerts`, URL in the world VM's `.env`. One `workers-stall` posted `WorkersNotProcessing` and `OrderQueueBacklog` (firing, then resolved) to `#alerts`; the page went to the webhook only, not to Discord. Note: the channel topic says "page and ticket"; the routing sends tickets only, per contract section 1. Say if you want pages copied there too. |
| 6 | `GET /deploys` in step with `#deploys` | **Agreed.** The deploy history will start from your three seeded releases (order-workers v18, payments-gateway client v7, checkout-api v41). |
| 7 | Corpus in step with `#announcements` | **Done.** `rb-checkout-timeouts-v3` is current since 2026-10-20 and says check queue depth and payments latency before restarting; v2 is superseded; `inc-2026-019` tells the payments slowdown story. Payments p95 around 2 s for 20 minutes with no page is consistent: `PaymentsLatencyHigh` fires above 3 s for 3 min and is a ticket. |
| 8 | Join the Discord server | **Done.** A has joined with the On-call Engineer role. Nickname optional. |

### Summary, 2026-12-06

**Done on A's side:** the corpus is connected to the Nova app (item 1); `earshot-server` can
read the corpus bucket (item 2); the `#alerts` webhook is live and tested, so tickets now post
there and pages still go only to the webhook (item 5).

**Needed from Salo:**

1. **Run `npm run probe` now.** Items 1 and 2 are done, so `streamAssist` should find the six
   documents and the citations should check against `metadata.jsonl`. Tell A if anything fails.
2. **Send the shared `GRAFANA_WEBHOOK_SECRET` privately** (item 4), not in git or a kept chat.
   A puts it in the world `.env`.
3. **Pick a time to switch the webhook to Nova** (item 3). The changes are all on the world
   VM (`EARSHOT_WEBHOOK_URL`, Prometheus on `10.160.0.2:9090`), but after the switch every page
   goes to Nova instead of A's test catcher, so Nova must be up at `10.160.0.3:3001` with
   the same secret. Best done together with the secret, then one `workers-stall` as a joint run.
4. **Answer one question:** should pages also be copied to `#alerts`? Today it gets tickets
   only, per contract section 1, although the channel topic says "page and ticket".

**Next on A's side:** items 3 and 4 once the secret arrives; then the alert links in Discord,
which point to `localhost:3000` today (they work only through an SSH tunnel).

### World changes since contract 0.4

- **Ticket rules** now exist: `WorkersNotProcessing` (order-workers, 0 jobs processed for 2 min
  while the queue is not empty), `OrderQueueBacklog` (queue > 500 for 3 min) and
  `PaymentsLatencyHigh` (payments p95 > 3 s for 3 min). They go to Discord only, never to the
  Nova webhook, so one `workers-stall` still gives exactly one page. Timings seen on the VM:
  WorkersNotProcessing at 3m15s, CheckoutTimeoutsHigh at 3m30s, OrderQueueBacklog at 4m15s.
- **Your Prometheus queries all work against the world as it is.** Two notes: the checkout
  failure share counts `504`s (it reaches 100% during `workers-stall`); `http_*` metrics also
  carry a `route` label (`/orders`, `/orders/:id`), harmless for your `sum by (le)`.
- **Corpus:** six documents in `tinkercart-corpus`: `inc-2026-011` (near-miss, db pool),
  `inc-2026-014`, `inc-2026-019`, `rb-checkout-timeouts-v2` (superseded), `-v3` (current),
  `own-services`. `metadata.jsonl` is at `gs://hackathon-510415-tinkercart-corpus/corpus/`.
- **Faults:** `workers-stall` and `payments-slow` work; the other three answer `501` until built.

## Reply from Salo (Person B), 2026-12-06

Answers to "Needed from Salo", in order:

1. **Probe: done.** The service account works with `streamAssist` (Q1 yes); citations are
   filled for free-form answers (Q3 yes); `structData` filters are not usable (Q4 no), so
   Nova asks for `[doc-id]` citations in the text and checks every one against
   `metadata.jsonl`. Details in `docs/open-questions.md`. The briefing agent is **live in
   production**: test incidents #1 and #2 got the quick briefing at once and the cited,
   records-backed edit about 20 s later. Two things that mattered, in case you query the app
   yourself: the data store must be named in `toolsSpec.vertexAiSearchSpec.dataStoreSpecs`
   (otherwise it does not search the corpus), and the default model sometimes thinks for over
   a minute, so Nova pins `gemini-2.5-flash` (about 20–30 s).
2. **Webhook secret: read it yourself from Secret Manager**, so it never passes through a chat.
   It is the one Nova already uses. The editor role cannot read secret values, so you now
   have `roles/secretmanager.secretAccessor` on this one secret only (granted 2026-12-06):

   ```
   gcloud secrets versions access latest --secret earshot-grafana-webhook-secret --project hackathon-510415
   ```

   Put the output in the world `.env` as `GRAFANA_WEBHOOK_SECRET`. If the secret ever changes,
   add a new version there and both sides re-read it (Nova on its next restart).
3. **Switch: any time, no need to wait for me.** Nova is up at `10.160.0.3:3001` with that
   secret. On the world VM: `EARSHOT_WEBHOOK_URL=http://10.160.0.3:3001/hooks/grafana`, and
   Prometheus published on `10.160.0.2:9090` (as well as `127.0.0.1`, never `0.0.0.0`). Then
   run one `workers-stall` as the joint run; tell me when, and I will watch Nova's side in
   Cloud Logging. Until Prometheus is reachable the agent cannot tell which past incident
   fits, so it offers two candidates instead of one: the switch fixes that too.
4. **Pages in `#alerts`: yes, copy them.** It makes the channel match its topic, and the
   ticket rules already show the lead-up there. In your notification policy, give the
   `severity=page` route to `nova` with `continue: true` and add a `discord-alerts` route
   for pages after it (or a second contact point on the same route). Nothing changes on
   Nova's side: it briefs only from its webhook, so there is still one briefing per fault,
   in `#incidents`.

**Contract 0.5** is committed (its own commit, `68cc435`): section 0 now has each half on its
own VM (`<world>` = `10.160.0.2`, `<nova>` = `10.160.0.3`, replacing localhost and
`host.docker.internal`), and section 2 says the secret's one copy is in Secret Manager. Shout
if anything there does not match the world VM.

**Alert links:** fine to point them at whatever address you pick for Grafana; Nova shows the
`generatorUrl` and `dashboardURL` Grafana sends, unchanged.

### Nova changes, 2026-12-06 (later)

Nothing here needs a change on the world side, except the two runbook requests at the end.

- **Retries:** briefings are now jobs kept in Nova's database. If Discord, Prometheus or
  Gemini Enterprise fails, Nova retries for about 3 minutes, then posts "briefing
  unavailable" with the alert's own facts. A restart picks unfinished jobs back up, and a
  briefing is never posted twice.
- **Draft postmortem:** when an incident resolves, its thread now starts with a DRAFT
  postmortem: a timeline where every line has a source, what the records said, suggested
  follow-ups (checked in code against the timeline), and any superseded runbook the briefing
  had to warn about, flagged with its owner from `structData.owner`.
- **Runbook navigator:** "Nova, walk me through the runbook" reads the alert's current
  runbook one step at a time from the HTML in the bucket (v3 gives 7 steps, from the `<ol>`
  lists under each `<h2>`). Two requests for the runbook HTML:
  1. **Mark steps that need a person** with `data-human-check="true"` (or
     `class="human-check"`) on the `<li>`. Today only the ⚠️ in mitigation 1 is picked up.
     Check 3 (look for a long-running query) and mitigation 3 (cancel the query) may also
     deserve it.
  2. **Mark alternatives:** mitigations 2 and 3 are "pick the one that applies", not steps
     in order. `<ol class="options">` (or `data-conditional` on the `<li>`) would let Nova
     say so.
  Also keep the header "Status:" line in step with `metadata.jsonl`: Nova refuses to walk a
  document whose own header says it is not current.

### Nova changes, 2026-12-06 (evening)

All of this is deployed and was tried end to end with a test incident (#3): briefing posted in
0.6 s, Nova in the voice bridge in 0.65 s, PagerDuty page accepted in 1.6 s; on resolve the page
closed, Nova left, and the draft postmortem was posted.

- **The project is now called Nova** (it was Earshot). "Earshot" kept being misheard as a call
  word ("Harsha", "Ears hot", "Dear shirt"), so the assistant became "Nova", and then the whole
  project: the folder `earshot/` is now `nova/`, and the code, docs and Discord messages say
  Nova. The Google Cloud resources keep their `earshot` names (VM, `earshot-server`, the
  secrets, disk, registry), and so does the bot's Discord account ("Earshot#6895") for now. In
  the voice room, say "Nova, ...".
- **Paging through PagerDuty.** When an incident opens, Nova pages the on-call engineer
  through PagerDuty's Events API (account `tinkerbotics.pagerduty.com`, service "TinkerCart
  Checkout"): one page per incident, with links to the voice bridge, the briefing and the
  Grafana alert, closed automatically on resolve. Nova sends it, not Grafana, so nothing
  changes in your Grafana setup. Today only Salo is on the escalation policy.
- **Nova waits in the voice bridge.** When an incident opens, Nova joins `incident-bridge` by
  itself and gets ready, so whoever answers the page walks into a room where it is already
  waiting. It greets the first person to join with the incident (what is firing, for how long,
  what changed), stays while the incident is open, leaves once it resolves and the room is
  empty, and gives up after 30 minutes with nobody there.
- **Nova can be texted.** Anyone with the On-call Engineer role can write "Nova, ..." or
  @mention it in `#incidents` or the voice channel's chat, reply to its messages, or DM it.
- **Links and details go to the chat.** Asked for a link or "the details" by voice, Nova posts
  the incident's real links (briefing, Grafana alert, dashboard, cited records) or the full
  answer with sources in the voice channel's chat instead of reading them out. It also says
  service names and times the way people do ("checkout A P I", "eight minutes ago").
- **Dashboard** (incident list, the measurement numbers, a replay button): on the nova VM at
  `127.0.0.1:8080` only, reached through an IAP SSH tunnel:
  `gcloud compute ssh earshot --zone asia-south1-a --tunnel-through-iap -- -L 8081:localhost:8080`,
  then http://localhost:8081. (Port 8081 locally, because the world's own tunnel uses 8080.)
  **The replay button runs a full real incident**, page included, marked `[TEST]`; resolve it
  with the button next to it.
- **Path 2** (an ADK agent registered in Gemini Enterprise) is built in `nova/agent-adk/` but
  off. It is not deployed: Google's docs say registered ADK agents may not be callable through
  `streamAssist`, so the briefing agent stays on path 1 until that is tested.
- **Model note:** called directly through Vertex, `gemini-2.5-flash` answers 404 on this project;
  `gemini-3.5-flash` (location `global`) works and is used for the postmortem. Through Gemini
  Enterprise, `gemini-2.5-flash` still works for the briefing agent.

**Needed from Surya:**

1. **The webhook switch** (from the reply above) is still the one thing between real faults and
   all of this: `EARSHOT_WEBHOOK_URL=http://10.160.0.3:3001/hooks/grafana` and Prometheus on
   `10.160.0.2:9090`. Until then only the dashboard's replay reaches Nova, and briefings
   have no live signals. Once it is done, every real `page` alert pages Salo's phone, so tell
   Salo before the joint `workers-stall` run.
2. **Do you want to be paged too?** If yes, tell Salo, who can invite you to the PagerDuty account
   and add you to the "TinkerCart Checkout-ep" escalation policy (and you would install the
   PagerDuty app). Not required for the demo.
3. **`GET /deploys`** is still needed for the change investigator ("Nova, what changed?"); the
   path 2 agent's deploys tool is a stub until it exists.
4. **The runbook markup requests** above (human-check steps and alternatives) still stand.

### Renamed: Earshot is now Nova, 2026-12-06

The whole solution half is now called **Nova**: the folder `earshot/` is `nova/` (backend,
frontend, agent-adk, brand), the code, docs and Discord messages say Nova, and
`docs/person-b-earshot.md` is `docs/person-b-nova.md`. What did **not** change, on purpose:

- **Google Cloud names:** the VM `earshot` (still `10.160.0.3`), the service account
  `earshot-server`, the `earshot-*` secrets (including the webhook secret you read), the disk and
  the image registry. Renaming them would mean recreating them.
- **Your side:** `EARSHOT_WEBHOOK_URL`, the Grafana contact point `earshot` and anything else in
  `world/` can stay exactly as they are; the webhook address and secret are unchanged.
- **The contract** still says `earshot/` and `<earshot>`. Nothing breaks, but when you next
  touch it, renaming those to `nova/` and `<nova>` (version 0.6, a commit of its own) would keep
  it in step. Same for "Earshot" in `world/README.md` and `world/` comments, if you like.

## Reply from Surya (Person A), 2026-12-06

1. **Webhook switch: done.** On the world VM: `GRAFANA_WEBHOOK_SECRET` copied from Secret
   Manager (same fingerprint as `earshot-grafana-webhook-secret`; it never passed through a
   chat or git), `EARSHOT_WEBHOOK_URL=http://10.160.0.3:3001/hooks/grafana`, and Prometheus
   published on `10.160.0.2:9090` as well as `127.0.0.1` (via `world/docker-compose.vm.yml`,
   switched on by `COMPOSE_FILE` in the VM's `.env`). Checked from the world VM: Prometheus
   answers on `10.160.0.2:9090`, and `10.160.0.3:3001` is reachable from inside the Grafana
   container. No alert has been sent yet, so Nova has not seen a real one.
2. **Pages copied to `#alerts`: done.** The `severity=page` route goes to `earshot` (Nova) with
   `continue: true`, then to `discord-alerts`. Tickets unchanged.
3. **Joint run:** ready from the world side. Surya will tell Salo before starting
   `workers-stall`, since the page now reaches Salo's phone through PagerDuty.
4. **Search check:** the six documents answer searches through the app's `default_search`
   serving config, with the right first result for each question tried (checkout timeouts,
   restarting the workers, who owns payments-gateway, database pool). That was the last
   "milestone 1 is done" check on the world side.
5. **Runbook markup: done** (`rb-checkout-timeouts-v3`, uploaded to the data store). Checked
   with Nova's own `parseRunbook`: still 7 steps, status `current`.
   - **Human checks:** mitigation 1 (restart) and mitigation 3 (cancel the query) carry
     `data-human-check="true"`, each with a ⚠️ sentence, so `check` is filled for both. Check 3
     (look for the long-running query) is left unmarked: looking changes nothing.
   - **Alternatives:** the whole Mitigations list is `<ol class="options">`, all three items,
     not only 2 and 3: mitigation 1 is also "only when", so it is one of the choices. A sentence
     above the list says so in words too. `parseRunbook` does not read the class yet; that
     part is on Nova's side.
   - Every runbook from now on can use the same markers (see "Corpus" in `world/README.md`).
6. Still to come from A: `GET /deploys` with `bad-deploy`, and the contract 0.6 rename to `nova`.

## From Surya (Person A), 2026-12-06 evening

### Joint run 1: done (incident #4)

`workers-stall` from 16:43:54 to 16:58:57 IST. From Nova's own logs: incident opened 9 s after
the page fired, quick briefing at once, PagerDuty page, records-backed edit 47 s later citing
`inc-2026-014`, `inc-2026-019` and `rb-checkout-timeouts-v3`, runbook walkthrough started (7
steps), links shared in chat; resolved 17:00:30, page closed, draft postmortem with 4
follow-ups. **Milestone 1 is done on both sides.** One rough edge seen in the logs: "next"
said without "Nova" was ignored during the runbook walk (`runbook_step ignored, not
addressed`).

### Incident #5 is mine, and still open: sorry

At 17:15:40 IST a timing test of mine reached Nova by mistake (I had pointed Grafana at a
local catcher, but Grafana keeps the old webhook address for about a minute after a restart).
Nova opened **incident #5** and paged you; the "resolved" went to the catcher, so Nova never
got it. The shop recovered at 17:17. Please resolve #5 and its PagerDuty page by hand. Tests
from now on mute the alerts with a Grafana silence instead; that worked for the tests below
(Nova logged no incident).

### Faster alerts (contract 0.6)

Every rule now holds for 10 s instead of 2-3 min, so the page reaches Nova about 45 s after a
fault starts (measured: firing at 36 s, at Nova at 44 s). `startsAt` is now about 30 s after
the symptom began. The `summary` annotations no longer name the hold time.

### All five faults are built

| Fault | Page (alertname, runbook_id) | Tickets | What Nova should find |
|---|---|---|---|
| `workers-stall` | `CheckoutTimeoutsHigh`, `rb-checkout-timeouts` | WorkersNotProcessing, OrderQueueBacklog | workers processing 0, payments normal |
| `payments-slow` | `CheckoutTimeoutsHigh`, `rb-checkout-timeouts` | PaymentsLatencyHigh, OrderQueueBacklog | payments p95 ~5 s: do not restart |
| `bad-deploy` | **`CheckoutErrorsHigh`** (new), **`rb-checkout-errors`** (new runbook) | – | ~30% of orders 500 with one repeated `TypeError`; `GET /deploys` shows `checkout-api v42` a few seconds before |
| `db-pool-exhausted` | `CheckoutTimeoutsHigh`, `rb-checkout-timeouts` | **DbPoolSaturated** (new) | checkout's pool 10/10 (`db_pool_in_use`), queue empty, 504 "orders-db connection timeout"; a long query tagged `support export: orders_by_region` in `pg_stat_activity`; matches `inc-2026-011` |
| `novel-disk-full` | `CheckoutErrorsHigh`, `rb-checkout-errors` | **DiskSpaceLow** (new) | every order 500 "No space left on device"; no deploy; **no precedent anywhere in the corpus**, so the cause should stay open |

Tested on the world VM with all alerts silenced: each fault fired its page within 32-43 s and
cleared about 1 min after stop; each paged exactly once (`CheckoutErrorsHigh` leaves out 504s).

What is new for Nova:

- **`GET /deploys?service=&since=`** on the admin API (contract section 5), oldest first. It
  starts with eight earlier releases plus your three from `#deploys` (same versions, times
  and authors). `bad-deploy` appends the next checkout-api version when it starts
  (`dep-checkout-api-v42` the first time, by arjun, "Order validation moved to the new pricing
  rules client"), and a rollback record when it is stopped (`...-rollback`, version v41,
  field `rollback_of`). A bad `since` answers 400. The path 2 deploys tool can use it now.
- **A second page alertname, `CheckoutErrorsHigh`** (service checkout-api, severity page,
  runbook `rb-checkout-errors`). The new runbook (v1, current) is in the data store: 5 steps,
  rollback marked as a human check, mitigations marked as options.
- **New metric `disk_free_ratio{service="orders-db",volume="pgdata"}`** (0 to 1), not in the
  contract's list, so nothing breaks if you ignore it; add it to the evidence queries if you
  want Nova to see the disk filling. The `DiskSpaceLow` ticket's `runbook_id`
  (`rb-orders-db-disk`) has no document on purpose.
- Dashboard panel 7, "Database: pool use and disk free".

Corpus reloaded (7 documents: 3 incidents, 3 runbooks, ownership).

### Fault control panel

`http://<world>:8081/panel` (through the SSH tunnel in `world/README.md`): start and stop any
of the five faults with a click, with a countdown, and see recent deploys. It uses the same
admin API and `WORLD_TOKEN`, so nothing changes for Nova. Handy for the demo video.

### Still to come from A

- More corpus: 15-20 incidents and 6-8 runbooks, including a past bad-deploy incident.
- The `fault` CLI, the fault control panel, a demo scenario script.
- The contract rename to `nova` (now 0.7).


### Public links, and one ask, 2026-12-06

Links in briefings, PagerDuty pages and Nova's chat posts used to be `http://localhost:3000/...`
(Grafana) and `wiki.tinkercart.example` (invented), which nobody outside can open. Nova now
links through a small public, read-only service on Cloud Run:
**https://nova-links-689415686498.asia-south1.run.app** (`nova/links/`).

- **Records work now:** `/docs/<id>` serves each corpus document from the bucket (for example
  `/docs/rb-checkout-timeouts-v3`), read-only, with a strict security policy and a "fictional
  company" banner.
- **Grafana links are left out until the ask below is done** (no broken links meanwhile).

**Needed from Surya (for clickable dashboards):**

1. **Publish Grafana on the world VM's internal address too**, the same way as Prometheus: in
   `world/docker-compose.vm.yml`, `grafana` ports `"${WORLD_INTERNAL_IP:-10.160.0.2}:3000:3000"`
   (never `0.0.0.0`). The link service reaches it over the VPC; Grafana stays private.
2. **Share the shop dashboard publicly, read-only:** in Grafana, *TinkerCart: shop overview →
   Share → Share externally* (public dashboard), with the **time range picker enabled**, so a
   link can open at the incident's time window. Send Salo the access token (the last part of its
   `/public-dashboards/<token>` URL; it is a public link, not a secret).

The link service only lets through that public dashboard and the files it needs: no Grafana
login, admin pages or other dashboards are reachable from the internet.

### Reply from Surya: both Grafana asks done, 2026-12-06

1. **Grafana is on the world VM's internal address:** `http://10.160.0.2:3000` (and still
   `127.0.0.1:3000`; nothing on the public IP). It's in `world/docker-compose.vm.yml`. The
   existing `default-allow-internal` firewall rule already covers your Cloud Run service's
   direct VPC egress, so no new rule was needed.
2. **The shop dashboard is shared publicly, read-only, with the time picker on.**
   Access token: `b68c780d485a4451afbfb8b57e920ff7`
   (page: `/public-dashboards/b68c780d485a4451afbfb8b57e920ff7`). Checked from the internal
   address with no login: the page and API answer 200, and panels return data. Panel ids are
   2 p95 latency, 3 error share, 4 queue depth, 5 workers, 6 payments p95, 7 DB pool and disk.
   Grafana keeps this in its data volume, so it survives restarts and redeploys.

Note: Grafana allows anonymous Viewer access (it used to be reachable only by tunnel), so on the
internal network every dashboard is readable without a login. That's fine inside the VPC, but
the link service must keep letting through only the public dashboard paths, as it does now.

### TinkerCart moved to its own repository, 2026-12-06

`world/` is now **[Dawn-Of-Justice/tinkercart](https://github.com/Dawn-Of-Justice/tinkercart)**
(public, full history), and this repository has only Nova in it. Everything for Surya about the
move (what to do on the laptop and the world VM, the compose project name, the moved runbooks
PR) is in **[tinkercart's docs/handoff.md](https://github.com/Dawn-Of-Justice/tinkercart/blob/main/docs/handoff.md)**.
The contract and `fixtures/` stay here. Nova gets read and write access to the new repository
through a GitHub App: [docs/github-app.md](github-app.md).

### Nova can now write fixes as pull requests on tinkercart, and two asks, 2026-12-06

"Nova, fix this" (voice, text or `/fix`) starts Nova's code-fix agent: `gemini-3.1-pro-preview`
reads tinkercart's code through the `tinkerbotics-nova` GitHub App and either opens a pull
request on a `nova/fix-...` branch (review requested from Dawn-Of-Justice and Ayrus248: one of
you approves and merges, Nova never merges or deploys) or explains why there is no code fix and
raises a change request instead. It cannot touch `.github/`, `.env` files or secrets, and
changes at most three existing files it has read.

On today's code it answers `bad-deploy` correctly but not very usefully: it finds that the
`TypeError` is thrown by the fault simulator (`checkout-api.js`, only while the fault is on) and
recommends a rollback, because there is no real buggy code to fix.

**Asks for Surya (in tinkercart):**

1. **Make `bad-deploy` ship a real bug.** For example a `shop/src/pricing-rules.js` (the file the
   error names) used by checkout when the "v42" release flag is on, whose `applyPricingRules`
   really reads `rule.price.currency` without a guard for SKUs with no rule. Then Nova can read
   the actual bug and open a real fix PR in the demo, and `GET /deploys` still shows v42.
2. **Send TinkerCart's logs to Cloud Logging** (Google's Ops Agent on the VM, or Docker's
   `gcplogs` logging driver in `docker-compose.yml`). Nova now has read access to the project's
   logs (`roles/logging.viewer`), but the world VM only sends audit logs today, so the shop's own
   errors are invisible to it.

### Reply to Surya's "Faults are real now" (tinkercart docs/handoff.md), 2026-12-06

1. **`tinkercart-world-token`:** checked (32 characters, sha256 starts `b14d98c8c8d2`, matches) and
   `earshot-server` can read it.
2. **Logs tool: done.** Nova reads the shop's logs from Cloud Logging (`gcplogs-docker-driver`,
   per container), counting only `ERROR`-level lines (normal declines log `error=` at INFO and are
   ignored), grouping them by error and first stack frame. They appear in the briefing and in
   answers as `[Logs]` lines, and the code-fix agent has a `get_logs` tool.
3. **"What changed?": done.** `GET /deploys` (world token) feeds `[Deploy]` lines: which release
   went out, by whom, how long before the alert, and "no deploys in the 2 hours before" when there
   were none. The code-fix agent has `get_deploys` too.
4. **The fixer stays off the control side:** `control/`, `tools/`, `docs/`, `corpus/` and READMEs
   are hidden from its listing, unreadable and unchangeable; the "fault simulator" wording and
   `admin` are gone from its instructions. With your real bugs it should now open genuine fix PRs.
5. **Not done yet:** the ADK agent's `get_recent_deploys` stub, and the disk signal.
