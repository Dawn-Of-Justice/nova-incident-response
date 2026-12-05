# Earshot backend

**Production:** runs on the VM `earshot` in `hackathon-510415` (`asia-south1-a`, internal IP
`10.160.0.3`). Ship code with `deploy/deploy.sh release`; see [deploy/README.md](deploy/README.md).
Only one Earshot may be online on the bot token: stop the VM before running against the real
Discord server from a laptop.

Node 24+ and TypeScript, run directly by Node (no build step). SQLite through Node's built-in
`node:sqlite`. Brief: [../../docs/person-b-earshot.md](../../docs/person-b-earshot.md).

## Run

```
npm install
cp .env.example .env        # then set GRAFANA_WEBHOOK_SECRET at least
npm start                   # listens on 0.0.0.0:3001
```

In a second terminal, play Grafana:

```
npm run send -- alert-firing.json     # 202 opened
npm run send -- alert-firing.json     # 202 updated (same incident)
npm run send -- alert-resolved.json   # 202 resolved
```

## See a briefing in Discord, with no world needed

With the Discord values filled in `.env`:

```
npm run fake-prometheus -- workers-stall      # terminal 1: plays a stalled-workers fault
PROMETHEUS_URL=http://localhost:9090 npm start # terminal 2: Earshot, with the bot
npm run send -- alert-firing.json --now        # terminal 3: the alert; a briefing appears
npm run send -- alert-resolved.json --now      # the briefing turns green: resolved
```

In the channel, allowlisted members can use `/ask <question>` or reply to a briefing.
Without Discord values, Earshot prints the briefing instead of posting it.

## Talk to Earshot (always on, Gemini Live)

Voice is on when `GCP_PROJECT_ID` is set and you're signed in as `earshot-server`
(`gcloud auth application-default login --impersonate-service-account ...`).
`VOICE_MODE=live` (the default):

- Join the incident voice channel: Earshot joins too, posts that it is listening, and says hello.
- Say "Nova, ..." and ask ("Earshot, ..." works too, but is often misheard). Gemini Live hears you, calls Earshot's `get_incident_status`
  tool for the facts, and answers out loud in a sentence or three. Talk among yourselves and
  it stays quiet (proactive audio).
- Talk over it and it stops (barge-in). Each exchange is posted in the channel with sources.
- Only allowlisted members are listened to. Earshot leaves when the last of them leaves.

`npm run probe-live` checks a Live session end to end with a synthetic question.

## Ask out loud with `/listen` (fallback, `VOICE_MODE=push`)

1. Join the incident voice channel and unmute.
2. Run `/listen` in the incident text channel; wait for "Listening".
3. Ask your question, then stop talking. About a second of silence ends it.
4. The answer is posted with sources, then spoken. A new `/listen` cuts the answer off.

Checks that need no human voice:

```
npm run probe-speech   # Google text-to-speech -> speech-to-text round trip
npm run voice-check    # bot joins the voice channel, says one sentence, leaves
```

If `/listen` fails, the log says where: "no speech heard" (muted, or no audio reached
Earshot), "could not decode the incoming audio", or an empty transcript ("couldn't make
that out").

## Dashboard

A second listener, `127.0.0.1:8080` (`DASHBOARD_PORT`), never on the webhook port. Locally, with
`npm start` running, open <http://localhost:8080>; on the VM use the SSH tunnel in
`deploy/README.md`. The frontend is `../frontend` (React + Vite): `npm ci && npm run build`
there, then copy `dist/` to `public/` here (or set `DASHBOARD_STATIC_DIR`); without it the API
still works. The Docker image builds it. For frontend work, `npm run dev` in `../frontend`
proxies the API to the backend.

## Check

```
npm test          # node:test, against the shared fixtures in ../../fixtures
npm run typecheck
```

## Settle Q1, Q3 and Q4 (needs the Google Cloud project)

Fill in the `GCP_*` and `GE_*` values in `.env` and point `GOOGLE_APPLICATION_CREDENTIALS` at
the server's service account key, then:

```
npm run probe -- "Why would checkout time out while the order queue grows?"
npm run probe -- "current runbook for checkout timeouts" --filter 'structData.status: ANY("current")'
```

It prints who called (Q1), the HTTP status, the answer, and the citations (Q3). Write what you
find into `docs/open-questions.md`.

## Layout

```
src/
  config.ts            settings from the environment
  index.ts             entry point
  http/server.ts       POST /hooks/grafana, GET /healthz
  intake/signature.ts  HMAC and timestamp check (contract section 2)
  intake/grafana.ts    payload parser: checks what we read, ignores the rest
  intake/store.ts      SQLite incidents and alerts
  intake/intake.ts     open / update / resolve / ignore rules
  evidence/            Prometheus client, the six signals, sentences with times
  agent/briefing.ts    the five-part briefing as data (evidence-only until the agent exists)
  discord/format.ts    briefing -> Discord embed (pure, tested)
  discord/bot.ts       posts, edits, /ask, replies, first-responder tracking
  pipeline.ts          intake -> evidence -> briefing -> delivery; follow-ups
  voice/google.ts      Speech-to-Text chirp_3 and Text-to-Speech, behind two interfaces
  voice/session.ts     joins the voice channel, records one speaker, plays answers
  voice/conversation.ts  one spoken question: join, listen, transcribe, answer, speak
  voice/audio.ts       48 kHz stereo -> 16 kHz mono; names said the way people say them
  voice/live.ts        Gemini Live session: tool, barge-in, transcripts, resumption
  voice/pcm.ts         mixer for allowlisted speakers; 24 kHz -> 48 kHz stereo for Discord
  voice/room.ts        always-on voice channel: auto-join, listen, play, leave
  metrics/metrics.ts   per-incident timings and the overall numbers (brief B7), pure
  api/dashboard.ts     dashboard listener: incidents, metrics, config, replay (brief B6)
  api/replay.ts        the signed [TEST] alert the replay button sends through the webhook
  api/static.ts        serves the built frontend; api/settings.ts: DASHBOARD_* settings
scripts/
  send-fixture.ts      sign a fixture like Grafana and post it
  probe-stream-assist.ts
test/
```

Still to come (brief, milestone 1): the briefing agent on Gemini Enterprise (`src/agent/`,
needs the corpus data store).
