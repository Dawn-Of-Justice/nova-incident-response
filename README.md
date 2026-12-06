<p align="center"><img src="nova/brand/banner.png" alt="Nova: the briefing before you arrive" width="680"></p>

# Nova for incident response

**When an alert fires at 3 a.m., the on-call engineer should not start from zero.**

Nova is an incident assistant. It watches a company's alerts, and the moment one fires, it
pages the on-call engineer, posts a cited first briefing in the incident channel, and waits for
them in the voice call, already knowing what is going on: what is firing, what the metrics show,
whether this happened before, what fixed it then, and what today's runbook says to check first.
Engineers talk to it by voice or text. Every claim carries its source, and nothing is guessed.

Built by team **TinkerBotics** for the *Build with Google Gemini* hackathon (problem statement
01: a voice-powered enterprise knowledge and decision agent), on Google Cloud and Gemini.

---

## The demo in two minutes

The demo runs against **TinkerCart**, a small online shop we built to break on purpose: a real
checkout API, order queue, workers, database and payment provider, with Prometheus, Grafana,
alert rules and a written history: past incidents, runbooks (one of them superseded) and an
ownership page. TinkerCart has its own repository:
**[Dawn-Of-Justice/tinkercart](https://github.com/Dawn-Of-Justice/tinkercart)**.

1. **A fault starts.** We stall TinkerCart's order workers. Orders pile up; checkout starts
   timing out. Nobody is told anything yet, just like real life.
2. **Grafana fires the page** (`CheckoutTimeoutsHigh` on `checkout-api`) about three and a half
   minutes later, and sends it to Nova over a signed webhook.
3. **Within two seconds, Nova:**
   - **pages the on-call engineer through PagerDuty**: the phone rings, and the page links
     straight to the voice bridge;
   - **posts a briefing in `#incidents`** built from the alert and six live metrics: which
     signals moved, when, and which stayed normal (what rules causes out);
   - **joins the `incident-bridge` voice channel** and waits.
4. **About 20 seconds later, the briefing updates itself.** Gemini Enterprise has searched
   TinkerCart's records: *seen before* (a past incident with the same pattern), *what helped
   then*, *first check now* from the **current** runbook, and a warning that an older runbook
   version suggests a step that once made things worse. Every line links to the record it came
   from; anything that cannot be sourced moves to *Still open*.
5. **The engineer joins the call and Nova speaks first**, in Gemini's own voice: "Hi, I'm Nova.
   Incident 4, checkout timeouts on checkout API, firing for four minutes. Order workers dropped
   to zero. Want the details or a walk through the runbook?"
6. **They talk to it like a colleague.** "Nova, is it the database?" gets a short spoken answer
   from live evidence. "Nova, walk me through the runbook" reads the current runbook one step
   at a time and stops where a human has to check first. "Nova, send me the Grafana link" posts
   the links in the chat instead of reading out a URL. Talk between engineers is left alone:
   Nova only answers when it is spoken to.
7. **The incident resolves.** The page closes, the briefing turns green, and a **draft
   postmortem** appears in a thread: a timeline where every line has a source, what the records
   said, suggested follow-ups, and the stale runbook flagged to its owner.

Nova can also be texted: "Nova, what changed?" in the channel, a reply to a briefing, or a
direct message.

---

## How it works

```mermaid
flowchart LR
  subgraph world["TinkerCart: the system that breaks (its own repository)"]
    shop["checkout-api, order queue,<br/>workers, payments, Postgres"]
    prom["Prometheus"]
    graf["Grafana alert rules"]
    corpus["Past incidents and runbooks<br/>(Cloud Storage)"]
    shop --> prom --> graf
  end

  subgraph nova["nova/: Nova (the solution)"]
    intake["Signed webhook,<br/>incident store, retry queue"]
    evidence["Evidence:<br/>six live signals"]
    agent["Briefing agent"]
    nova["Nova: voice and chat"]
    pm["Draft postmortem"]
  end

  ge["Gemini Enterprise<br/>(search over the records)"]
  live["Gemini Live<br/>(real-time voice)"]
  flash["Gemini 3.5 Flash"]
  pd["PagerDuty"]
  discord["Discord: #incidents,<br/>incident-bridge"]

  graf -- "page, HMAC-signed" --> intake
  intake --> evidence --> agent
  prom -. "PromQL" .-> evidence
  agent <--> ge
  corpus --> ge
  intake --> pd
  agent --> discord
  nova <--> live
  nova <--> discord
  intake --> pm --> flash
  pm --> discord
```

**The rules the agent is held to**, checked in code after Gemini answers:

- Every sentence has a source: a document in TinkerCart's records, or a tag Nova attached to
  an alert fact or metric. Unsourced sentences are removed or moved to *Still open*.
- Every cited document must exist in the corpus index; invented ids are dropped.
- *First check now* must come from a runbook whose status is **current**. A superseded runbook
  is shown only as a warning, never as the thing to do.
- No reliable match means saying so, and leaving the cause open.

**Nova in a room of several people:** one speaker at a time is sent to Gemini; a reply reaches
the room only if Nova was addressed by name (in English or in five Indian languages, plus the
ways speech recognition mishears it), or as a follow-up from the same person; anyone can cut it
off by talking over it.

### Google services used

| Service | What Nova uses it for |
|---|---|
| **Gemini Enterprise** (`streamAssist`) | The briefing agent: searches TinkerCart's incident records and runbooks, with citations |
| **Vertex AI Search** data store | TinkerCart's records, indexed with metadata (document type, status, owner) |
| **Gemini Live API** (`gemini-3.8-live`) | Nova: always-on voice with tool calls, barge-in, proactive audio, transcripts |
| **Gemini 3.5 Flash** (Vertex AI) | Suggested follow-ups in the draft postmortem, validated against the timeline |
| **Speech-to-Text v2 / Text-to-Speech** | The push-to-talk fallback (`/listen`) |
| **Compute Engine** | Nova and the world each on a small VM; Nova has no public IP |
| **Cloud Build, Artifact Registry** | Container builds and releases |
| **Secret Manager** | The Discord token, webhook secret and PagerDuty key; never in files or git |
| **Cloud Logging, Cloud NAT, Cloud Storage** | Structured logs, outbound traffic, the corpus and its index |

Everything runs as one service account with no key files. Discord and PagerDuty are the only
non-Google services, used where Google has no equivalent (team chat, phone paging).

---

## Naming

| Name | What it is | Where you see it |
|---|---|---|
| **Nova** | Everything we built: the assistant people talk to, and the system behind it (intake, evidence, the briefing agent, paging, the bot) | This repository, `nova/`, the voice call ("Nova, ..."), Discord, the dashboard |
| **TinkerCart** | The fictional company whose shop breaks | [its own repository](https://github.com/Dawn-Of-Justice/tinkercart), the corpus, alert and service names |
| **TinkerBotics** | Our team | — |

The project began as **Earshot**; Nova is its name now. Nova is also the call word in the voice
call, because it is short, common and transcribed the same way across accents and languages.
The old name survives in two places on purpose: the Google Cloud resources created under it (the
VM `earshot`, the service account `earshot-server`, the `earshot-*` secrets, disk and image
registry), which would have to be recreated to rename, and the database file. Nova still answers
to "Earshot" when spoken to.

Conventions inside the project:

- **Services** are lowercase with hyphens, as in the world: `checkout-api`, `order-workers`,
  `payments-gateway`, `orders-db`.
- **Alert rules** are PascalCase and say what is wrong: `CheckoutTimeoutsHigh`,
  `WorkersNotProcessing`. Severity `page` wakes someone up; `ticket` does not.
- **Records** have stable ids: incidents `inc-YYYY-NNN` (`inc-2026-014`), runbooks
  `rb-<topic>-v<N>` (`rb-checkout-timeouts-v3`), and ownership `own-services`. The id is how
  briefings cite them, in square brackets.
- **Nova's own source tags** are `[Alert]` and `[Signal 1]` to `[Signal 6]`.
- **Cloud resources** start with `earshot-` (`earshot-server`, `earshot-data`,
  `earshot-grafana-webhook-secret`, see above); world resources with `tinkercart-`.
- **Branches** are `nova/...` (older ones `earshot/...`), merged to `main`.

---

## Repository layout

```
nova/
  backend/             Nova itself: Node + TypeScript, no build step, SQLite
    src/intake/        signed webhook, incident store, retrying job queue
    src/evidence/      Prometheus queries, six signals summarised
    src/agent/         Gemini Enterprise client, citation checks, runbooks, postmortem
    src/voice/         Gemini Live, the voice room, the name gate, speech helpers
    src/discord/       the bot: briefings, threads, texting, the voice bridge
    src/paging/        PagerDuty
    src/api/, src/metrics/  the dashboard API and the measurement numbers
    deploy/            one-command release to Compute Engine
  frontend/            the dashboard (React + Vite)
  agent-adk/           an alternative briefing agent built with Google's ADK (experimental, off)
fixtures/              real Grafana webhook bodies and a sample corpus index, shared by both halves
docs/                  the contract between the halves, the plans, research notes and handoffs
```

The two halves were built by different people and meet only at
[docs/contract.md](docs/contract.md): the alert format, the documents and their metadata, the
metric names, and the addresses. Each half runs without the other.

---

## Run it yourself

**Nova alone, with no cloud accounts** (Node 24 or later):

```sh
cd nova/backend
npm install
cp .env.example .env              # set GRAFANA_WEBHOOK_SECRET to any random value
npm start                         # terminal 1: Nova on :3001, prints briefings instead of posting
npm run fake-prometheus -- workers-stall          # terminal 2: plays a stalled-workers fault
npm run send -- alert-firing.json --now           # terminal 3: Grafana's page; a briefing appears
npm run send -- alert-resolved.json --now         # resolved
npm test                          # 220 tests, no network
```

Start `npm start` with `PROMETHEUS_URL=http://localhost:9090` to read the fake Prometheus.
Adding the Discord, Google Cloud and PagerDuty settings from `.env.example` turns on posting,
voice, the briefing agent and paging; [nova/backend/README.md](nova/backend/README.md)
has the details.

**TinkerCart** (Docker), from [its repository](https://github.com/Dawn-Of-Justice/tinkercart):

```sh
git clone https://github.com/Dawn-Of-Justice/tinkercart.git && cd tinkercart
cp .env.example .env              # random values
docker compose up -d --build      # the shop, Prometheus on :9090, Grafana on :3000
```

Its README shows how to start and stop the five faults and how alerts are routed.

**Production** runs on Compute Engine: one command builds the image in Cloud Build and rolls it
onto the VM ([nova/backend/deploy/README.md](nova/backend/deploy/README.md)).

---

## Status and limits

Working end to end in production: signed intake, live evidence, the cited briefing from Gemini
Enterprise, PagerDuty paging, Nova waiting in the voice bridge and greeting the responder, voice
and text questions, the runbook walkthrough, links posted on request, and the draft postmortem.

Not finished:

- **"What changed?"**: TinkerCart now serves its deploy history (`GET /deploys`); Nova does not
  use it yet.
- **The ADK agent** (`nova/agent-adk/`) is built and tested locally but not deployed: Google
  documents that registered ADK agents may not be callable through `streamAssist`, so the
  briefing agent runs on Gemini Enterprise's own assistant.
- **Discord direct messages are not a pager.** Paging goes through PagerDuty; the demo account
  is a trial.
- **The measurement baseline** (time to first check without Nova) has to be timed by hand
  and is shown as "not measured" until it is.

## Further reading

- [docs/contract.md](docs/contract.md): what the two halves agree on
- [docs/person-b-nova.md](docs/person-b-nova.md): the plan for Nova (TinkerCart's is
  [in its repository](https://github.com/Dawn-Of-Justice/tinkercart/blob/main/docs/brief.md))
- [docs/research/](docs/research/): what we looked up, with sources (Gemini Enterprise, voice,
  Grafana and Prometheus, incident practice, the hackathon rules)
- [docs/open-questions.md](docs/open-questions.md) and [docs/handoff.md](docs/handoff.md): the
  build log between the two of us
