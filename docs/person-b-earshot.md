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

- **Retrieve** — similar resolved incidents (same service or same symptoms) and the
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

- A sentence without a source is removed or moved under "Still open".
- **No reliable match → say so.** State what the alert establishes, what evidence is
  missing, and leave the cause open. The `novel-disk-full` fault tests this.
- Never present a superseded runbook's step as the thing to do.
- Never state a cause as confirmed unless a signal confirms it.
- Check citations in code after generation: every cited document id must be one that
  retrieval actually returned.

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
- The agent answers only from the paired data store (`dataStoreSpecs`), with web grounding off.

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
- Every sentence of a briefing carries a source that retrieval returned.
- `novel-disk-full` produces a briefing that leaves the cause open.
- A spoken follow-up is answered in the same incident's context, and a new trigger
  interrupts the answer.
- Someone not on the allowlist can neither trigger a question nor be heard.
- The dashboard shows the two measurement numbers.

## What you do not touch

`world/` and the corpus source. If a document is wrong or missing a field, ask A; do not
patch around it in a prompt.
