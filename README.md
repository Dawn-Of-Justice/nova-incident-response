# Earshot for incident response

Team TinkerBotics, "Build with Google Gemini" hackathon, PS 01 (Voice-Powered Enterprise
Knowledge & Decision Agent).

**The idea in one line:** when an alert fires, Earshot posts a cited first briefing in the
incident channel before the on-call engineer has opened it, and then answers spoken follow-ups.

The project has two halves, one per person. They meet only at the contract.

| Half | Folder | Owner | Brief |
|---|---|---|---|
| The problem: a small company that really breaks | `world/` | Person A | [docs/person-a-world.md](docs/person-a-world.md) |
| The solution: Earshot | `earshot/` | Person B | [docs/person-b-earshot.md](docs/person-b-earshot.md) |

## Read in this order

1. [docs/contract.md](docs/contract.md) — the only things both halves depend on. Change it
   together, never alone.
2. Your own brief (table above). Each opens with **milestone 1**, the first end-to-end
   slice: get that running before widening anything.
3. [docs/open-questions.md](docs/open-questions.md) — what is not yet known, and who finds out.
4. `docs/research/` — what we looked up, with sources:
   - [gemini-enterprise.md](docs/research/gemini-enterprise.md) — the API, data stores, agents, licences
   - [voice.md](docs/research/voice.md) — Google speech-to-text, text-to-speech, Live API
   - [alerting-and-metrics.md](docs/research/alerting-and-metrics.md) — Grafana webhook, Prometheus
   - [incident-practice.md](docs/research/incident-practice.md) — how real incidents and postmortems look
   - [hackathon.md](docs/research/hackathon.md) — rules, scoring, dates, IP terms

## Rules for not stepping on each other

- Person A commits only under `world/`. Person B commits only under `earshot/`.
- `docs/contract.md` and `fixtures/` are shared: change them in a commit of their own and tell
  the other person the same day.
- Each half must run without the other. B builds against `fixtures/`; A checks the world by
  pointing its alerts at a request catcher.
- Work on your own branch (`world/...`, `earshot/...`) and merge to `main` at each joint run.

## Ports (fixed, see the contract)

| Port | What | Owner |
|---|---|---|
| 8080 | shop (checkout API) | A |
| 8081 | world admin API: faults, deploy log, owners | A |
| 9090 | Prometheus | A |
| 3000 | Grafana | A |
| 3001 | Earshot API and webhook | B |
| 5173 | Earshot dashboard | B |
