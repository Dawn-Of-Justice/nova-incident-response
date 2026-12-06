import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "node:crypto";
import type { Briefing } from "../src/agent/briefing.ts";
import { draftChangeRequest, incidentFacts, issueBody } from "../src/changes/cr.ts";
import { createGitHubApp, type GitHub } from "../src/changes/github.ts";
import { WANTS_CR } from "../src/discord/bot.ts";
import { parseGrafanaPayload } from "../src/intake/grafana.ts";
import { applyPayload } from "../src/intake/intake.ts";
import { IncidentStore } from "../src/intake/store.ts";
import { createPipeline, type Delivery } from "../src/pipeline.ts";
import { fixtureJson } from "./helpers.ts";

const BRIEFING: Briefing = {
  kind: "full",
  sections: {
    "What is happening": ["Checkout p95 above 2 s, firing since 11:45 UTC. [Alert]", "Checkout error share rose to 30% at 11:44 UTC. [Signal 3]"],
    "Seen before?": ["A bad release caused the same errors in August. [inc-2026-014]"],
  },
  stillOpen: [],
  sources: [],
};

test("the facts a CR may use come from the briefing, each with its source tag", () => {
  const facts = incidentFacts(BRIEFING);
  assert.deepEqual(facts.map((f) => f.source), ["[Alert]", "[Signal 3]", "[inc-2026-014]"]);
  assert.equal(facts[1]!.text, "Checkout error share rose to 30% at 11:44 UTC.");
});

test("a model draft keeps only reasons that point at a real fact; a broken answer falls back to the template", async () => {
  const facts = incidentFacts(BRIEFING);
  const model = {
    generate: async () =>
      JSON.stringify({
        title: "Roll back checkout-api to v41",
        change: "Roll back checkout-api from v42 to v41.",
        why: [{ fact: 2, text: "Errors rose to 30% right after the release." }, { fact: 9, text: "Invented fact." }],
        risk: "Orders in flight may fail once.",
        rollback: "Redeploy v42.",
        verify: "Error share back under 1%.",
      }),
  };
  const d = await draftChangeRequest({ request: "roll back checkout-api", incident: null, facts, model });
  assert.equal(d.drafter, "model");
  assert.deepEqual(d.why, [{ text: "Errors rose to 30% right after the release.", source: "[Signal 3]" }], "the reason citing fact 9 (not given) is dropped");

  const broken = await draftChangeRequest({ request: "roll back checkout-api", incident: null, facts, model: { generate: async () => "not json" } });
  assert.equal(broken.drafter, "template");
  assert.equal(broken.title, "CR: roll back checkout-api");
  assert.equal(broken.why.length, 3);
});

function setup(github?: GitHub) {
  const store = new IncidentStore(":memory:");
  let n = 0;
  const delivery: Delivery = { post: async () => `m${++n}`, edit: async () => {}, postInThread: async () => {} };
  const pipeline = createPipeline({ store, prometheus: { queryRange: async () => [] } as never, delivery, log: () => {}, changes: { ...(github ? { github } : {}) } });
  return { store, pipeline };
}

test("a CR needs a second on-call engineer; once approved it is filed on GitHub, and cannot be decided twice", async () => {
  const filed: { title: string; body: string; labels?: string[] }[] = [];
  const github: GitHub = { repository: "o/tinkercart", createIssue: async (i) => (filed.push(i), { number: 7, url: "https://github.com/o/tinkercart/issues/7" }) };
  const { store, pipeline } = setup(github);
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json"))));

  const { cr, incident } = await pipeline.raiseChange("roll back checkout-api to v41", "asha");
  assert.equal(cr.status, "pending");
  assert.equal(cr.incidentId, incident!.id);

  const self = await pipeline.decideChange(cr.id, "asha", "approve");
  assert.equal(self.ok, false);
  assert.match(!self.ok ? self.reason : "", /second on-call engineer/);
  assert.equal(filed.length, 0);

  const ok = await pipeline.decideChange(cr.id, "ravi", "approve", { records: (id) => `https://links.example/docs/${id}` });
  assert.ok(ok.ok);
  assert.equal(ok.ok && ok.cr.status, "filed");
  assert.equal(ok.ok && ok.cr.issueUrl, "https://github.com/o/tinkercart/issues/7");
  assert.match(filed[0]!.title, /^CR-1: /);
  assert.deepEqual(filed[0]!.labels, ["change-request", `incident-${incident!.id}`]);
  assert.match(filed[0]!.body, /approved by <discord:ravi>/);

  const again = await pipeline.decideChange(cr.id, "meera", "reject");
  assert.equal(again.ok, false, "already decided");
  assert.ok(store.turns(incident!.id).some((t) => /CR-1 approved and filed/.test(t.said)), "the decision is in the incident's record");
});

