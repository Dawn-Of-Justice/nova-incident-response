# Earshot briefing agent, path 2 (ADK on Agent Runtime, registered in Gemini Enterprise)

Python ADK agent with six tools. It does the same retrieve, compare, respond steps as path 1 and
answers in the same five labelled lines with `[doc-id]` citations, so the backend's `verify()`
checks it unchanged. **Status: written and tested locally. Not deployed, not registered.**

| Tool | What it does |
|---|---|
| `search_corpus(query, doc_type)` | Vertex AI Search over data store `tinkercart-corpus` (project number 689415686498, `global`), REST `servingConfigs/default_search:search`. Returns doc ids, snippets, and each doc's `status` from `metadata.jsonl` |
| `get_incident(incident_id)` | Full text of a past incident (extra to the brief: snippets are too short to say what fixed it) |
| `get_runbook(runbook_id)` | The **current** version only (by `metadata.jsonl` status); superseded ids are listed as ids, never as text |
| `get_owner(service)` | From the `own-services` document |
| `get_recent_signals(service, since)` | The six PromQL queries copied from `backend/src/evidence/signals.ts` (a test fails if they drift), against `PROMETHEUS_URL`. Unreachable -> `"signals not reachable from here"` |
| `get_recent_deploys` | Stub: "not available" (Person A has not built `GET /deploys`) |

The agent is told to say unreachable signals / unavailable deploys under `STILL_OPEN`, to write
"none found" with no citations when nothing matches, and never to present a superseded step as
the thing to do. `earshot_agent/` is the ADK package (`root_agent` in `agent.py`).

## Run locally (nothing is created in Google Cloud)

```
python -m venv .venv && .venv/Scripts/pip install -r requirements-dev.txt
.venv/Scripts/python -m pytest -q                 # tools stubbed, no network: 14 pass
.venv/Scripts/python scripts/local_run.py          # stubbed signals, REAL corpus search + Gemini
.venv/Scripts/python scripts/local_run.py --novel  # no-precedent case
```

Needs ADC impersonating `earshot-server` (as for the backend). `adk run earshot_agent` also
works from this folder, with `GOOGLE_GENAI_USE_VERTEXAI=TRUE`, `GOOGLE_CLOUD_PROJECT`,
`GOOGLE_CLOUD_LOCATION=global`. **Model note:** on 2026-12-06 `gemini-2.5-flash` returned 404
for this project in every region tried (including `global`), and `gemini-3.5-flash` answered only
from location `global`; the agent defaults to `gemini-3.5-flash`, override with `AGENT_MODEL`.
(Path 1's `GE_MODEL=gemini-2.5-flash` is a different call, inside Gemini Enterprise.)

### Sample output, 2026-12-06 (live corpus, canned workers-stall signals)

```
SEEN_BEFORE: inc-2026-014 on 2026-08-14, where checkout timeouts occurred with climbing queue depth and order workers processing 0 jobs while payments latency was normal. [inc-2026-014]
WHAT_HELPED: Restarting the order workers resolved the incident, which the current runbook still advises but only if workers process 0 jobs and payments latency is normal, after confirming with a second person. [inc-2026-014] [rb-checkout-timeouts-v3]
FIRST_CHECK: Check queue depth and worker throughput on the shop overview dashboard to verify if queue is climbing and jobs processed per second is near 0. [rb-checkout-timeouts-v3]
CONFLICT: The past practice of immediately restarting the order workers is now conditioned by the current runbook, which forbids restarts without checking queue and payments metrics first and obtaining second-person confirmation, since a restart during a payment slowdown previously worsened an outage. [inc-2026-014] [inc-2026-019] [rb-checkout-timeouts-v3] [rb-checkout-timeouts-v2]
STILL_OPEN: Whether a Redis connection drop triggered the worker stall is not established by live signals, and recent deploys cannot be checked: the deploys API is not available. [inc-2026-014] [rb-checkout-timeouts-v3]
```

`--novel` (orders-db disk full; no precedent). The stubbed signals are the canned workers-stall
ones, which do not describe this fault:

```
SEEN_BEFORE: none found
WHAT_HELPED: none found
FIRST_CHECK: none found: no current runbook covers this
CONFLICT: none
STILL_OPEN: What is causing the disk exhaustion on the orders-db host, how to clear disk space to resume writes, and recent deploys cannot be checked: the deploys API is not available.
```

Both were fed through the backend's real `parseLines` + `verify` (corpus = `fixtures/metadata.sample.jsonl` +
`inc-2026-019`): nothing dropped, the first answer gives all four sections with a current-runbook first check,
the second gives no sections and "No similar past incident was found". An earlier prompt version cited
unrelated incidents on a "none found" line and borrowed another runbook's step; the prompt now forbids both.

