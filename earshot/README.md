# earshot/

Earshot, the solution half: it takes Grafana's page, gathers live evidence, writes a cited
briefing with Gemini Enterprise, pages the on-call engineer, and runs **Nova**, the assistant
people talk to in the Discord voice bridge and chat.

| Folder | What |
|---|---|
| [backend/](backend/) | Earshot itself (Node + TypeScript, no build step): intake, evidence, the briefing agent, Nova, paging, the dashboard API, deploy scripts |
| [frontend/](frontend/) | The dashboard (React + Vite): incidents, measurement numbers, test-alert replay |
| [agent-adk/](agent-adk/) | An alternative briefing agent built with Google's Agent Development Kit (experimental, not deployed) |

Start with the [repository README](../README.md) for the demo and the architecture, then
[backend/README.md](backend/README.md) to run it. The interfaces with the world are in
[../docs/contract.md](../docs/contract.md).
