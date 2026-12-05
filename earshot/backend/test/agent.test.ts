import { test } from "node:test";
import assert from "node:assert/strict";
import { buildQuery, createAgent, parseLines, verify, withRecords } from "../src/agent/agent.ts";
import type { Briefing } from "../src/agent/briefing.ts";
import { parseMetadata, type CorpusIndex } from "../src/agent/corpus.ts";
import { parseAssist } from "../src/agent/enterprise.ts";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The corpus as Person A loads it: the shared sample plus the two incidents her corpus adds.
const sample = readFileSync(fileURLToPath(new URL("../../../fixtures/metadata.sample.jsonl", import.meta.url)), "utf8");
const index: CorpusIndex = parseMetadata(
  sample +
    '\n{"id":"inc-2026-019","structData":{"doc_type":"incident","service":"payments-gateway","title":"Checkout timeouts during payment provider slowdown; worker restart made it worse","date":"2026-10-03","status":"resolved","url":"https://wiki.tinkercart.example/incidents/inc-2026-019"}}' +
    '\n{"id":"inc-2026-011","structData":{"doc_type":"incident","service":"orders-db","title":"Checkout timeouts from database connection pool exhaustion","date":"2026-06-02","status":"resolved","url":"u"}}',
);

const ANSWER = `SEEN_BEFORE: Checkout timeouts from stalled order workers on 2026-08-14, same queue growth and workers at zero. [inc-2026-014]
WHAT_HELPED: Restarting the order workers restored service; the current runbook allows that only after checking payments latency. [inc-2026-014] [rb-checkout-timeouts-v3]
FIRST_CHECK: Check queue depth and worker throughput, then payments p95 before any restart. [rb-checkout-timeouts-v3]
CONFLICT: In inc-2026-019 a restart during a payments slowdown made it worse; v2 allowed restarting first, v3 forbids it. [inc-2026-019] [rb-checkout-timeouts-v2]
STILL_OPEN: Why the workers stopped is not established.`;

test("the corpus index reads metadata.jsonl as Person A writes it", () => {
  const v3 = index.get("rb-checkout-timeouts-v3")!;
  assert.equal(v3.docType, "runbook");
  assert.equal(v3.status, "current");
  assert.equal(v3.runbookId, "rb-checkout-timeouts");
  assert.equal(index.get("rb-checkout-timeouts-v2")!.status, "superseded");
  assert.equal(index.get("inc-2026-014")!.docType, "incident");
});

test("the five lines are read even with markdown, numbering and wrapped lines", () => {
  const lines = parseLines(`**SEEN_BEFORE:** first part
continued here [inc-2026-014]
2. FIRST_CHECK - check the queue [rb-checkout-timeouts-v3]
CONFLICT: none`);
  assert.equal(lines.SEEN_BEFORE, "first part continued here [inc-2026-014]");
  assert.equal(lines.FIRST_CHECK, "check the queue [rb-checkout-timeouts-v3]");
  assert.equal(lines.CONFLICT, "none");
});

test("a good answer becomes a briefing with every line cited and the conflict flagged", () => {
  const v = verify(parseLines(ANSWER), index, "rb-checkout-timeouts");
  assert.deepEqual(v.dropped, []);
  assert.match(v.sections["Seen before?"]![0]!, /\[inc-2026-014\]$/);
  assert.match(v.sections["What helped then"]![0]!, /\[inc-2026-014\] \[rb-checkout-timeouts-v3\]$/);
  assert.match(v.sections["What helped then"]![1]!, /^Conflict: In inc-2026-019 .*\[inc-2026-019\] \[rb-checkout-timeouts-v2\]$/);
  assert.equal(v.sections["First check now"]![0], "Check queue depth and worker throughput, then payments p95 before any restart. [rb-checkout-timeouts-v3]");
  assert.deepEqual(v.stillOpen, ["Why the workers stopped is not established."]);
  assert.deepEqual(v.cited.map((d) => d.id).sort(), ["inc-2026-014", "inc-2026-019", "rb-checkout-timeouts-v2", "rb-checkout-timeouts-v3"]);
});

test("an id that is not in the corpus is dropped, and a line left unsourced moves to Still open", () => {
  const v = verify(parseLines("SEEN_BEFORE: A big outage last year. [inc-2025-999]\nWHAT_HELPED: Turning it off and on."), index);
  assert.deepEqual(v.dropped, ["inc-2025-999"]);
  assert.equal(v.sections["Seen before?"], undefined);
  assert.match(v.stillOpen[0]!, /^Not confirmed by a cited record: A big outage last year\.$/);
});

test("a first check from a superseded runbook only is never shown as the thing to do", () => {
  const v = verify(parseLines("FIRST_CHECK: Restart the order workers. [rb-checkout-timeouts-v2]"), index, "rb-checkout-timeouts");
  assert.equal(v.sections["First check now"], undefined);
  assert.match(v.stillOpen[0]!, /superseded runbook version, so it is not shown/);
});

