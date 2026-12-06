import { test } from "node:test";
import assert from "node:assert/strict";
import type { Content, FunctionCall } from "@google/genai";
import { checkProposal, investigate, pullRequestBody, type FixModel } from "../src/changes/fixer.ts";
import type { GitHub } from "../src/changes/github.ts";
import { parseGrafanaPayload } from "../src/intake/grafana.ts";
import { applyPayload } from "../src/intake/intake.ts";
import { IncidentStore } from "../src/intake/store.ts";
import { createPipeline, type Delivery } from "../src/pipeline.ts";
import { fixtureJson } from "./helpers.ts";

const FILES: Record<string, string> = {
  "shop/src/pricing.js": "export function total(items, rules) {\n  return items.reduce((t, i) => t + rules.find((r) => r.sku === i.sku).price * i.qty, 0);\n}\n",
  "shop/src/checkout-api.js": "import { total } from './pricing.js';\n",
  ".github/workflows/ci.yml": "on: push\n",
};

function fakeGitHub(log: string[]): GitHub {
  return {
    repository: "o/tinkercart",
    createIssue: async () => ({ number: 1, url: "u" }),
    head: async () => ({ branch: "main", sha: "base1" }),
    files: async () => Object.entries(FILES).map(([path, c]) => ({ path, size: c.length })),
    readFile: async (path) => FILES[path] ?? null,
    commitBranch: async (i) => (log.push(`commit ${i.branch} ${i.files.map((f) => f.path).join(",")}`), { sha: "c1" }),
    openPullRequest: async (i) => (log.push(`pr ${i.head} -> ${i.base} reviewers=${(i.reviewers ?? []).join(",")}`), { number: 5, url: "https://github.com/o/tinkercart/pull/5" }),
  };
}

/** A scripted model: each turn returns the next list of calls. */
function scripted(turns: FunctionCall[][]): FixModel & { seen: Content[][] } {
  let i = 0;
  const seen: Content[][] = [];
  return {
    seen,
    async turn(history) {
      seen.push(structuredClone(history));
      const calls = turns[i++] ?? [];
      return { content: { role: "model", parts: calls.map((c) => ({ functionCall: c })) }, calls };
    },
  };
}

const FIXED = "export function total(items, rules) {\n  return items.reduce((t, i) => t + (rules.find((r) => r.sku === i.sku)?.price ?? i.unitPrice) * i.qty, 0);\n}\n";

test("the agent reads the code, then a valid proposal ends the investigation", async () => {
  const model = scripted([
    [{ name: "list_files", args: { prefix: "shop/" } }],
    [{ name: "read_file", args: { path: "shop/src/pricing.js" } }],
    [{ name: "propose_fix", args: { title: "Fall back to unit price", diagnosis: "rules.find returns undefined for unknown SKUs", files: [{ path: "shop/src/pricing.js", content: FIXED }], risk: "low", rollback: "revert", verify: "error share under 1%" } }],
  ]);
  const out = await investigate({ github: fakeGitHub([]), model, request: "fix it", facts: ["errors at 30% [Signal 3]"] });
  assert.equal(out.kind, "proposal");
  assert.deepEqual(out.read, ["shop/src/pricing.js"]);
  const listing = model.seen[1]!.at(-1)!.parts![0]!.functionResponse!.response as { files: string[] };
  assert.ok(listing.files.includes("shop/src/pricing.js"));
});