test("a rejected CR is never filed; a GitHub failure leaves it marked for filing by hand", async () => {
  const { store, pipeline } = setup({ repository: "o/r", createIssue: async () => { throw new Error("GitHub issue: 503"); } });
  await pipeline.onIntake(applyPayload(store, parseGrafanaPayload(fixtureJson("alert-firing.json"))));
  const a = (await pipeline.raiseChange("restart the workers", "asha")).cr;
  const rejected = await pipeline.decideChange(a.id, "ravi", "reject");
  assert.equal(rejected.ok && rejected.cr.status, "rejected");
  const b = (await pipeline.raiseChange("lower worker concurrency", "asha")).cr;
  const failed = await pipeline.decideChange(b.id, "ravi", "approve");
  assert.equal(failed.ok && failed.cr.status, "failed");
});

test("the GitHub App signs a JWT, caches the installation token, and files the issue", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const calls: string[] = [];
  let t = Date.parse("2026-12-06T12:00:00Z");
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url}`);
    const auth = String((init.headers as Record<string, string>).authorization);
    if (url.endsWith("/access_tokens")) {
      const jwt = auth.replace("Bearer ", "");
      const [h, p, sig] = jwt.split(".");
      assert.ok(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(sig!, "base64url")), "signed with the app key");
      assert.equal(JSON.parse(Buffer.from(p!, "base64url").toString()).iss, "123");
      return new Response(JSON.stringify({ token: "ghs_x", expires_at: new Date(t + 3600_000).toISOString() }), { status: 201 });
    }
    assert.equal(auth, "token ghs_x");
    return new Response(JSON.stringify({ number: 3, html_url: "https://github.com/o/r/issues/3" }), { status: 201 });
  }) as typeof globalThis.fetch;
  const gh = createGitHubApp({ appId: "123", installationId: "9", privateKey: pem, repository: "o/r", fetch, now: () => t });
  assert.deepEqual(await gh.createIssue({ title: "x", body: "y" }), { number: 3, url: "https://github.com/o/r/issues/3" });
  t += 10 * 60_000;
  await gh.createIssue({ title: "x2", body: "y2" });
  assert.equal(calls.filter((c) => c.endsWith("/access_tokens")).length, 1, "one token for both issues");
});

test("typed change requests are recognised, and the request is what follows", () => {
  for (const t of ["raise a CR to roll back checkout-api", "open a change request for lowering worker concurrency", "can you draft a CR: restart workers"]) assert.ok(WANTS_CR.test(t), t);
  assert.equal("raise a CR to roll back checkout-api to v41".replace(WANTS_CR, "").trim(), "roll back checkout-api to v41");
  assert.ok(!WANTS_CR.test("what is the CPU on checkout?"));
  assert.ok(!WANTS_CR.test("did the deploy change anything?"));
});

test("the issue body cites each reason's record and says Nova does not make changes", () => {
  const body = issueBody(
    { id: 4, incidentId: 2, requestedBy: "asha", request: "roll back", status: "approved", decidedBy: "ravi", decidedAt: "2026-12-06T12:00:00Z", issueUrl: null, messageId: null, prState: null, createdAt: "", draft: { title: "Roll back", change: "Roll back.", why: [{ text: "Seen in August.", source: "[inc-2026-014]" }], risk: "r", rollback: "b", verify: "v", drafter: "model" } },
    null,
    { records: (id) => `https://links.example/docs/${id}` },
  );
  assert.match(body, /Seen in August\. \[\[inc-2026-014\]\]\(https:\/\/links\.example\/docs\/inc-2026-014\)/);
  assert.match(body, /Nova does not make changes/);
});
