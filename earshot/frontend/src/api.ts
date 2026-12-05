// The dashboard API (earshot/backend/src/api/dashboard.ts), as the browser sees it.

export interface Timings {
  incidentId: number;
  alertAt: string;
  briefingPostedAt: string | null;
  firstResponderSeenAt: string | null;
  firstFollowupAt: string | null;
  resolvedAt: string | null;
  alertToBriefingMs: number | null;
  alertToFirstResponderMs: number | null;
  alertToFirstFollowupMs: number | null;
  alertToFirstVerifiedCheckMs: number | null;
  alertToResolvedMs: number | null;
  briefingBeforeResponder: boolean | null;
  warnings: string[];
}

export interface IncidentRow {
  id: number;
  service: string;
  alertname: string;
  status: "firing" | "resolved";
  isTest: boolean;
  startedAt: string;
  timings: Timings;
  briefingKind: "full" | "evidence-only" | "unavailable" | null;
  discordUrl: string | null;
}

export interface Source {
  tag: string;
  title: string;
  url: string | null;
}

export interface IncidentDetail extends IncidentRow {
  groupKey: string;
  resolvedAt: string | null;
  alerts: Array<{
    fingerprint: string;
    status: string;
    startsAt: string;
    endsAt: string | null;
    labels: Record<string, string>;
    annotations: Record<string, string>;
    values: Record<string, number>;
    generatorUrl: string | null;
    dashboardUrl: string | null;
    panelUrl: string | null;
  }>;
  briefing: {
    kind: string;
    consulting: boolean;
    sections: Record<string, string[]>;
    stillOpen: string[];
    sources: Source[];
  } | null;
  turns: Array<{ at: string; kind: "voice" | "typed"; heard: string; said: string; sources: string[]; interrupted: boolean }>;
}

export interface DurationStats {
  n: number;
  medianMs: number | null;
  meanMs: number | null;
  minMs: number | null;
  maxMs: number | null;
}

export interface Metrics {
  incidents: { total: number; open: number; resolved: number };
  briefingBeforeResponder: {
    eligible: number;
    before: number;
    notBefore: number;
    noBriefing: number;
    noResponderYet: number;
    share: number | null;
  };
  alertToBriefing: DurationStats;
  alertToFirstResponder: DurationStats;
  alertToFirstFollowup: DurationStats;
  firstVerifiedCheck: {
    basis: string;
    basisNote: string;
    earshot: DurationStats;
    baseline: { measured: boolean; seconds: number | null; source: string };
    medianImprovementMs: number | null;
  };
  notes: string[];
  testsIncluded: boolean;
  testIncidentsExcluded: number;
}

export interface ConfigView {
  webhook: { url: string; urlNote: string; port: number; signatureMode: string; maxSkewSeconds: number; secret: string };
  dashboard: { host: string; port: number; localOnly: boolean };
  discord:
    | { configured: false }
    | {
        configured: true;
        guildId: string;
        oncallRoleId: string | null;
        allowedUserIds: string[];
        incidentChannelId: string;
        voiceChannelId: string;
        voiceLogChannelId: string;
      };
  agent: { on: boolean; appId?: string | null; dataStoreId?: string | null; model?: string | null };
  voiceMode: string;
  prometheusUrl: string;
  replayAvailable: boolean;
}

export interface ReplayResult {
  ok: boolean;
  kind: "firing" | "resolved";
  webhookStatus: number | null;
  action?: string | null;
  incidentId?: number | null;
  detail?: string;
  error?: string;
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return (await res.json()) as T;
}

export const api = {
  incidents: () => getJson<{ incidents: IncidentRow[] }>("/api/incidents").then((r) => r.incidents),
  incident: (id: number) => getJson<IncidentDetail>(`/api/incidents/${id}`),
  metrics: (includeTests: boolean) => getJson<Metrics>(`/api/metrics${includeTests ? "?tests=1" : ""}`),
  config: () => getJson<ConfigView>("/api/config"),
  async replay(kind: "firing" | "resolved"): Promise<ReplayResult> {
    const res = await fetch("/api/replay", {
      method: "POST",
      headers: { "content-type": "application/json", "x-earshot-dashboard": "1" },
      body: JSON.stringify({ kind }),
    });
    const body = (await res.json().catch(() => ({}))) as Partial<ReplayResult>;
    if (res.ok) return body as ReplayResult;
    return { ok: false, kind, webhookStatus: body.webhookStatus ?? null, error: body.error ?? `The dashboard answered ${res.status}` };
  },
};