## Deploy and register (needs the user's approval; creates billable resources)

Order: 1 deploy, 2 `query_deployed.py` check, 3 register, 4 flip the backend flag.

```
# 0. One-time: enable APIs (the user approves). aiplatform and discoveryengine are probably already on.
gcloud services enable aiplatform.googleapis.com cloudresourcemanager.googleapis.com --project hackathon-510415
# 1. A staging bucket for the packaged agent (small; pick any name)
gcloud storage buckets create gs://hackathon-510415-earshot-agent-staging --location asia-south1 --project hackathon-510415
#    The deployer needs roles/aiplatform.user + storage access on it, and roles/iam.serviceAccountUser on earshot-server.
# 2. Deploy (no VPC access; signals will degrade gracefully):
python scripts/deploy.py --region asia-south1 --staging-bucket gs://hackathon-510415-earshot-agent-staging
#    -> prints projects/689415686498/locations/asia-south1/reasoningEngines/ID
# 3. Check the deployed agent directly:
python scripts/query_deployed.py projects/689415686498/locations/asia-south1/reasoningEngines/ID "Who owns order-workers?"
# 4. Register in the app (shared with Person A):
bash scripts/register.sh projects/689415686498/locations/asia-south1/reasoningEngines/ID
#    Take the LAST numeric segment of the returned "name" as the agent id.
# 5. Backend (production.env, then deploy/deploy.sh release):  AGENT_PATH=2  GE_AGENT_ID=<that id>
```

Resources and costs: one reasoning engine (Agent Runtime bills compute about $0.085/vCPU-hour and
memory about $0.009/GiB-hour, idle time between turns not billed, with `min_instances=0`; figures from a pricing
search extract, not confirmed on the SKU page); one small staging bucket; Gemini calls on top (a briefing makes
roughly 4-8 model/tool round trips). Registration uses the app's daily agent-creation quota. Remove with
`remote.delete(force=True)` and a `DELETE` on the agent resource.

### Known risks, not verified live

1. **Docs say `streamAssist` does not support registered ADK/A2A agents** (invoke-agent-streamassist page, fetched
   2026-12-06; it lists only Core Assistant, Deep Research and Workflow Builder agents). A forum thread reports
   `agentsSpec` ignoring user-created agents. The backend flag follows the brief and the REST reference
   (`agentsSpec.agentSpecs[].agentId`, digits only), but this is open question Q8 and may not work. If it does not,
   the working alternative is calling the reasoning engine directly (`:streamQuery`, as `query_deployed.py` does) from
   the backend; registration then only serves the Gemini Enterprise UI. That would be a small new `Enterprise`
   implementation, not done here.
2. Whether the Discovery Engine service agent needs `roles/aiplatform.user` on the agent project to call it: the
   English register page does not say. If registration or invocation gives 403, grant it to
   `service-689415686498@gcp-sa-discoveryengine.iam.gserviceaccount.com`.
3. `GOOGLE_CLOUD_LOCATION=global` via `env_vars` (needed for the model) is assumed to be honoured on Agent Runtime.
4. `client.agent_engines.create` vs `client.runtimes.create`: both appear in the docs; `deploy.py` tries the first.
5. Vertex Search from the agent's identity: `earshot-server` holds `discoveryengine.user`, which worked locally by
   impersonation; unverified as the runtime identity.

