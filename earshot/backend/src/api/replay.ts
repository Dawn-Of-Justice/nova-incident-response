// The dashboard's "replay test alert" (brief B6).
//
// It builds a payload from fixtures/alert-firing.json (or alert-resolved.json), signs it with
// the configured webhook secret the way Grafana does, and POSTs it to Earshot's own webhook
// listener. So it takes the real path: signature check, intake, store, briefing, Discord.
// The client chooses only "firing" or "resolved", never the body.
//
// It is a TEST, and a visible one: the fixture carries the real rule's groupKey and
// fingerprint, which would overwrite a real incident's alert row, or leave a firing incident
// that turns the next real page into an "update" with no briefing. So the replay uses its own
// groupKey and fingerprint, and "[TEST]" in the alert name and summary, which is what Discord
// shows. `service` and `runbook_id` are left alone so the evidence still works. A replay
// posts a real message in the incident channel; the "resolve" replay closes it again.

import { readFileSync } from "node:fs";
import type { SignatureMode } from "../config.ts";
import { sign, SIGNATURE_HEADER, TIMESTAMP_HEADER } from "../intake/signature.ts";
import type { Incident } from "../intake/store.ts";

export const TEST_GROUP_SUFFIX = ":earshot-dashboard-test";
export const TEST_ALERT_PREFIX = "[TEST] ";
export const TEST_FINGERPRINT = "0e5750e5750e5750"; // hex like a Grafana fingerprint, but nobody else's

export type ReplayKind = "firing" | "resolved";

export function isTestIncident(incident: Pick<Incident, "groupKey">): boolean {
  return incident.groupKey.endsWith(TEST_GROUP_SUFFIX);
}

type Json = Record<string, unknown>;

const FIXTURE_FILE: Record<ReplayKind, string> = { firing: "alert-firing.json", resolved: "alert-resolved.json" };

/** The fixture with fresh timestamps (like send-fixture --now) and the test markers. */
export function buildTestPayload(fixture: Json, kind: ReplayKind, now: Date): Json {
  const payload = structuredClone(fixture) as Json;
  const iso = now.toISOString();
  const mark = (labels: unknown): void => {
    const map = labels as Record<string, string> | undefined;
    if (map && typeof map.alertname === "string" && !map.alertname.startsWith(TEST_ALERT_PREFIX)) {
      map.alertname = TEST_ALERT_PREFIX + map.alertname;
    }
  };
  const markSummary = (annotations: unknown): void => {
    const map = annotations as Record<string, string> | undefined;
    if (map && typeof map.summary === "string" && !map.summary.startsWith(TEST_ALERT_PREFIX)) {
      map.summary = TEST_ALERT_PREFIX + map.summary;
    }
  };
  payload.groupKey = `${String(payload.groupKey)}${TEST_GROUP_SUFFIX}`;
  mark(payload.groupLabels);
  mark(payload.commonLabels);
  markSummary(payload.commonAnnotations);
  for (const alert of (payload.alerts as Json[]) ?? []) {
    mark(alert.labels);
    markSummary(alert.annotations);
    alert.fingerprint = TEST_FINGERPRINT;
    alert.startsAt = iso;
    if (kind === "resolved") alert.endsAt = iso;
  }
  return payload;
}

export interface ReplayInput {
  kind: ReplayKind;
  fixturesDir: string | null;
  /** http://127.0.0.1:<webhook port> */
  webhookBase: string;
  secret: string;
  signatureMode: SignatureMode;
  now: Date;
  fetchFn?: typeof fetch;
}

export type ReplayOutcome =
  | { ok: true; kind: ReplayKind; webhookStatus: number; action: string | null; incidentId: number | null; detail: string }
  | { ok: false; kind: ReplayKind; webhookStatus: number | null; error: string };

export async function replayTestAlert(input: ReplayInput): Promise<ReplayOutcome> {
  const { kind } = input;
  if (!input.fixturesDir) return { ok: false, kind, webhookStatus: null, error: "The alert fixtures were not found on this machine (set DASHBOARD_FIXTURES_DIR)." };
  let fixture: Json;
  try {
    fixture = JSON.parse(readFileSync(`${input.fixturesDir}/${FIXTURE_FILE[kind]}`, "utf8")) as Json;
  } catch (err) {
    return { ok: false, kind, webhookStatus: null, error: `Could not read ${FIXTURE_FILE[kind]}: ${err instanceof Error ? err.message : String(err)}` };
  }

  const body = Buffer.from(JSON.stringify(buildTestPayload(fixture, kind, input.now)));
  const timestamp = String(Math.floor(input.now.getTime() / 1000));
  const withTimestamp = input.signatureMode === "timestamp";
  const headers: Record<string, string> = {
    "content-type": "application/json",
    [SIGNATURE_HEADER]: sign(body, input.secret, withTimestamp ? timestamp : undefined),
  };
  if (withTimestamp) headers[TIMESTAMP_HEADER] = timestamp;

  let res: Response;
  try {
    res = await (input.fetchFn ?? fetch)(`${input.webhookBase}/hooks/grafana`, { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    return { ok: false, kind, webhookStatus: null, error: `Could not reach the webhook listener: ${err instanceof Error ? err.message : String(err)}` };
  }
  const text = await res.text();
  let parsed: Json = {};
  try {
    parsed = JSON.parse(text) as Json;
  } catch {
    // not JSON: reported below as text
  }
  if (!res.ok) {
    const reason = typeof parsed.reason === "string" ? ` (${parsed.reason})` : "";
    return { ok: false, kind, webhookStatus: res.status, error: `The webhook answered ${res.status}: ${typeof parsed.error === "string" ? parsed.error : text.slice(0, 200)}${reason}` };
  }
  const action = typeof parsed.action === "string" ? parsed.action : null;
  const incidentId = typeof parsed.incidentId === "number" ? parsed.incidentId : null;
  return {
    ok: true,
    kind,
    webhookStatus: res.status,
    action,
    incidentId,
    detail:
      action === "ignored"
        ? `The webhook accepted the alert but ignored it (${String(parsed.reason)}). Resolve only works while a test alert is open.`
        : `Test alert ${action ?? "sent"}${incidentId !== null ? ` as incident #${incidentId}` : ""}. Briefings for it appear in Discord marked [TEST].`,
  };
}
