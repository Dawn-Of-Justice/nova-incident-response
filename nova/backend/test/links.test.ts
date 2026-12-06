import { test } from "node:test";
import assert from "node:assert/strict";
import { linkSettingsFrom, publicUrl } from "../src/links.ts";

const BASE = "https://nova-links.example.run.app";

test("records' wiki links become the public link service's /docs pages", () => {
  const s = { base: BASE };
  assert.equal(publicUrl("https://wiki.tinkercart.example/incidents/inc-2026-014", s), `${BASE}/docs/inc-2026-014`);
  assert.equal(publicUrl("https://wiki.tinkercart.example/runbooks/rb-checkout-timeouts?v=3", s), `${BASE}/docs/rb-checkout-timeouts-v3`);
  assert.equal(publicUrl("https://wiki.tinkercart.example/ownership", s), `${BASE}/docs/own-services`);
});

test("Grafana's private links are dropped until a public dashboard exists, then point to it with the time range", () => {
  const dash = "http://localhost:3000/d/shop-overview?from=1796487760000&orgId=1&to=1796491370010";
  assert.equal(publicUrl(dash, { base: BASE }), null, "no broken link");
  assert.equal(
    publicUrl(dash, { base: BASE, grafanaPublicDashboard: "abc123" }),
    `${BASE}/public-dashboards/abc123?from=1796487760000&to=1796491370010`,
  );
  assert.equal(publicUrl("http://localhost:3000/alerting/grafana/x/view?orgId=1", { base: BASE, grafanaPublicDashboard: "abc123" }), `${BASE}/public-dashboards/abc123`);
});

test("without the link service, links are shown as they come; others are never touched", () => {
  assert.equal(publicUrl("http://localhost:3000/d/x", {}), "http://localhost:3000/d/x");
  assert.equal(publicUrl("https://discord.com/channels/1/2/3", { base: BASE }), "https://discord.com/channels/1/2/3");
  assert.equal(publicUrl(undefined, { base: BASE }), null);
  assert.deepEqual(linkSettingsFrom({ LINKS_BASE_URL: `${BASE}/`, GRAFANA_PUBLIC_DASHBOARD: " t " }), { base: BASE, grafanaPublicDashboard: "t" });
});

test("any other private-network link is dropped (Prometheus on 10.160.0.2), public ones kept", () => {
  const s = { base: BASE };
  assert.equal(publicUrl("http://10.160.0.2:9090/", s), null);
  assert.equal(publicUrl("http://192.168.1.5/x", s), null);
  assert.equal(publicUrl("http://metadata.google.internal/x", s), null);
  assert.equal(publicUrl("https://grafana.com/docs", s), "https://grafana.com/docs");
});
