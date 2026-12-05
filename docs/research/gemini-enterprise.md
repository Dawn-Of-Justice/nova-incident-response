# Research: Gemini Enterprise

Looked up 2026-12-05 from Google Cloud's documentation. "Not found" means it was not on the
pages we could read, not that it does not exist. Gemini Enterprise's API is the Discovery
Engine API; an "app" is called an **engine** in the API.

## 1. Editions and cost

- Editions: Business, Standard, Plus, Pay-as-you-go, Frontline (also EDU and Emerging Market).
- **Business is SaaS only** (business.gemini.google.com): no Cloud project, no project IAM,
  so no API route. We need **Standard, Plus or Pay-as-you-go**.
- Seats: Standard and Plus from 1 user; Pay-as-you-go 1 minimum seat; Frontline needs 150+
  Standard/Plus users.
- Subscriptions are monthly or yearly, auto-renewing. **Seat prices: not found.**
- Pay-as-you-go: no licence fee; storage $5 per GiB per month; assistant queries billed at
  Agent Platform rates (rate page not read).
- Standard quota per licence: 160 assistant queries a day, 30 GiB storage. Plus: 200 and 75 GiB.
  Pooled across the edition in a project and location.
- A **30-day free trial** licence exists (per project and location). Seat count and how to
  start it: not found. Trial subscriptions cannot use pay-as-you-go.
- Buy: console → Gemini Enterprise → Plans & billing → Create Subscription.
- Whether hackathon credits pay for this: not stated.

## 2. Setting up

Prerequisites: billing on the project; Discovery Engine API (`discoveryengine.googleapis.com`)
enabled; role **Gemini Enterprise Admin** (`roles/discoveryengine.agentspaceAdmin`). Buying a
subscription also needs a billing role and `roles/serviceusage.serviceUsageConsumer`.

Identity: Google Identity is the recommended provider (needs Workspace or Cloud Identity
accounts). Users need `roles/discoveryengine.agentspaceUser` and a licence.

**Create the data store** (must exist before the app):

```
POST https://discoveryengine.googleapis.com/v1/projects/PROJECT_ID/locations/global/collections/default_collection/dataStores?dataStoreId=DATA_STORE_ID
{ "displayName": "...", "industryVertical": "GENERIC",
  "solutionTypes": ["SOLUTION_TYPE_SEARCH"], "contentConfig": "CONTENT_REQUIRED" }
```

**Import documents** from Cloud Storage:

```
POST .../dataStores/DATA_STORE_ID/branches/0/documents:import
{ "gcsSource": { "inputUris": ["gs://BUCKET/corpus/metadata.jsonl"], "dataSchema": "document" },
  "reconciliationMode": "FULL" }
```

- `dataSchema: "document"` = unstructured documents with metadata, one JSON line each:
  `{ "id": "...", "structData": { ... }, "content": { "mimeType": "text/html", "uri": "gs://..." } }`
- Supported files: TXT, PDF, HTML, DOCX, PPTX, XLSX, XLSM. **Markdown is not listed.**
- Limits: under 200 MB per file; up to 100,000 files per import.
- Ids: 1-63 characters, RFC-1034 style — documented for the id field of structured and CSV
  imports; we follow it for all documents.
- `reconciliationMode`: `INCREMENTAL` (default) or `FULL`.
- Indexing: "several minutes or several hours".
- Cloud Storage permissions are **not** imported: without per-document `acl_info`, every
  user of the app can see every document. ACLs can only be switched on when the store is
  created (`aclEnabled`).

**Create the app** (console: Create app, location Global), or:

```
POST https://discoveryengine.googleapis.com/v1/projects/PROJECT_ID/locations/global/collections/default_collection/engines?engineId=APP_ID
{ "displayName": "...", "dataStoreIds": ["DATA_STORE_ID"], "solutionType": "SOLUTION_TYPE_SEARCH",
  "industryVertical": "GENERIC", "appType": "APP_TYPE_INTRANET" }
```

The app id cannot be changed later. Locations: `global`, `us`, `eu`.

**Make metadata filterable:** console → Data → Schema → Edit → tick **Indexable** on the
field. Being indexable does not guarantee filtering; key properties such as `title` cannot
be filtered.

Connectors that exist (for the pitch, not the prototype): Jira, Jira Service Management,
Confluence, ServiceNow, Slack, PagerDuty, GitHub, GitLab, Datadog, Grafana, Notion, Teams,
SharePoint, Google Drive and others. In production Earshot's corpus would come from these.

## 3. Calling it: `streamAssist`

