import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveSecrets } from "../src/secrets.ts";

function fakeSecretManager(secrets: Record<string, string>) {
  const calls: string[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(String(url));
    assert.equal((init?.headers as Record<string, string>).authorization, "Bearer t0ken");
    const name = /secrets\/([^/]+)\/versions/.exec(String(url))![1]!;
    if (!(name in secrets)) return new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404 });
    return new Response(JSON.stringify({ payload: { data: Buffer.from(secrets[name]!).toString("base64") } }));
  }) as typeof globalThis.fetch;
  return { fetch, calls, token: async () => "t0ken" };
}

test("sm:// values are replaced by the secret; plain values are left alone", async () => {
  const sm = fakeSecretManager({ "earshot-discord-bot-token": "abc.def\n" });
  const env: NodeJS.ProcessEnv = { GCP_PROJECT_ID: "p1", DISCORD_BOT_TOKEN: "sm://earshot-discord-bot-token", PORT: "3001" };
  const resolved = await resolveSecrets(env, sm);
  assert.deepEqual(resolved, ["DISCORD_BOT_TOKEN"]);
  assert.equal(env.DISCORD_BOT_TOKEN, "abc.def", "trailing newline from `gcloud secrets` is trimmed");
  assert.equal(env.PORT, "3001");
  assert.equal(sm.calls[0], "https://secretmanager.googleapis.com/v1/projects/p1/secrets/earshot-discord-bot-token/versions/latest:access");
});

test("nothing to resolve means no call to Google at all", async () => {
  const sm = fakeSecretManager({});
  assert.deepEqual(await resolveSecrets({ PORT: "1" }, sm), []);
  assert.equal(sm.calls.length, 0);
});

test("a missing secret stops start-up with a clear message", async () => {
  const sm = fakeSecretManager({});
  await assert.rejects(
    resolveSecrets({ GCP_PROJECT_ID: "p1", GRAFANA_WEBHOOK_SECRET: "sm://nope" }, sm),
    /GRAFANA_WEBHOOK_SECRET: could not read secret "nope" \(404 not found\)/,
  );
});

test("a secret reference needs the project, and a sane name", async () => {
  const sm = fakeSecretManager({});
  await assert.rejects(resolveSecrets({ X: "sm://a" }, sm), /GCP_PROJECT_ID/);
  await assert.rejects(resolveSecrets({ GCP_PROJECT_ID: "p", X: "sm://../etc" }, sm), /not a Secret Manager secret name/);
});
