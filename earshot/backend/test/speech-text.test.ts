import { test } from "node:test";
import assert from "node:assert/strict";
import { forVoice } from "../src/voice/audio.ts";
import { TEXT_NAME, WANTS_LINKS } from "../src/discord/bot.ts";

const NOW = Date.parse("2026-12-05T21:45:00Z") / 1000;

test("the facts Nova is given are fit to say: no links, ids, markdown, dashes or UTC clock times", () => {
  const said = forVoice(
    [
      "**About incident #3**, CheckoutTimeoutsHigh on checkout-api, firing since 21:40 UTC.",
      "• **First check now** Check queue depth, then payments-gateway p95 before any restart. [rb-checkout-timeouts-v3]",
      "• Jobs processed by order-workers fell from 41 jobs/s to 0 at 21:38 UTC. [Signal 1]",
      "• Checkout p95 latency is 2.4 s since <t:1796507700:t>. [Signal 6]",
      "Grafana: https://grafana.example/alerting/abc?x=1",
    ].join("\n"),
    NOW,
  );
  assert.match(said, /^About incident 3, checkout timeouts on checkout A P I, firing for 5 minutes\./);
  assert.match(said, /payments gateway p ninety-five/);
  assert.match(said, /order workers fell from 41 jobs per second to 0 7 minutes ago\. \[Signal 1\]/, "source tags stay; Nova does not read them");
  assert.match(said, /2\.4 seconds/);
  for (const bad of ["UTC", "http", "rb-", "**", "<t:", "Grafana:", "#3"]) assert.ok(!said.includes(bad), `no ${bad}`);
});

test("a typed message reaches Nova by name, and link requests are recognised", () => {
  for (const t of ["Nova, what's happening?", "hey nova status", "Earshot: is it the workers?", "nova"]) assert.ok(TEXT_NAME.test(t), t);
  for (const t of ["supernova is down", "the nova cluster", "what did nova say?"]) assert.ok(!TEXT_NAME.test(t), t);
  assert.equal("Nova, what's the grafana link?".replace(TEXT_NAME, ""), "what's the grafana link?");
  for (const t of ["send me the links", "dashboard?", "grafana url please"]) assert.ok(WANTS_LINKS.test(t), t);
  assert.ok(!WANTS_LINKS.test("is it the workers?"));
});