```
POST https://discoveryengine.googleapis.com/v1/projects/PROJECT_ID/locations/global/collections/default_collection/engines/APP_ID/assistants/default_assistant:streamAssist
Authorization: Bearer <token>
Content-Type: application/json
```

For `us` / `eu` use `us-discoveryengine.googleapis.com` / `eu-...` and the matching location.

Request (all fields optional):

```json
{
  "query": { "text": "..." },
  "session": "projects/.../engines/APP_ID/sessions/SESSION_ID",
  "userMetadata": { "timeZone": "Asia/Kolkata", "preferredLanguageCode": "en" },
  "toolsSpec": {
    "vertexAiSearchSpec": {
      "dataStoreSpecs": [
        { "dataStore": "projects/PROJECT_NUMBER/locations/global/collections/default_collection/dataStores/DATA_STORE_ID",
          "filter": "structData.doc_type: ANY(\"runbook\")" }
      ],
      "filter": "..."
    }
  },
  "agentsSpec": { "agentSpecs": [ { "agentId": "..." } ], "mentionMode": "DIRECT" },
  "generationSpec": { "modelId": "..." }
}
```

- `dataStore` needs the **project number**, not the project id.
- `dataStoreSpecs` is "only considered for engines with multiple data stores". Our app has
  one store, so put filters in the **top-level** `vertexAiSearchSpec.filter`.
- Web grounding: `webGroundingSpec` only works if the assistant has web grounding enabled.
  We assume (not stated in the docs) that leaving it out keeps web results out; check the
  assistant's setting in the console too.
- `session`: `-` or empty creates a new session; history is kept only when a session is given.
  The session name comes back in `sessionInfo.session` on the **last** chunk — store it on the
  incident and send it with each follow-up.

Response: a stream of chunks.

```
{ "answer": {
    "name": "...",                        // last chunk only
    "state": "IN_PROGRESS | SUCCEEDED | FAILED | SKIPPED | CANCELLED",
    "replies": [ { "createTime": "...", "groundedContent": {
        "content": { "role": "model", "thought": false, "text": "..." },
        "textGroundingMetadata": {
          "segments":   [ { "startIndex": "0", "endIndex": "57", "referenceIndices": [0], "groundingScore": 0.9, "text": "..." } ],
          "references": [ { "content": "...", "documentMetadata": { "document": "...", "uri": "...", "title": "...", "pageIdentifier": "...", "domain": "...", "mimeType": "..." } } ]
        } } } ],
    "assistSkippedReasons": [ ... ] },
  "sessionInfo": { "session": "..." },    // last chunk only
  "assistToken": "...",
  "invocationTools": [ "..." ] }
```

- While `IN_PROGRESS`, each chunk's `replies` are fragments to append. Skip parts with
  `thought: true`.
- **Citations:** a segment's `referenceIndices` point into `references` of the same
  `groundedContent`. Offsets are UTF-8 byte offsets, end exclusive. Index base is not stated
  (assume zero; verify).
- Every example in the guide shows `groundedContent: {}`, so we have **not seen** citations
  filled in. See open question Q3.

Filter syntax (documented for search; assumed the same here):

```
structData.doc_type: ANY("runbook") AND structData.status: ANY("current")
structData.service: ANY("order-workers", "order-queue")
structData.date >= "2026-06-01"
NOT structData.status: ANY("superseded")
```

## 4. Who is allowed to call it

- Permission: `discoveryengine.assistants.assist` (in `roles/discoveryengine.user` and
  `roles/discoveryengine.agentspaceUser`). Searching attached data stores also needs
  `discoveryengine.servingConfigs.search`.
- OAuth scope: `https://www.googleapis.com/auth/cloud-platform`.
- With Application Default Credentials or federated credentials, send
  `X-Goog-User-Project: PROJECT_ID`; the caller then also needs
  `roles/serviceusage.serviceUsageConsumer`, else `403 USER_PROJECT_DENIED`.
- The guide requires "an active Gemini Enterprise license assigned to each human end user".
- Identity table in the guide: Google identity and Workforce Identity Federation users have
  licences and per-user ACLs enforced; a **Workload Identity Federation** caller is "not
  per-user" and does not enforce individual licences or ACLs.
- **A plain service account is not mentioned either way.** This is open question Q1.

Client libraries: Python is documented (`google.cloud.discoveryengine_v1.AssistantServiceClient`,
`stream_assist`). No Node sample was found; the Node package would be
`@google-cloud/discoveryengine` (unconfirmed) or plain `fetch` on the REST endpoint, which is
enough for us.

## 5. Custom agents (path 2)

