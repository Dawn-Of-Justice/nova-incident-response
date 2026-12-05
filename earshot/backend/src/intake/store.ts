// SQLite incident store (brief B1). One open incident per Grafana groupKey; each alert inside
// it is keyed by fingerprint. Uses Node's built-in node:sqlite, so there is nothing to compile.

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AlertStatus, GrafanaAlert } from "./grafana.ts";

export type IncidentStatus = "firing" | "resolved";

export interface Incident {
  id: number;
  groupKey: string;
  service: string;
  alertname: string;
  status: IncidentStatus;
  startedAt: string;
  resolvedAt: string | null;
  discordMessageId: string | null;
  geSession: string | null;
  // Measurement (brief B7)
  alertReceivedAt: string;
  briefingPostedAt: string | null;
  firstResponderSeenAt: string | null;
  firstFollowupAt: string | null;
}

export interface StoredAlert {
  incidentId: number;
  fingerprint: string;
  status: AlertStatus;
  startsAt: string;
  endsAt: string | null;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  values: Record<string, number>;
  generatorUrl: string;
  dashboardUrl: string;
  panelUrl: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS incidents (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  group_key               TEXT NOT NULL,
  service                 TEXT NOT NULL,
  alertname               TEXT NOT NULL,
  status                  TEXT NOT NULL CHECK (status IN ('firing', 'resolved')),
  started_at              TEXT NOT NULL,
  resolved_at             TEXT,
  discord_message_id      TEXT,
  ge_session              TEXT,
  alert_received_at       TEXT NOT NULL,
  briefing_posted_at      TEXT,
  first_responder_seen_at TEXT,
  first_followup_at       TEXT,
  briefing_json           TEXT,
  updated_at              TEXT NOT NULL
);
-- At most one open incident per groupKey; a groupKey may fire again after it resolves.
CREATE UNIQUE INDEX IF NOT EXISTS incidents_one_open_per_group
  ON incidents (group_key) WHERE status = 'firing';

CREATE TABLE IF NOT EXISTS incident_alerts (
  incident_id   INTEGER NOT NULL REFERENCES incidents (id),
  fingerprint   TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('firing', 'resolved')),
  starts_at     TEXT NOT NULL,
  ends_at       TEXT,
  labels        TEXT NOT NULL,
  annotations   TEXT NOT NULL,
  "values"      TEXT NOT NULL,
  generator_url TEXT NOT NULL,
  dashboard_url TEXT NOT NULL,
  panel_url     TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (incident_id, fingerprint)
);

