# Earshot backend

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
scripts/
  send-fixture.ts      sign a fixture like Grafana and post it
  probe-stream-assist.ts
test/
```

Still to come (brief, milestone 1): evidence (`src/evidence/`), the briefing agent
(`src/agent/`), Discord (`src/discord/`), voice (`src/voice/`).
