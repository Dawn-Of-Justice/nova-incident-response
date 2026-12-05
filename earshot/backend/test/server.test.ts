import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createEarshotServer } from "../src/http/server.ts";
import type { IntakeResult } from "../src/intake/intake.ts";
import { sign } from "../src/intake/signature.ts";
import { IncidentStore } from "../src/intake/store.ts";
import { fixtureBytes, nowSeconds, TEST_SECRET } from "./helpers.ts";

let server: Server;
let url: string;
let store: IncidentStore;
const intakes: IntakeResult[] = [];

before(async () => {
  store = new IncidentStore(":memory:");
  server = createEarshotServer({
    config: { grafana: { secret: TEST_SECRET, signatureMode: "timestamp", maxSkewSeconds: 300 } },
    store,
    onIntake: (r) => {
      intakes.push(r);
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  store.close();
});

function post(body: Buffer, opts: { timestamp?: string; signature?: string } = {}) {
  const timestamp = opts.timestamp ?? nowSeconds();
  const signature = opts.signature ?? sign(body, TEST_SECRET, timestamp);
  return fetch(`${url}/hooks/grafana`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Grafana-Alerting-Timestamp": timestamp,
      "X-Grafana-Alerting-Signature": signature,
    },
    body,
  });
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

const firing = fixtureBytes("alert-firing.json");
const resolved = fixtureBytes("alert-resolved.json");

test("a signed firing payload opens an incident; a replay updates it; resolved closes it", async () => {
  const first = await post(firing);
  assert.equal(first.status, 202);
  assert.equal((await json(first)).action, "opened");

  const second = await post(firing);
  assert.equal(second.status, 202);
  assert.equal((await json(second)).action, "updated");

  const third = await post(resolved);
  assert.equal(third.status, 202);
  assert.equal((await json(third)).action, "resolved");

  assert.equal(store.list().length, 1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(
    intakes.map((i) => i.action),
    ["opened", "updated", "resolved"],
  );
});

test("a bad signature is rejected and nothing is stored", async () => {
  const before = store.list().length;
  const res = await post(firing, { signature: "00".repeat(32) });
  assert.equal(res.status, 401);
  assert.equal((await json(res)).reason, "mismatch");
  assert.equal(store.list().length, before);
});

test("an old timestamp is rejected", async () => {
  const timestamp = nowSeconds(-600);
  const res = await post(firing, { timestamp, signature: sign(firing, TEST_SECRET, timestamp) });
  assert.equal(res.status, 401);
  assert.equal((await json(res)).reason, "stale-timestamp");
});

test("a signed body that is not valid JSON is a 400", async () => {
  const res = await post(Buffer.from("{not json"));
  assert.equal(res.status, 400);
});

test("a body over 1 MB is a 413", async () => {
  const res = await post(Buffer.alloc(1024 * 1024 + 1, 0x20));
  assert.equal(res.status, 413);
});

test("health check and unknown routes", async () => {
  assert.equal((await fetch(`${url}/healthz`)).status, 200);
  assert.equal((await fetch(`${url}/nope`)).status, 404);
  assert.equal((await fetch(`${url}/hooks/grafana`)).status, 404);
});