test("proposals that break the limits are sent back, never accepted", () => {
  const existing = new Map(Object.entries(FILES).map(([p, c]) => [p, c.length]));
  const originals = new Map([["shop/src/pricing.js", FILES["shop/src/pricing.js"]!]]);
  const base = { title: "t", diagnosis: "d", risk: "r", rollback: "b", verify: "v" };
  assert.match(checkProposal({ ...base, files: [{ path: ".github/workflows/ci.yml", content: "x" }] }, existing, originals)!, /may not be changed/);
  assert.match(checkProposal({ ...base, files: [{ path: "shop/src/new.js", content: "x" }] }, existing, originals)!, /does not exist/);
  assert.match(checkProposal({ ...base, files: [{ path: "shop/src/checkout-api.js", content: "x" }] }, existing, originals)!, /read .* before changing/);
  assert.match(checkProposal({ ...base, files: [{ path: "shop/src/pricing.js", content: FILES["shop/src/pricing.js"]! }] }, existing, originals)!, /unchanged/);
  assert.match(checkProposal({ ...base, files: [1, 2, 3, 4].map(() => ({ path: "shop/src/pricing.js", content: FIXED })) }, existing, originals)!, /at most 3/);
  assert.equal(checkProposal({ ...base, files: [{ path: "shop/src/pricing.js", content: FIXED }] }, existing, originals), null);
});

test("a rejected proposal is explained to the model, and no_code_fix is a real outcome", async () => {
  const model = scripted([
    [{ name: "propose_fix", args: { title: "x", diagnosis: "d", files: [{ path: "shop/src/pricing.js", content: FIXED }], risk: "r", rollback: "b", verify: "v" } }],
    [{ name: "no_code_fix", args: { reason: "The error is injected by the fault simulator.", suggestion: "Roll back checkout-api to v41." } }],
  ]);
  const out = await investigate({ github: fakeGitHub([]), model, request: "fix it", facts: [] });
  assert.equal(out.kind, "none");
  assert.equal(out.kind === "none" && out.suggestion, "Roll back checkout-api to v41.");
  const rejection = model.seen[1]!.at(-1)!.parts![0]!.functionResponse!.response as { rejected: string };
  assert.match(rejection.rejected, /read shop\/src\/pricing\.js before changing it/);
});

test("the pipeline opens a pull request on a new branch with reviewers, and records it on the incident", async () => {
  const store = new IncidentStore(":memory:");
  const log: string[] = [];
  let n = 0;
  const delivery: Delivery = { post: async () => `m${++n}`, edit: async () => {}, postInThread: async () => {} };
  const model = scripted([
    [{ name: "read_file", args: { path: "shop/src/pricing.js" } }],
    [{ name: "propose_fix", args: { title: "Fall back to unit price", diagnosis: "unknown SKUs crash", files: [{ path: "shop/src/pricing.js", content: FIXED }], risk: "low", rollback: "Revert this PR", verify: "errors under 1%" } }],
  ]);
  const pipeline = createPipeline({
    store,
    prometheus: { queryRange: async () => [] } as never,
    delivery,
    log: () => {},
    changes: { github: fakeGitHub(log), fixer: { model, name: "test-model", reviewers: ["salo", "surya"] } },
  });
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json"))));
  const r = await pipeline.fixIncident("fix the errors", "asha");
  assert.equal(r.kind, "pr");
  assert.equal(r.kind === "pr" && r.url, "https://github.com/o/tinkercart/pull/5");
  assert.match(log[0]!, /^commit nova\/fix-incident-1-[a-z0-9]+ shop\/src\/pricing\.js$/);
  assert.match(log[1]!, /-> main reviewers=salo,surya$/);
  assert.equal(store.changeRequests(1)[0]!.status, "filed");
  assert.ok(store.turns(1).some((t) => /Pull request opened for review/.test(t.said)));
});

test("the pull request says a person merges it, and names what was read", () => {
  const body = pullRequestBody({
    proposal: { title: "t", diagnosis: "d", files: [{ path: "a.js", content: "" }], risk: "r", rollback: "b", verify: "v" },
    incident: { id: 4, alertname: "CheckoutErrorsHigh", service: "checkout-api" },
    facts: ["errors at 30% [Signal 3]"],
    read: ["a.js"],
    model: "gemini-test",
    requestedBy: "asha",
    request: "fix it",
  });
  assert.match(body, /Nova does not merge or deploy/);
  assert.match(body, /errors at 30% \[Signal 3\]/);
  assert.match(body, /read: `a\.js`/);
  assert.match(body, /Not tested by Nova/);
});
