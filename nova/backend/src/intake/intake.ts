// What a verified Grafana payload does to the incident store (brief B1).
//
// - Only `severity=page` alerts count (contract section 1); a payload with none is ignored.
// - `firing` opens an incident for a new groupKey, or updates the open one. It never opens a
//   second incident for the same groupKey while one is open.
// - `resolved` closes the open incident for that groupKey.

import { isZeroTime, toIsoUtc, type GrafanaPayload } from "./grafana.ts";
import type { Incident, IncidentStore } from "./store.ts";

// A job that is due as soon as a worker looks, whatever its clock says.
const DUE_NOW = new Date(0).toISOString();

export type IntakeResult =
  | { action: "opened" | "updated" | "resolved"; incident: Incident }
  | { action: "ignored"; reason: "no-page-alerts" | "resolved-without-open-incident" };

export function applyPayload(
  store: IncidentStore,
  payload: GrafanaPayload,
  receivedAt: Date = new Date(),
): IntakeResult {
  const pageAlerts = payload.alerts.filter((a) => a.labels.severity === "page");
  if (pageAlerts.length === 0) return { action: "ignored", reason: "no-page-alerts" };

  const first = pageAlerts[0]!;
  const service = payload.groupLabels.service ?? payload.commonLabels.service ?? first.labels.service ?? "unknown";
  const alertname =
    payload.groupLabels.alertname ?? payload.commonLabels.alertname ?? first.labels.alertname ?? "unknown";
  const startedAt = pageAlerts.map((a) => toIsoUtc(a.startsAt)!).sort()[0]!;
  const receivedIso = receivedAt.toISOString();

  return store.transaction((): IntakeResult => {
    const open = store.findOpenByGroupKey(payload.groupKey);

    if (payload.status === "resolved") {
      if (!open) return { action: "ignored", reason: "resolved-without-open-incident" };
      for (const alert of pageAlerts) {
        store.upsertAlert(open.id, alert, toIsoUtc(alert.startsAt)!, toIsoUtc(alert.endsAt));
      }
      const ends = pageAlerts.map((a) => (isZeroTime(a.endsAt) ? null : toIsoUtc(a.endsAt))).filter(Boolean);
      const resolvedAt = (ends.sort().at(-1) as string | undefined) ?? receivedIso;
      store.resolve(open.id, resolvedAt);
      // Queued in the same transaction as the change, so a restart right after the 2xx loses nothing.
      store.enqueueJob(open.id, "resolve", DUE_NOW);
      store.enqueueJob(open.id, "unpage", DUE_NOW);
      return { action: "resolved", incident: store.get(open.id)! };
    }

    const incident = open ?? store.create({ groupKey: payload.groupKey, service, alertname, startedAt, alertReceivedAt: receivedIso });
    if (open) store.touch(open.id, startedAt);
    for (const alert of pageAlerts) {
      store.upsertAlert(incident.id, alert, toIsoUtc(alert.startsAt)!, toIsoUtc(alert.endsAt));
    }
    if (!open) {
      store.enqueueJob(incident.id, "brief", DUE_NOW);
      store.enqueueJob(incident.id, "page", DUE_NOW);
    }
    return { action: open ? "updated" : "opened", incident: store.get(incident.id)! };
  });
}
