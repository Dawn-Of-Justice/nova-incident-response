# Person B — the solution: Earshot

**Your folder:** `earshot/`. **You own:** alert intake, the briefing agent, Discord delivery,
voice follow-ups, the dashboard, and measurement.

**Your goal:** an alert arrives on the webhook; within about a minute a cited briefing is in
the paired Discord channel; an allowlisted engineer can say the wake word and ask a follow-up
and hear a sourced answer.

Read [contract.md](contract.md) first. Build against [`fixtures/`](../fixtures) until the
world exists.

**Starting point: nothing.** Earshot is written from scratch in `earshot/` (team decision,
2026-12-05). The earlier Earshot code is not reused; do not copy from it.

---

## Milestone 1 — the first end-to-end slice

Before widening anything, build the thinnest Earshot that runs all the way through: one
alert in, one cited briefing out, one typed and one spoken follow-up. It proves the contract
and the Gemini Enterprise unknowns while both are cheap to change. Then build the full
product described in the sections below, in the "Order of work" at the end.

**Milestone 1, in this order:**

1. **Settle Q1, Q2 and Q3 with A before any other code.** One `streamAssist` call from a
   script against one throwaway document: does the server's identity work, and do citations
   come back filled? If Q1 fails, use the fallback in
   [open-questions.md](open-questions.md). If Q3 fails, cite by document id yourself: ask the
   model to name the ids it used and check them against the six known ids.
2. **Webhook.** `POST /hooks/grafana`: raw body, HMAC and timestamp check, `2xx` at once.
   Skip `ticket` payloads. One incident per `groupKey`; a repeat updates it. Listen on all
   interfaces (`0.0.0.0`), and confirm with one `curl` from inside the Grafana container
   that `host.docker.internal:3001` reaches it. Use the
   SQLite incident store from B1 from the start. The fixtures carry no signature, so the test signs
   `fixtures/alert-firing.json` itself with a test secret, then checks that a changed body
   and an old timestamp are rejected.
3. **Evidence.** Four Prometheus queries around `startsAt`: checkout p95, `queue_depth`,
   worker processed rate, payments p95. Reduce each to one sentence.
4. **Briefing, path 1.** The fixed five-part shape from B3. One try; if it fails, post the
   alert's own facts with "briefing unavailable".
5. **Discord, text.** Post the briefing in one channel (id from env), edit it on `resolved`,
   answer `/ask <question>` in the incident's session.
6. **One spoken follow-up.** `/listen` opens the microphone for the person who ran it until
   they stop talking → Speech-to-Text → the same agent call as `/ask` → Text-to-Speech →
   played in the voice channel and posted as text. The video needs this: voice is the
   hackathon's focus.
7. **Joint run** with A.

**Allowlist in milestone 1:** a list of Discord user ids in env. Only they may use `/ask` and
`/listen`, and the bot subscribes to audio only from them.

**After milestone 1**, in this order: the retrying job queue, the no-match path
(`novel-disk-full`), interruption of playback, role-based allowlist and channel pairing (B5),
measurement (B7), the dashboard (B6), B8 in its own order starting with the change
investigator once A serves `GET /deploys`, then the wake word and path 2.

**Milestone 1 is done when:** replaying the firing fixture twice gives one message; a bad
signature is rejected; a real `workers-stall` produces a briefing that cites the past
incident and the current runbook and does not recommend the superseded step; one spoken
question gets a spoken, sourced answer.

---

## What to build

### B0. Foundation (new, because we start fresh)

Decide these first; they are yours to choose. Recommendations in brackets.

- **Stack:** [Node 22 + TypeScript, one backend process: HTTP server, Discord bot, job
  worker. SQLite for storage. React + Vite dashboard.] One language with the world keeps the
  team able to read each other's code.
- **Layout:**

  ```
  earshot/backend/src/
    intake/      webhook, signature check, incident store, queue        (B1)
    evidence/    Prometheus client, world API client                    (B2)
    agent/       Gemini Enterprise client, briefing rules, citations    (B3)
    discord/     bot, posting, channel pairing                          (B4)
    voice/       join, per-speaker capture, speech adapters, playback   (B4)
    api/         dashboard API                                          (B6)
    metrics/     timestamps and the two report numbers                  (B7)
  earshot/frontend/
  ```

  Keep `intake`, `evidence` and `agent` free of Discord imports, so the text path can be
  built and tested with no bot at all.
- **Google first** (decided 2026-12-05): use a Google Cloud service wherever one fits, and
  other APIs only where Google has none (Discord is the obvious one).
- **Hosting and identity** (decided 2026-12-05): Earshot runs in project `hackathon-510415`
  as the service account `earshot-server`, with no key file anywhere. Deployed, the service
  account is attached to the machine (a small Compute Engine VM fits best: the Discord voice
  bot is a long-running process; Cloud Run would need an always-on instance). Locally,
  developers borrow the same identity with
  `gcloud auth application-default login --impersonate-service-account earshot-server@hackathon-510415.iam.gserviceaccount.com`.
  The account holds only `discoveryengine.user`, `serviceusage.serviceUsageConsumer` and
  `speech.client`, plus read access to the corpus bucket once it exists.