Ways to add an agent to a Gemini Enterprise app: an **ADK agent on Agent Runtime** (formerly
Agent Engine), an **A2A agent** (Preview), Agent Designer / Workflow Builder (no-code),
Dialogflow, Marketplace.

Register an ADK agent:

```
POST https://discoveryengine.googleapis.com/v1alpha/projects/PROJECT_ID/locations/global/collections/default_collection/engines/APP_ID/assistants/default_assistant/agents
{ "displayName": "Earshot incident briefing", "description": "...",
  "adkAgentDefinition": { "provisionedReasoningEngine": {
      "reasoningEngine": "projects/PROJECT_ID/locations/REGION/reasoningEngines/RESOURCE_ID" } } }
```

- Needs Gemini Enterprise Admin, an existing app, and the agent deployed on Agent Runtime.
- Registration uses a per-licence quota: Standard 1 creation per user per day, Plus 10.
- An app in `global` accepts an agent in any region.
- Once registered, `streamAssist` can select it with `agentsSpec.agentSpecs[].agentId`
  (field is in the reference; we have not run it — Q8).

ADK itself:

- Languages: Python (`pip install google-adk`), TypeScript (`npm install @google/adk`), Go,
  Java, Kotlin.
- Search over our data store: `VertexAiSearchTool(data_store_id="projects/.../dataStores/ID")`
  from `google.adk.tools`. **Not available in TypeScript.**
- Built-in tools (search, code execution) cannot be mixed with other tools in one agent.
  Workarounds: wrap the search agent in `AgentTool` and give it to a root agent that also has
  our function tools; or in Python (v1.16.0+) `VertexAiSearchTool(..., bypass_multi_tools_limit=True)`.
- `AgentTool` drops grounding metadata unless `propagate_grounding_metadata=True` (Python).
- Citations: `event.grounding_metadata.grounding_chunks[]` each with
  `retrievedContext { title, uri, documentName, text }`; `groundingSupports[]` map answer
  segments to chunk indices.
- Live voice: ADK has a bidirectional streaming mode (`run_live`) for Live API models.

Calling an Agent Runtime agent directly (without Gemini Enterprise in front):

```
POST https://REGION-aiplatform.googleapis.com/v1/projects/PROJECT_ID/locations/REGION/reasoningEngines/RESOURCE_ID:streamQuery?alt=sse
{ "class_method": "async_stream_query", "input": { "user_id": "...", "session_id": "...", "message": "..." } }
```

A stream request lasts at most 15 minutes. Errors can arrive as a final frame after HTTP 200.
Pricing: not found.

## 6. What this means for us

- Start with path 1 (`streamAssist` + data store filter). It is the least code and keeps
  Gemini Enterprise at the centre.
- Settle Q1 and Q3 on day one; both can sink path 1.
- Path 2 earns the "agentic design" marks and gives the agent live tools, at the cost of a
  Python agent and a world reachable from Google Cloud.

## Sources

- https://docs.cloud.google.com/gemini/enterprise/docs/get-answers-from-streamassist
- https://docs.cloud.google.com/gemini/enterprise/docs/reference/rest/v1/projects.locations.collections.engines.assistants/streamAssist
- https://docs.cloud.google.com/gemini/enterprise/docs/reference/rest/v1/projects.locations.collections.engines.sessions.assistAnswers
- https://docs.cloud.google.com/gemini/enterprise/docs/reference/rest/v1/DataStoreSpec
- https://docs.cloud.google.com/generative-ai-app-builder/docs/filter-search-metadata
- https://docs.cloud.google.com/gemini/enterprise/docs/licenses
- https://docs.cloud.google.com/gemini/enterprise/docs/editions.md.txt
- https://docs.cloud.google.com/gemini/enterprise/docs/quotas-and-pay-as-you-go-usage.md.txt
- https://docs.cloud.google.com/gemini/enterprise/docs/create-app
- https://docs.cloud.google.com/gemini/enterprise/docs/create-data-store
- https://docs.cloud.google.com/gemini/enterprise/docs/prepare-data
- https://docs.cloud.google.com/gemini/enterprise/docs/connectors/connect-cloud-storage.md.txt
- https://docs.cloud.google.com/gemini/enterprise/docs/identity.md.txt
- https://docs.cloud.google.com/gemini/enterprise/docs/register-and-manage-an-adk-agent
- https://docs.cloud.google.com/gemini/enterprise/docs/register-and-manage-an-a2a-agent.md.txt
- https://docs.cloud.google.com/gemini-enterprise-agent-platform/scale/runtime/use-an-adk-agent.md.txt
- https://adk.dev/ , https://adk.dev/grounding/grounding_with_search/ , https://adk.dev/tools/limitations/
