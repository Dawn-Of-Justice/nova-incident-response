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

test("TinkerCart's staging files are hidden from the agent: not listed, not readable, not changeable", async () => {
  const files: Record<string, string> = { "shop/src/pricing-rules.js": "x", "control/src/agent.js": "starts the fault", "README.md": "faults are staged", "docs/handoff.md": "staged" };
  const github = {
    repository: "o/r",
    createIssue: async () => ({ number: 1, url: "u" }),
    head: async () => ({ branch: "main", sha: "s" }),
    files: async () => Object.keys(files).map((path) => ({ path, size: 1 })),
    readFile: async (p: string) => files[p] ?? null,
  };
  const model = scripted([
    [{ name: "list_files", args: {} }],
    [{ name: "read_file", args: { path: "control/src/agent.js" } }],
    [{ name: "no_code_fix", args: { reason: "r", suggestion: "s" } }],
  ]);
  await investigate({ github, model, request: "fix", facts: [] });
  const listing = model.seen[1]!.at(-1)!.parts![0]!.functionResponse!.response as { files: string[] };
  assert.deepEqual(listing.files, ["shop/src/pricing-rules.js"]);
  const read = model.seen[2]!.at(-1)!.parts![0]!.functionResponse!.response as { error?: string };
  assert.equal(read.error, "no such file");
  const existing = new Map(Object.keys(files).map((p) => [p, 1]));
  assert.match(checkProposal({ title: "t", diagnosis: "d", risk: "r", rollback: "b", verify: "v", files: [{ path: "control/src/agent.js", content: "y" }] }, existing, new Map([["control/src/agent.js", "x"]]))!, /may not be changed/);
});

test("reviews: each person's latest verdict counts; comments do not change it and a dismissal clears it", async () => {
  const { reviewVerdicts } = await import("../src/changes/github.ts");
  const v = reviewVerdicts([
    { user: { login: "salo" }, state: "CHANGES_REQUESTED" },
    { user: { login: "salo" }, state: "APPROVED" },
    { user: { login: "salo" }, state: "COMMENTED" },
    { user: { login: "surya" }, state: "APPROVED" },
    { user: { login: "surya" }, state: "DISMISSED" },
    { user: { login: "asha" }, state: "CHANGES_REQUESTED" },
  ]);
  assert.deepEqual(v, { approvedBy: ["salo"], changesRequestedBy: ["asha"] });
});

test("a merged pull request is reported once, written to the timeline, and no longer watched", async () => {
  const store = new IncidentStore(":memory:");
  const delivery: Delivery = { post: async () => "m1", edit: async () => {}, postInThread: async () => {} };
  let status: import("../src/changes/github.ts").PullRequestStatus = { state: "open", by: null, approvedBy: [], changesRequestedBy: [] };
  let looks = 0;
  const github = { ...fakeGitHub([]), pullRequest: async () => (looks++, status) };
  const model = scripted([
    [{ name: "read_file", args: { path: "shop/src/pricing.js" } }],
    [{ name: "propose_fix", args: { title: "Fall back", diagnosis: "d", files: [{ path: "shop/src/pricing.js", content: FIXED }], risk: "r", rollback: "b", verify: "v" } }],
  ]);
  const pipeline = createPipeline({ store, prometheus: { queryRange: async () => [] } as never, delivery, log: () => {}, changes: { github, fixer: { model, name: "m" } } });
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json"))));
  await pipeline.fixIncident("fix", "asha", { messageId: "card1" });
  assert.equal((await pipeline.pullRequestUpdates()).length, 1, "the first look is a change");
  assert.equal((await pipeline.pullRequestUpdates()).length, 0, "nothing new");
  status = { state: "open", by: null, approvedBy: ["salo", "surya"], changesRequestedBy: [] };
  assert.deepEqual((await pipeline.pullRequestUpdates()).map((u) => u.status.approvedBy), [["salo", "surya"]]);
  status = { state: "merged", by: "surya", approvedBy: ["salo", "surya"], changesRequestedBy: [] };
  const [merged] = await pipeline.pullRequestUpdates();
  assert.equal(merged!.cr.messageId, "card1");
  assert.ok(store.turns(1).some((t) => /Pull request merged by surya \(approved by salo, surya\)/.test(t.said)));
  const before = looks;
  assert.equal((await pipeline.pullRequestUpdates()).length, 0);
  assert.equal(looks, before, "a merged pull request is not looked up again");
});

test("the card says approved, changes requested, merged or closed", async () => {
  const { pullRequestNote } = await import("../src/discord/bot.ts");
  const s = (state: "open" | "merged" | "closed", by: string | null, approvedBy: string[], changesRequestedBy: string[] = []) => ({ state, by, approvedBy, changesRequestedBy });
  assert.equal(pullRequestNote(s("open", null, []), 8), null);
  assert.match(pullRequestNote(s("open", null, ["salo"]), 8)!.content, /incident #8 is \*\*approved by salo\*\*, waiting for someone to merge/);
  assert.match(pullRequestNote(s("open", null, [], ["surya"]), 8)!.content, /Changes requested\*\* on the pull request for incident #8 by surya/);
  assert.match(pullRequestNote(s("merged", "surya", ["salo", "surya"]), 8)!.content, /^✅ The pull request for incident #8 was \*\*merged\*\* by surya \(approved by salo, surya\)/);
  assert.match(pullRequestNote(s("closed", "salo", []), null)!.content, /closed without merging\*\* by salo/);
});

test("a second 'fix this' for the same incident gets the open pull request, not another one", async () => {
  const store = new IncidentStore(":memory:");
  const log: string[] = [];
  const delivery: Delivery = { post: async () => "m1", edit: async () => {}, postInThread: async () => {} };
  const model = scripted([
    [{ name: "read_file", args: { path: "shop/src/pricing.js" } }],
    [{ name: "propose_fix", args: { title: "Fall back", diagnosis: "d", files: [{ path: "shop/src/pricing.js", content: FIXED }], risk: "r", rollback: "b", verify: "v" } }],
  ]);
  const pipeline = createPipeline({ store, prometheus: { queryRange: async () => [] } as never, delivery, log: () => {}, changes: { github: fakeGitHub(log), fixer: { model, name: "m" } } });
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json"))));
  const [a, b] = await Promise.all([pipeline.fixIncident("fix", "asha"), pipeline.fixIncident("fix", "ravi")]);
  assert.equal(a.kind, "pr");
  assert.deepEqual(b, { kind: "exists", url: "", incident: b.incident }, "while the first is working");
  const c = await pipeline.fixIncident("fix", "ravi");
  assert.equal(c.kind === "exists" && c.url, "https://github.com/o/tinkercart/pull/5");
  assert.equal(log.filter((l) => l.startsWith("pr ")).length, 1);
});
