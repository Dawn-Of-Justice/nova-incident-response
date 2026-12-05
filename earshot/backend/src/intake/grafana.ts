// The Grafana webhook body (contract section 2) and a parser that checks only the fields
// Earshot reads. Unknown fields, labels and annotations are kept but ignored: the fixtures
// were written from the docs, and real Grafana adds its own (contract section 2).

export type AlertStatus = "firing" | "resolved";

export interface GrafanaAlert {
  status: AlertStatus;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  startsAt: string;
  endsAt: string;
  values: Record<string, number>;
  generatorURL: string;
  dashboardURL: string;
  panelURL: string;
  fingerprint: string;
}

export interface GrafanaPayload {
  status: AlertStatus;
  groupKey: string;
  groupLabels: Record<string, string>;
  commonLabels: Record<string, string>;
  alerts: GrafanaAlert[];
}

export class PayloadError extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringMap(value: unknown): Record<string, string> {
  if (!isObject(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) if (typeof v === "string") out[k] = v;
  return out;
}

function numberMap(value: unknown): Record<string, number> {
  if (!isObject(value)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value)) if (typeof v === "number") out[k] = v;
  return out;
}

function status(value: unknown, where: string): AlertStatus {
  if (value === "firing" || value === "resolved") return value;
  throw new PayloadError(`${where}: status must be "firing" or "resolved"`);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// Grafana uses 0001-01-01T00:00:00Z for "no end yet".
export function isZeroTime(value: string): boolean {
  return value === "" || value.startsWith("0001-01-01");
}

/** Accepts any RFC 3339 offset, `Z` included. Returns ISO UTC, or null. */
export function toIsoUtc(value: string): string | null {
  if (isZeroTime(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export function parseGrafanaPayload(body: unknown): GrafanaPayload {
  if (!isObject(body)) throw new PayloadError("body must be a JSON object");
  if (typeof body.groupKey !== "string" || body.groupKey === "") {
    throw new PayloadError("groupKey is required");
  }
  if (!Array.isArray(body.alerts)) throw new PayloadError("alerts must be an array");

  const alerts = body.alerts.map((raw, i): GrafanaAlert => {
    if (!isObject(raw)) throw new PayloadError(`alerts[${i}] must be an object`);
    if (typeof raw.fingerprint !== "string" || raw.fingerprint === "") {
      throw new PayloadError(`alerts[${i}].fingerprint is required`);
    }
    const startsAt = str(raw.startsAt);
    if (toIsoUtc(startsAt) === null) throw new PayloadError(`alerts[${i}].startsAt is not a time`);
    return {
      status: status(raw.status, `alerts[${i}]`),
      labels: stringMap(raw.labels),
      annotations: stringMap(raw.annotations),
      startsAt,
      endsAt: str(raw.endsAt),
      values: numberMap(raw.values),
      generatorURL: str(raw.generatorURL),
      dashboardURL: str(raw.dashboardURL),
      panelURL: str(raw.panelURL),
      fingerprint: raw.fingerprint,
    };
  });

  return {
    status: status(body.status, "payload"),
    groupKey: body.groupKey,
    groupLabels: stringMap(body.groupLabels),
    commonLabels: stringMap(body.commonLabels),
    alerts,
  };
}