test("uncited lines are attributed only where the question makes the source certain", () => {
  const v = verify(
    parseLines(`SEEN_BEFORE: inc-2026-014, stalled workers, 2026-08-14.
WHAT_HELPED: Restarting workers; the current runbook allows it only after checks.
FIRST_CHECK: Check queue depth and worker throughput.`),
    index,
    "rb-checkout-timeouts",
  );
  assert.match(v.sections["What helped then"]![0]!, /\[inc-2026-014\] \[rb-checkout-timeouts-v3\]$/, "about the incident named before, and the runbook it mentions");
  assert.match(v.sections["First check now"]![0]!, /\[rb-checkout-timeouts-v3\]$/, "the alert's own current runbook");
});

test("nothing similar in the records: said plainly, and the cause stays open (novel-disk-full)", () => {
  const v = verify(parseLines("SEEN_BEFORE: none found\nWHAT_HELPED: none\nFIRST_CHECK: none\nCONFLICT: none\nSTILL_OPEN: Everything about disk usage."), index);
  assert.deepEqual(v.sections, {});
  assert.deepEqual(v.stillOpen, ["No similar past incident was found in TinkerCart's records.", "Everything about disk usage."]);
});

test("the full briefing keeps the evidence, replaces 'not consulted', and links each cited record", () => {
  const base: Briefing = {
    kind: "evidence-only",
    consulting: true,
    sections: { "What is happening": ["Alert. [Alert]"] },
    stillOpen: ["Past incidents and the current runbook were not consulted: the corpus search is not connected yet.", "The cause is not established."],
    sources: [{ tag: "[Alert]", title: "Grafana alert rule" }],
  };
  const full = withRecords(base, verify(parseLines(ANSWER), index, "rb-checkout-timeouts"));
  assert.equal(full.kind, "full");
  assert.equal(full.consulting, undefined);
  assert.deepEqual(full.sections["What is happening"], ["Alert. [Alert]"]);
  assert.deepEqual(full.stillOpen, ["Why the workers stopped is not established.", "The cause is not established."]);
  assert.deepEqual(full.sources.find((s) => s.tag === "[rb-checkout-timeouts-v3]"), {
    tag: "[rb-checkout-timeouts-v3]",
    title: "Runbook: checkout timeouts (v3)",
    url: "https://wiki.tinkercart.example/runbooks/rb-checkout-timeouts?v=3",
  });
});

test("the query gives the live facts without Earshot's own tags, and asks for cited lines", () => {
  const q = buildQuery(
    {
      alert: { short: "CheckoutTimeoutsHigh on checkout-api: p95 above 2s. [Alert]" },
      signals: [
        { text: "Jobs processed fell to zero.", tag: "[Signal 1]", summary: { status: "changed" } },
        { text: "No data for payments.", tag: "[Signal 2]", summary: { status: "no-data" } },
      ],
    } as never,
    "rb-checkout-timeouts",
  );
  assert.match(q, /- CheckoutTimeoutsHigh on checkout-api: p95 above 2s\.\n- Jobs processed fell to zero\./);
  assert.doesNotMatch(q, /\[Alert\]|\[Signal|No data for payments/);
  assert.match(q, /The alert's runbook is rb-checkout-timeouts/);
  for (const label of ["SEEN_BEFORE:", "WHAT_HELPED:", "FIRST_CHECK:", "CONFLICT:", "STILL_OPEN:"]) assert.ok(q.includes(label), label);
});

test("a streamAssist response is read: answer text without thoughts, references, session", () => {
  const body = JSON.stringify([
    { answer: { state: "IN_PROGRESS", replies: [{ groundedContent: { content: { text: "thinking…", thought: true } } }] } },
    { answer: { state: "IN_PROGRESS", replies: [{ groundedContent: { content: { text: "SEEN_BEFORE: x " } } }] } },
    {
      answer: {
        state: "SUCCEEDED",
        replies: [{ groundedContent: { content: { text: "[inc-2026-014]" }, textGroundingMetadata: { references: [{ documentMetadata: { document: "projects/1/x/documents/inc-2026-014", title: "T", uri: "u" } }] } } }],
      },
      sessionInfo: { session: "projects/1/sessions/9" },
    },
  ]);
  assert.deepEqual(parseAssist(body), {
    text: "SEEN_BEFORE: x [inc-2026-014]",
    references: [{ documentId: "inc-2026-014", title: "T", uri: "u" }],
    session: "projects/1/sessions/9",
    state: "SUCCEEDED",
  });
});

test("the agent asks once, verifies against the corpus, and returns the session", async () => {
  const asked: string[] = [];
  const agent = createAgent({
    enterprise: { assist: async (q) => (asked.push(q), { text: ANSWER, references: [], session: "s1", state: "SUCCEEDED" }) },
    corpus: { index: async () => index },
    log: () => {},
  });
  const base: Briefing = { kind: "evidence-only", sections: { "What is happening": ["x [Alert]"] }, stillOpen: [], sources: [] };
  const evidence = { alert: { short: "a [Alert]" }, signals: [] } as never;
  const { briefing, session } = await agent.consult(evidence, base, "rb-checkout-timeouts");
  assert.equal(asked.length, 1);
  assert.equal(session, "s1");
  assert.equal(briefing.kind, "full");
  assert.ok(briefing.sections["First check now"]);
});