-- What was said about an incident: spoken exchanges with Earshot, and typed questions.
-- Kept so the report posted after the incident has the whole conversation.
CREATE TABLE IF NOT EXISTS incident_turns (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id INTEGER NOT NULL REFERENCES incidents (id),
  at          TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('voice', 'typed')),
  heard       TEXT NOT NULL,
  said        TEXT NOT NULL,
  sources     TEXT NOT NULL,
  interrupted INTEGER NOT NULL DEFAULT 0
);
`;

type Row = Record<string, unknown>;

function toIncident(row: Row): Incident {
  return {
    id: Number(row.id),
    groupKey: String(row.group_key),
    service: String(row.service),
    alertname: String(row.alertname),
    status: row.status as IncidentStatus,
    startedAt: String(row.started_at),
    resolvedAt: (row.resolved_at as string | null) ?? null,
    discordMessageId: (row.discord_message_id as string | null) ?? null,
    geSession: (row.ge_session as string | null) ?? null,
    alertReceivedAt: String(row.alert_received_at),
    briefingPostedAt: (row.briefing_posted_at as string | null) ?? null,
    firstResponderSeenAt: (row.first_responder_seen_at as string | null) ?? null,
    firstFollowupAt: (row.first_followup_at as string | null) ?? null,
  };
}

function toAlert(row: Row): StoredAlert {
  return {
    incidentId: Number(row.incident_id),
    fingerprint: String(row.fingerprint),
    status: row.status as AlertStatus,
    startsAt: String(row.starts_at),
    endsAt: (row.ends_at as string | null) ?? null,
    labels: JSON.parse(String(row.labels)),
    annotations: JSON.parse(String(row.annotations)),
    values: JSON.parse(String(row.values)),
    generatorUrl: String(row.generator_url),
    dashboardUrl: String(row.dashboard_url),
    panelUrl: String(row.panel_url),
  };
}

export interface StoredTurn {
  at: string;
  kind: "voice" | "typed";
  heard: string;
  said: string;
  sources: string[];
  interrupted: boolean;
}

export interface NewIncident {
  groupKey: string;
  service: string;
  alertname: string;
  startedAt: string;
  alertReceivedAt: string;
}

export class IncidentStore {
  readonly db: DatabaseSync;

  /** `path` is a file path, or ":memory:" for tests. */
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    // Columns added after the first version: add them to databases made before.
    const columns = (this.db.prepare("PRAGMA table_info(incidents)").all() as Row[]).map((r) => String(r.name));
    if (!columns.includes("briefing_json")) this.db.exec("ALTER TABLE incidents ADD COLUMN briefing_json TEXT");
  }

  close(): void {
    this.db.close();
  }

  /** Runs `fn` in one transaction: either all of it is stored or none. */
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  findOpenByGroupKey(groupKey: string): Incident | null {
    const row = this.db
      .prepare("SELECT * FROM incidents WHERE group_key = ? AND status = 'firing'")
      .get(groupKey) as Row | undefined;
    return row ? toIncident(row) : null;
  }

  get(id: number): Incident | null {
    const row = this.db.prepare("SELECT * FROM incidents WHERE id = ?").get(id) as Row | undefined;
    return row ? toIncident(row) : null;
  }

  list(): Incident[] {
    return (this.db.prepare("SELECT * FROM incidents ORDER BY id").all() as Row[]).map(toIncident);
  }

  create(input: NewIncident): Incident {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT INTO incidents (group_key, service, alertname, status, started_at, alert_received_at, updated_at)
         VALUES (?, ?, ?, 'firing', ?, ?, ?)`,
      )
      .run(input.groupKey, input.service, input.alertname, input.startedAt, input.alertReceivedAt, now);
    return this.get(Number(result.lastInsertRowid))!;
  }

  /** Moves the start earlier if a newly seen alert in the group started before it. */
  touch(id: number, startedAt: string): void {
    this.db
      .prepare("UPDATE incidents SET started_at = MIN(started_at, ?), updated_at = ? WHERE id = ?")
      .run(startedAt, new Date().toISOString(), id);
  }

  resolve(id: number, resolvedAt: string): void {
    this.db
      .prepare("UPDATE incidents SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE id = ?")
      .run(resolvedAt, new Date().toISOString(), id);
  }

  setDiscordMessage(id: number, messageId: string, postedAt: string): void {
    this.db
      .prepare(
        "UPDATE incidents SET discord_message_id = ?, briefing_posted_at = COALESCE(briefing_posted_at, ?), updated_at = ? WHERE id = ?",
      )
      .run(messageId, postedAt, new Date().toISOString(), id);
  }

  /** The open incident a question in the channel is about: the most recent one (brief B4). */
  findLatestOpen(): Incident | null {
    const row = this.db
      .prepare("SELECT * FROM incidents WHERE status = 'firing' ORDER BY started_at DESC, id DESC LIMIT 1")
      .get() as Row | undefined;
    return row ? toIncident(row) : null;
  }

  findByDiscordMessage(messageId: string): Incident | null {
    const row = this.db.prepare("SELECT * FROM incidents WHERE discord_message_id = ?").get(messageId) as Row | undefined;
    return row ? toIncident(row) : null;
  }

  setBriefing(id: number, briefingJson: string): void {
    this.db
      .prepare("UPDATE incidents SET briefing_json = ?, updated_at = ? WHERE id = ?")
      .run(briefingJson, new Date().toISOString(), id);
  }

  getBriefing(id: number): string | null {
    const row = this.db.prepare("SELECT briefing_json FROM incidents WHERE id = ?").get(id) as Row | undefined;
    return (row?.briefing_json as string | null) ?? null;
  }

  /** Measurement (B7): only the first time counts. Returns true if this call set it. */
  markFirstResponder(id: number, at: string): boolean {
    const r = this.db
      .prepare("UPDATE incidents SET first_responder_seen_at = ?, updated_at = ? WHERE id = ? AND first_responder_seen_at IS NULL")
      .run(at, new Date().toISOString(), id);
    return Number(r.changes) > 0;
  }

  markFirstFollowup(id: number, at: string): boolean {
    const r = this.db
      .prepare("UPDATE incidents SET first_followup_at = ?, updated_at = ? WHERE id = ? AND first_followup_at IS NULL")
      .run(at, new Date().toISOString(), id);
    return Number(r.changes) > 0;
  }

  setGeSession(id: number, session: string): void {
    this.db
      .prepare("UPDATE incidents SET ge_session = ?, updated_at = ? WHERE id = ?")
      .run(session, new Date().toISOString(), id);
  }

  upsertAlert(incidentId: number, alert: GrafanaAlert, startsAt: string, endsAt: string | null): void {
    this.db
      .prepare(
        `INSERT INTO incident_alerts
           (incident_id, fingerprint, status, starts_at, ends_at, labels, annotations, "values",
            generator_url, dashboard_url, panel_url, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (incident_id, fingerprint) DO UPDATE SET
           -- Grafana sets startsAt to the resolve time on resolved messages (contract 0.4):
           -- keep the start the firing message gave.
           status = excluded.status,
           starts_at = CASE WHEN excluded.status = 'resolved' THEN incident_alerts.starts_at ELSE excluded.starts_at END,
           ends_at = excluded.ends_at,
           labels = excluded.labels, annotations = excluded.annotations, "values" = excluded."values",
           generator_url = excluded.generator_url, dashboard_url = excluded.dashboard_url,
           panel_url = excluded.panel_url, updated_at = excluded.updated_at`,
      )
      .run(
        incidentId,
        alert.fingerprint,
        alert.status,
        startsAt,
        endsAt,
        JSON.stringify(alert.labels),
        JSON.stringify(alert.annotations),
        JSON.stringify(alert.values),
        alert.generatorURL,
        alert.dashboardURL,
        alert.panelURL,
        new Date().toISOString(),
      );
  }

  addTurn(incidentId: number, turn: StoredTurn): void {
    this.db
      .prepare("INSERT INTO incident_turns (incident_id, at, kind, heard, said, sources, interrupted) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(incidentId, turn.at, turn.kind, turn.heard, turn.said, JSON.stringify(turn.sources), turn.interrupted ? 1 : 0);
  }

  turns(incidentId: number): StoredTurn[] {
    return (this.db.prepare("SELECT * FROM incident_turns WHERE incident_id = ? ORDER BY at, id").all(incidentId) as Row[]).map((r) => ({
      at: String(r.at),
      kind: r.kind as StoredTurn["kind"],
      heard: String(r.heard),
      said: String(r.said),
      sources: JSON.parse(String(r.sources)),
      interrupted: Number(r.interrupted) === 1,
    }));
  }

  alerts(incidentId: number): StoredAlert[] {
    return (
      this.db
        .prepare("SELECT * FROM incident_alerts WHERE incident_id = ? ORDER BY starts_at, fingerprint")
        .all(incidentId) as Row[]
    ).map(toAlert);
  }
}
