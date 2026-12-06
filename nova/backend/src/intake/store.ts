// SQLite incident store (brief B1). One open incident per Grafana groupKey; each alert inside
// it is keyed by fingerprint. Uses Node's built-in node:sqlite, so there is nothing to compile.

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AlertStatus, GrafanaAlert } from "./grafana.ts";
import type { ChangeRequest, CrDraft, CrStatus } from "../changes/cr.ts";
import type { PullRequestStatus } from "../changes/github.ts";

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
  /** Set once the report thread has been posted, so a retried resolve job never posts it twice. */
  reportPostedAt?: string | null;
}

/** brief, consult, resolve: the briefing and report. page, unpage: the PagerDuty page (no-ops without a pager). */
export type JobKind = "brief" | "consult" | "resolve" | "page" | "unpage";
export type JobState = "pending" | "running" | "done" | "failed";

/** One unit of background work for an incident (see queue.ts). */
export interface Job {
  id: number;
  incidentId: number;
  kind: JobKind;
  state: JobState;
  attempts: number;
  nextAt: string;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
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

-- What was said about an incident: spoken exchanges with Nova, and typed questions.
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

-- Background work (briefing, consulting the agent, the report), kept in SQLite so a restart
-- or a failed Discord/Prometheus/Gemini call does not lose it. At most one active (pending or
-- running) job per incident and kind.
CREATE TABLE IF NOT EXISTS jobs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id INTEGER NOT NULL REFERENCES incidents (id),
  kind        TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('pending', 'running', 'done', 'failed')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_at     TEXT NOT NULL,
  last_error  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_active_per_kind
  ON jobs (incident_id, kind) WHERE state IN ('pending', 'running');
CREATE INDEX IF NOT EXISTS jobs_due ON jobs (state, next_at);

-- Change requests Nova drafted (see changes/cr.ts): approved by a second on-call engineer, then
-- filed as an issue on TinkerCart's repository.
CREATE TABLE IF NOT EXISTS change_requests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id  INTEGER REFERENCES incidents (id),
  requested_by TEXT NOT NULL,
  request      TEXT NOT NULL,
  draft        TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'filed', 'failed')),
  decided_by   TEXT,
  decided_at   TEXT,
  issue_url    TEXT,
  message_id   TEXT,
  created_at   TEXT NOT NULL
);
`;

// Briefing before consult before resolve: a job waits while an earlier step of the same incident
// is still active, so the report never overtakes the briefing.
// The page and the unpage rank with the briefing, so paging never waits for Discord or Gemini
// Enterprise (a page job for an incident that already resolved does nothing, so order is safe).
const KIND_RANK = "CASE %K WHEN 'brief' THEN 0 WHEN 'page' THEN 0 WHEN 'unpage' THEN 0 WHEN 'consult' THEN 1 ELSE 2 END";
const rank = (column: string) => KIND_RANK.replace("%K", column);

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
    reportPostedAt: (row.report_posted_at as string | null) ?? null,
  };
}

function toChangeRequest(row: Row): ChangeRequest {
  return {
    id: Number(row.id),
    incidentId: row.incident_id === null ? null : Number(row.incident_id),
    requestedBy: String(row.requested_by),
    request: String(row.request),
    draft: JSON.parse(String(row.draft)) as CrDraft,
    status: row.status as CrStatus,
    decidedBy: (row.decided_by as string | null) ?? null,
    decidedAt: (row.decided_at as string | null) ?? null,
    issueUrl: (row.issue_url as string | null) ?? null,
    messageId: (row.message_id as string | null) ?? null,
    prState: row.pr_state ? (JSON.parse(String(row.pr_state)) as PullRequestStatus) : null,
    createdAt: String(row.created_at),
  };
}

function toJob(row: Row): Job {
  return {
    id: Number(row.id),
    incidentId: Number(row.incident_id),
    kind: row.kind as JobKind,
    state: row.state as JobState,
    attempts: Number(row.attempts),
    nextAt: String(row.next_at),
    lastError: (row.last_error as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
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
    if (!columns.includes("report_posted_at")) this.db.exec("ALTER TABLE incidents ADD COLUMN report_posted_at TEXT");
    const crColumns = (this.db.prepare("PRAGMA table_info(change_requests)").all() as Row[]).map((r) => String(r.name));
    if (!crColumns.includes("pr_state")) this.db.exec("ALTER TABLE change_requests ADD COLUMN pr_state TEXT");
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

  // --- Change requests ------------------------------------------------------------------------

  addChangeRequest(cr: { incidentId: number | null; requestedBy: string; request: string; draft: CrDraft; at: string }): ChangeRequest {
    const r = this.db
      .prepare("INSERT INTO change_requests (incident_id, requested_by, request, draft, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)")
      .run(cr.incidentId, cr.requestedBy, cr.request, JSON.stringify(cr.draft), cr.at);
    return this.changeRequest(Number(r.lastInsertRowid))!;
  }

  changeRequest(id: number): ChangeRequest | null {
    const row = this.db.prepare("SELECT * FROM change_requests WHERE id = ?").get(id) as Row | undefined;
    return row ? toChangeRequest(row) : null;
  }

  changeRequests(incidentId?: number): ChangeRequest[] {
    const rows = incidentId === undefined
      ? this.db.prepare("SELECT * FROM change_requests ORDER BY id").all()
      : this.db.prepare("SELECT * FROM change_requests WHERE incident_id = ? ORDER BY id").all(incidentId);
    return (rows as Row[]).map(toChangeRequest);
  }

  /** Moves a pending CR to a decision; false if someone else decided it first. */
  decideChangeRequest(id: number, status: "approved" | "rejected", by: string, at: string): boolean {
    const r = this.db.prepare("UPDATE change_requests SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'").run(status, by, at, id);
    return Number(r.changes) > 0;
  }

  updateChangeRequest(id: number, fields: { status?: CrStatus; issueUrl?: string; messageId?: string }): void {
    if (fields.status) this.db.prepare("UPDATE change_requests SET status = ? WHERE id = ?").run(fields.status, id);
    if (fields.issueUrl) this.db.prepare("UPDATE change_requests SET issue_url = ? WHERE id = ?").run(fields.issueUrl, id);
    if (fields.messageId) this.db.prepare("UPDATE change_requests SET message_id = ? WHERE id = ?").run(fields.messageId, id);
  }

  setPullRequestState(id: number, state: PullRequestStatus): void {
    this.db.prepare("UPDATE change_requests SET pr_state = ? WHERE id = ?").run(JSON.stringify(state), id);
  }

  /** Code-fix pull requests that are not merged or closed yet (older ones may lack their Discord message id). */
  openPullRequests(): ChangeRequest[] {
    const rows = this.db
      .prepare("SELECT * FROM change_requests WHERE status = 'filed' AND issue_url LIKE '%/pull/%' ORDER BY id")
      .all() as Row[];
    return rows.map(toChangeRequest).filter((cr) => !cr.prState || cr.prState.state === "open");
  }

  markReportPosted(id: number, at: string): void {
    this.db.prepare("UPDATE incidents SET report_posted_at = ?, updated_at = ? WHERE id = ?").run(at, new Date().toISOString(), id);
  }

  // --- Job queue ---------------------------------------------------------------------------

  /** Queues a job; null if one of this kind is already pending or running for the incident. */
  enqueueJob(incidentId: number, kind: JobKind, nextAt: string): Job | null {
    const now = new Date().toISOString();
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO jobs (incident_id, kind, state, attempts, next_at, created_at, updated_at)
         VALUES (?, ?, 'pending', 0, ?, ?, ?)`,
      )
      .run(incidentId, kind, nextAt, now, now);
    return Number(r.changes) > 0 ? this.job(Number(r.lastInsertRowid)) : null;
  }

  job(id: number): Job | null {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Row | undefined;
    return row ? toJob(row) : null;
  }

  jobs(incidentId?: number): Job[] {
    const rows =
      incidentId === undefined
        ? this.db.prepare("SELECT * FROM jobs ORDER BY id").all()
        : this.db.prepare("SELECT * FROM jobs WHERE incident_id = ? ORDER BY id").all(incidentId);
    return (rows as Row[]).map(toJob);
  }

  /**
   * Takes the jobs that are due and may run now: marks them running and counts the attempt. At
   * most one per incident, and none while an earlier step of that incident is still active.
   */
  claimDueJobs(nowIso: string): Job[] {
    return this.transaction(() => {
      const candidates = this.db
        .prepare(
          `SELECT j.* FROM jobs j
           WHERE j.state = 'pending' AND j.next_at <= ?
             AND NOT EXISTS (
               SELECT 1 FROM jobs o
               WHERE o.incident_id = j.incident_id AND o.id <> j.id
                 AND (o.state = 'running' OR (o.state = 'pending' AND ${rank("o.kind")} < ${rank("j.kind")})))
           ORDER BY j.next_at, j.id`,
        )
        .all(nowIso) as Row[];
      const claimed: Job[] = [];
      const seen = new Set<number>();
      for (const row of candidates) {
        const incidentId = Number(row.incident_id);
        if (seen.has(incidentId)) continue;
        seen.add(incidentId);
        this.db
          .prepare("UPDATE jobs SET state = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ?")
          .run(new Date().toISOString(), Number(row.id));
        claimed.push(this.job(Number(row.id))!);
      }
      return claimed;
    });
  }

  markJobDone(id: number): void {
    this.db.prepare("UPDATE jobs SET state = 'done', last_error = NULL, updated_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  }

  rescheduleJob(id: number, nextAt: string, error: string): void {
    this.db
      .prepare("UPDATE jobs SET state = 'pending', next_at = ?, last_error = ?, updated_at = ? WHERE id = ?")
      .run(nextAt, error, new Date().toISOString(), id);
  }

  failJob(id: number, error: string): void {
    this.db.prepare("UPDATE jobs SET state = 'failed', last_error = ?, updated_at = ? WHERE id = ?").run(error, new Date().toISOString(), id);
  }

  /**
   * At startup: jobs left running belong to a process that died. They go back to pending, and
   * the attempt that was cut short does not count against them.
   */
  recoverRunningJobs(nowIso: string): number {
    const r = this.db
      .prepare("UPDATE jobs SET state = 'pending', attempts = MAX(attempts - 1, 0), next_at = ?, updated_at = ? WHERE state = 'running'")
      .run(nowIso, new Date().toISOString());
    return Number(r.changes);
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