## Reaching Prometheus (`10.160.0.2:9090`, VPC `default`, `asia-south1`)

Agent Runtime runs in Google's managed network, which has no route to the VPC. Currently documented ways:

1. **Private Service Connect interface (PSC-I)** (docs: Agent Runtime "Private Service Connect interface", and
   vertex-ai/docs/general/vpc-psc-i-setup). Steps:
   ```
   gcloud compute networks subnets create earshot-agent-psc --network default --range 10.170.0.0/28 --region asia-south1
   gcloud compute network-attachments create earshot-psc-attachment --region asia-south1 \
     --connection-preference ACCEPT_AUTOMATIC --subnets earshot-agent-psc
   gcloud beta services identity create --service aiplatform.googleapis.com --project hackathon-510415
   gcloud projects add-iam-policy-binding hackathon-510415 \
     --member serviceAccount:service-689415686498@gcp-sa-aiplatform.iam.gserviceaccount.com --role roles/compute.networkAdmin
   gcloud compute firewall-rules create allow-agent-to-prometheus --network default \
     --allow tcp:9090 --source-ranges 10.170.0.0/28 --target-tags <tag of tinkercart-world>   # or whole network
   # then: python scripts/deploy.py ... --network-attachment earshot-psc-attachment
   ```
   Range must not overlap existing subnets (the default `asia-south1` range is 10.160.0.0/20, so 10.170.0.0/28 is free;
   check). The agent can then call `http://10.160.0.2:9090` directly. Caveats: a PSC-I cannot be changed on an existing
   agent (redeploy); with PSC-I the agent has no internet egress (Gemini and Google APIs still work); `max_instances`
   is capped at 100; no separate PSC-I charge found in the docs; the docs do not list per-region support, though Agent
   Runtime itself lists asia-south1. The release status was not stated on the pages read.
   Also, Prometheus is bound to `10.160.0.2` and the world VM's firewall must admit the attachment subnet (the network's
   `default-allow-internal` covers 10.128.0.0/9, so the 10.170.0.0/28 range is probably already allowed; check).
2. **A proxy in the VPC**: a small Cloud Run service with Direct VPC egress that forwards only the six fixed queries,
   behind IAM auth. Works in any region and needs no PSC-I, at the cost of one more service to run.
3. Run the agent engine with its tools calling an MCP server in the VPC: the same shape as 2.

**Recommendation: PSC-I (option 1).** It is the supported path for exactly this, adds no always-on component,
needs no change to the world, and the six queries stay read-only. Try it first; if `asia-south1` rejects the
attachment or the preview status is a problem, fall back to the Cloud Run proxy. Until then deploy without
`--network-attachment`: the signals tool returns "signals not reachable from here" and the agent says so in
`STILL_OPEN`. Because the backend already sends the live signals in its question, a deployed agent without
Prometheus access still has the facts that matter; the tool is only for follow-up questions.

## Docs used (fetched 2026-12-06)

- google-adk 2.16.0 on PyPI (2026-12-03, Python >=3.11); https://adk.dev/get-started/python/ , https://adk.dev/deploy/agent-runtime/deploy/
- https://docs.cloud.google.com/gemini-enterprise-agent-platform/build/runtime/quickstart-adk
- https://docs.cloud.google.com/gemini-enterprise-agent-platform/scale/runtime/deploy-an-agent.md.txt
- https://docs.cloud.google.com/gemini-enterprise-agent-platform/scale/runtime/private-service-connect-interface
- https://docs.cloud.google.com/vertex-ai/docs/general/vpc-psc-i-setup
- https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/agent-locations
- https://docs.cloud.google.com/gemini/enterprise/docs/register-and-manage-an-adk-agent (v1alpha)
- https://docs.cloud.google.com/gemini/enterprise/docs/invoke-agent-streamassist
- https://docs.cloud.google.com/gemini/enterprise/docs/configure-cross-project-adk-agents
- https://docs.cloud.google.com/generative-ai-app-builder/docs/snippets (search result shape)