- **Discord:** [`discord.js` + `@discordjs/voice`.] Discord delivers each speaker as a
  separate Opus stream, so the bot can subscribe only to allowlisted members and never
  receive anyone else's audio.
- **How a question starts** — the main voice decision:
  1. [**"Listen" trigger first:** a button on the briefing message or a `/ask` command opens
     the microphone for that one person until they stop talking. No model, works on day one.]
  2. **Wake word later:** an on-server detector (for example openWakeWord models on ONNX
     Runtime) on each allowlisted stream. Hands-free, but it is its own piece of work.
  3. **Gemini Live session:** always-on conversation with built-in turn detection; see
     [research/voice.md](research/voice.md). Most natural, most moving parts.
- **Build order inside B:** the text path first (webhook → briefing → Discord message →
  typed follow-up), voice second. Everything voice does is the typed follow-up with audio on
  both ends.

### B1. Alert intake

- `POST /hooks/grafana`: read the **raw** body, verify the HMAC and timestamp (contract
  section 2), answer `2xx` at once, then queue the work.
- **Incident store** (SQLite): `incidents` keyed by `groupKey`
  (`id, group_key, service, alertname, status, started_at, resolved_at, discord_message_id,
  ge_session`), and `incident_alerts` keyed by `fingerprint`.
- **Deduplication:** a firing payload for a known open `groupKey` updates that incident;
  it never opens a second one or posts a second briefing.
- **Job queue:** one briefing job per incident, in-process with a SQLite-backed table is
  enough. Retry transient failures with backoff; after the last failure post
  "briefing unavailable" with the alert's own facts rather than nothing.
- `resolved` closes the incident and edits the briefing message.

### B2. Evidence gathering

For one incident, collect in parallel:

1. **From the alert:** service, summary, start time, the values that crossed.
2. **Recent signals:** Prometheus `query_range` for that service's metrics, from 30 minutes
   before the start to now (contract section 4). Reduce to a few facts ("queue depth rose
   from 40 to 2,300 in 9 minutes; workers processed 0 jobs since 02:11").
3. **Recent deploys:** `GET /deploys?service=...&since=...` (for the change investigator).
4. **Documents:** through Gemini Enterprise (B3).

### B3. The briefing agent — the core, 25% of the score

Details and exact request and response shapes are in
[research/gemini-enterprise.md](research/gemini-enterprise.md). Two ways to build it; start
with the first, move to the second if time allows.

**Path 1 — call `streamAssist` from the backend.** Send the alert facts and signals as the
query, restrict to our data store, and read citations from
`groundedContent.textGroundingMetadata` (segments point at references, references carry
the document's title and uri). Keep `sessionInfo.session` on the incident for follow-ups.
Simple, and it is "Gemini Enterprise at the centre". The open point is which identity the
server calls with (Q1 in [open-questions.md](open-questions.md)).

**Path 2 — a custom agent registered in Gemini Enterprise.** An ADK agent with tools
(`search_corpus`, `get_recent_signals`, `get_recent_deploys`, `get_owner`), deployed on
Agent Runtime, registered in the Gemini Enterprise app, and invoked through `streamAssist`
with `agentsSpec`. This is real agentic design, which the rubric names. Costs: the ADK
search tool is not available in TypeScript, so this agent is Python; the tools need the
world reachable from Google Cloud (a tunnel, or deploy the world).

Whichever path, the agent's behaviour is the same three steps from the deck:

- **Retrieve** — similar resolved incidents (matched on symptoms, **not** filtered by
  service: the alert's service is where the symptom shows, the record's is where the cause
  was; see contract section 3) and the
  **current** runbook for the alert's `runbook_id`; also fetch superseded versions so they can
  be compared, never followed.
- **Compare** — what fixed it before, against what the current runbook says. Flag a conflict
  or stale guidance explicitly.
- **Respond** — fixed shape, every claim cited:

  ```
  What is happening   (from the alert and signals)            [Alert]
  Seen before?        (closest past incident, how similar)    [Past incident]
  What helped then    (and whether today's runbook agrees)    [Past incident] [Runbook]
  First check now     (one concrete step)                     [Runbook]
  Still open          (what is not established)
  ```

Rules to hold the agent to:

- **Two kinds of source.** Gemini Enterprise can only cite documents in the data store. The
  alert and the metrics are not in it, so Earshot tags those itself: each alert fact and
  signal sentence is passed in with a tag (`[Alert]`, `[Signal 1]`, ...) and the model is
  told to keep the tag when it uses the fact. Document citations come from
  `textGroundingMetadata`.
- A sentence without a source is removed or moved under "Still open".
- **No reliable match → say so.** State what the alert establishes, what evidence is
  missing, and leave the cause open. The `novel-disk-full` fault tests this.
- Never present a superseded runbook's step as the thing to do.
- Never state a cause as confirmed unless a signal confirms it.
- Check citations in code after generation. On path 1 retrieval happens inside the call, so
  "it was retrieved" proves nothing. Load the id list and each runbook's `status` from
  `gs://$CORPUS_BUCKET/corpus/metadata.jsonl` (contract section 3), then check that every
  cited document is one of those ids, that every `[Signal n]` tag is one Earshot sent, and that the "First check now"
  line cites a runbook whose `status` is `current`.

### B4. Delivery and voice

- **Post** the briefing as one Discord message (embed with source links) in the channel
  paired with that service; later updates **edit** it. Record the post time.
- **Typed follow-up first:** a reply to the briefing or `/ask <question>` goes to the agent
  with the incident's session; the answer is posted with sources.
- **Voice follow-up:** trigger (B0) → capture that speaker until silence → speech-to-text →
  agent (same incident session) → text-to-speech → play in the voice channel; the spoken
  answer is also posted as text with its sources.
- **Which incident?** A question in a channel goes to that channel's open incident; if
  several are open, the most recent, and say which.
- **Google speech adapters** (see [research/voice.md](research/voice.md)): Speech-to-Text V2
  `chirp_3` with a phrase list of service and runbook names; Text-to-Speech Chirp 3 HD with
  OGG_OPUS output. Put each behind a small interface (`transcribe(audio)`, `speak(text)`) so
  a provider can be swapped without touching the voice code.
- **Interruption:** a new trigger from the same person stops playback at once.

### B5. Access control

- **Speaker allowlist:** roles or members per server; the bot subscribes to audio only from
  them, and only they may trigger a question or a typed follow-up.
- **Channel pairing:** admin maps service(s) → Discord channel → corpus. A briefing for an
  unpaired service goes to a default channel, never to a random one.
- The agent answers only from the app's data store, with web grounding off. The app has one
  store, and `dataStoreSpecs` is only considered for apps with several
  ([research/gemini-enterprise.md](research/gemini-enterprise.md)), so filters go in the
  top-level `vertexAiSearchSpec.filter`.

### B6. Dashboard

A small React app. Sign-in can be a single admin password at first; Discord sign-in later.

- Allowlist per server.
- Webhook URL and secret; test button that replays `fixtures/alert-firing.json`.
- Channel pairing and data store id.
- Incident list: alert time, briefing time, first responder arrival, status; click through
  to the briefing and its sources.

### B7. Measurement

Record per incident: `alert_received_at`, `briefing_posted_at`, `first_responder_seen_at`
(first allowlisted member to join the voice channel or react to the message),
`first_followup_at`, `resolved_at`. Report two numbers the deck promised:

- share of incidents where the briefing was posted before the responder arrived;
- time from alert to first verified check, against a manual-triage baseline (same faults,
  no Earshot, timed by hand).

### B8. The extra features, in this order

Each reuses the incident session and the briefing shape.

1. **Change investigator** — "what changed?": deploys in the window before the alert, set
   against when the symptoms began; names the last healthy version.
2. **Runbook navigator** — "walk me through it": reads the current runbook one step at a
   time, waits for "next" or "done", pauses at steps marked as needing a human check.
3. **Incident handoff** — "brief the next lead": decisions so far, owners, open checks, and
   the evidence for each, spoken and posted.
4. **Postmortem draft** — after `resolved`: a cited timeline from the stored timestamps and
   the conversation, suggested follow-ups, and stale runbooks flagged to their owners.
5. **Training drill** — start a fault through the world API in a practice channel and score
   the trainee on time to first verified check and on whether they opened the right sources.

---

## Order of work

1. Agree the contract with A; set up Gemini Enterprise together; settle Q1 (which identity
   the server calls with) before writing the agent.
2. Project skeleton (B0), webhook + incident store + dedup, tested with the fixtures.
3. Briefing agent path 1 against A's first six documents, printed to the console.
4. Discord bot: post the briefing, edit on update, typed follow-up.
5. **Joint run 1:** one real fault end to end, text only.
6. Voice: join the channel, "listen" trigger, capture, Google speech adapters, playback.
7. No-match path, citation check, allowlist, channel pairing, measurement.
8. Dashboard; then B8 in order; wake word and path 2 if time allows.

## Done means

- Replaying `fixtures/alert-firing.json` twice produces one incident and one message.
- A bad signature or an old timestamp is rejected.
- Every sentence of a briefing carries a source: a corpus document, or a tag Earshot sent.
- `novel-disk-full` produces a briefing that leaves the cause open.
- A spoken follow-up is answered in the same incident's context, and a new trigger
  interrupts the answer.
- Someone not on the allowlist can neither trigger a question nor be heard.
- The dashboard shows the two measurement numbers.

## What you do not touch

`world/` and the corpus source. If a document is wrong or missing a field, ask A; do not
patch around it in a prompt.
