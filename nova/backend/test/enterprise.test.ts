import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRequestBody, createEnterprise, type EnterpriseSettings } from "../src/agent/enterprise.ts";

const base: EnterpriseSettings = {
  projectId: "p",
  projectNumber: "123",
  location: "global",
  appId: "app",
  dataStoreId: "ds",
  model: "gemini-2.5-flash",
};

test("path 1 (no agent id): the request is exactly what it always was", () => {
  assert.deepEqual(buildRequestBody(base, "q", "sess"), {
    query: { text: "q" },
    session: "sess",
    userMetadata: { timeZone: "Asia/Kolkata", preferredLanguageCode: "en" },
    toolsSpec: { vertexAiSearchSpec: { dataStoreSpecs: [{ dataStore: "projects/123/locations/global/collections/default_collection/dataStores/ds" }] } },
    generationSpec: { modelId: "gemini-2.5-flash" },
  });
  // Key order matters for byte-identical JSON.
  assert.deepEqual(Object.keys(buildRequestBody(base, "q")), ["query", "userMetadata", "toolsSpec", "generationSpec"]);
});

test("path 2: agentsSpec selects the registered agent, with no toolsSpec or generationSpec", () => {
  const body = buildRequestBody({ ...base, agentId: "15492003793394502655" }, "q", null);
  assert.deepEqual(body.agentsSpec, { agentSpecs: [{ agentId: "15492003793394502655" }] });
  assert.equal(body.toolsSpec, undefined);
  assert.equal(body.generationSpec, undefined);
  assert.equal(body.session, undefined);
});

test("the client sends the path 2 body over the wire", async () => {
  let sent = "";
  const ent = createEnterprise({ ...base, agentId: "42" }, {
    token: async () => "t",
    fetch: (async (_u: unknown, init: { body: string }) => {
      sent = init.body;
      return new Response(JSON.stringify([{ answer: { state: "SUCCEEDED", replies: [{ groundedContent: { content: { text: "SEEN_BEFORE: none found" } } }] } }]));
    }) as unknown as typeof fetch,
  });
  await ent.assist("hello");
  assert.deepEqual(JSON.parse(sent).agentsSpec, { agentSpecs: [{ agentId: "42" }] });
});
