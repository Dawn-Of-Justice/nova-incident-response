// "What changed?" and "what is it saying?": the two things an engineer checks right after the
// graphs. Deploys come from TinkerCart's release history (GET /deploys on the admin API, with the
// world token); errors come from the shop's own logs in Cloud Logging (Docker's gcplogs driver).
// Both become cited lines for the briefing and for answers: [Deploy] and [Logs].

import { GoogleAuth } from "google-auth-library";
import { hhmm } from "./summarise.ts";

export interface Deploy {
  id: string;
  service: string;
  version: string;
  /** When it went out (ISO, UTC) */
  at: string;
  author?: string;
  summary?: string;
  /** Set on a rollback: the id of the release it undid */
  rollback_of?: string;
}

export interface DeploysClient {
  deploys(sinceIso: string, service?: string): Promise<Deploy[]>;
}

export interface LogLine {
  at: string;
  service: string;
  text: string;
}

export interface LogsClient {
  /** The service's log lines since a time, newest first; only errors when errorsOnly. */
  lines(service: string, sinceIso: string, options?: { errorsOnly?: boolean; limit?: number }): Promise<LogLine[]>;
}

export function createDeploysClient(settings: { url: string; token: string; fetch?: typeof fetch; timeoutMs?: number }): DeploysClient {
  const doFetch = settings.fetch ?? fetch;
  const base = settings.url.replace(/\/+$/, "");
  return {
    async deploys(sinceIso, service) {
      const q = new URLSearchParams({ since: sinceIso, ...(service ? { service } : {}) });
      const res = await doFetch(`${base}/deploys?${q}`, { headers: { "X-World-Token": settings.token }, signal: AbortSignal.timeout(settings.timeoutMs ?? 4_000) });
      if (!res.ok) throw new Error(`deploy history: ${res.status}`);
      const body = (await res.json()) as Deploy[] | { deploys?: Deploy[] };
      return Array.isArray(body) ? body : (body.deploys ?? []);
    },
  };
}

/** The container name a TinkerCart service logs under (Docker compose project "world"). */
export const containerOf = (service: string) => `/world-${service}-1`;

export function createLogsClient(settings: { project: string; logName?: string; timeoutMs?: number }): LogsClient {
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/logging.read"] });
  const logName = settings.logName ?? "gcplogs-docker-driver";
  return {
    async lines(service, sinceIso, options = {}) {
      const filter = [
        `logName="projects/${settings.project}/logs/${logName}"`,
        `jsonPayload.container.name="${containerOf(service)}"`,
        `timestamp>="${sinceIso}"`,
        // The level is the second word ("<time> ERROR <service> ..."): normal declines log error="..." at INFO.
        ...(options.errorsOnly ? [String.raw`jsonPayload.message=~"^\S+\s+ERROR\s"`] : []),
      ].join(" AND ");
      const client = await auth.getClient();
      const res = await client.request<{ entries?: { timestamp: string; jsonPayload?: { message?: string } }[] }>({
        url: "https://logging.googleapis.com/v2/entries:list",
        method: "POST",
        data: { resourceNames: [`projects/${settings.project}`], filter, orderBy: "timestamp desc", pageSize: options.limit ?? 200 },
        timeout: settings.timeoutMs ?? 5_000,
      });
      return (res.data.entries ?? []).map((e) => ({ at: e.timestamp, service, text: String(e.jsonPayload?.message ?? "").trim() })).filter((l) => l.text);
    },
  };
}

export interface ErrorGroup {
  /** The error without times, ids and numbers: what makes errors "the same" */
  signature: string;
  /** One real line, for quoting */
  example: string;
  count: number;
  first: string;
  last: string;
}

/**
 * Groups error lines by what they say, ignoring times, ids and numbers. TinkerCart's lines look
 * like `<time> ERROR <service> <message> key=value ... error="..." at="..."`: the error text and
 * the first stack frame are the signature when present.
 */
export function groupErrors(lines: LogLine[]): ErrorGroup[] {
  const groups = new Map<string, ErrorGroup>();
  for (const l of lines) {
    if (!/^\S+\s+ERROR\s/.test(l.text)) continue;
    // Quoted values may hold escaped quotes (error="could not extend file \"base/16384\""); the
    // stack in at="..." lists frames separated by " < ": the first frame is where it broke.
    const unquote = (v: string | undefined) => v?.replace(/\\"/g, '"');
    const err = unquote(l.text.match(/error="((?:[^"\\]|\\.)*)"/)?.[1]);
    const at = unquote(l.text.match(/\bat="((?:[^"\\]|\\.)*)"/)?.[1])?.split(/\s+<\s+|\s*[|;]\s*|\\n|\n/)[0];
    const core = err ? `${err}${at ? ` at ${at}` : ""}` : l.text.replace(/^\S+\s+ERROR\s+\S+\s+/, "");
    const signature = core
      .replace(/\b(ord|dep|req|job)_[A-Za-z0-9]+\b/g, "$1_…")
      .replace(/\b[0-9a-f]{8,}\b/gi, "…")
      .replace(/\b\d+(\.\d+)?(ms|s)?\b/g, "N")
      .trim()
      .slice(0, 240);
    const g = groups.get(signature);
    if (g) {
      g.count++;
      if (l.at < g.first) g.first = l.at;
      if (l.at > g.last) g.last = l.at;
    } else groups.set(signature, { signature, example: core.slice(0, 300), count: 1, first: l.at, last: l.at });
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

const at = (iso: string) => hhmm(Date.parse(iso) / 1000);
function before(aIso: string, bIso: string): string {
  const s = Math.round((Date.parse(bIso) - Date.parse(aIso)) / 1000);
  if (s < 0) return `${Math.round(-s / 60)} minutes after the alert`;
  if (s < 90) return "just before the alert";
  return `${Math.round(s / 60)} minutes before the alert`;
}

/** A release that only undoes an earlier one ("Revert "…""). */
const REVERT = /^revert\b/i;

/** Releases of one service less than this apart are one story ("deployed, rolled back, deployed again"). */
const CHAIN_GAP_MS = 30 * 60_000;

/** Splits one service's deploys (oldest first) into runs of releases close together; newest run first. */
function chains(deploys: Deploy[]): Deploy[][] {
  const runs: Deploy[][] = [];
  for (const d of deploys) {
    const last = runs.at(-1);
    if (last && Date.parse(d.at) - Date.parse(last.at(-1)!.at) <= CHAIN_GAP_MS) last.push(d);
    else runs.push([d]);
  }
  return runs.reverse();
}

/**
 * Deploys worth mentioning for an alert: any service, from two hours before to now. Releases of
 * a service close together become one line, in order; the alert's own latest release comes first, then
 * the rest, newest first. At most three lines.
 */
export function deployLines(deploys: Deploy[], alertStartIso: string, service: string): string[] {
  if (!deploys.length) return [`No deploys of any service in the 2 hours before the alert. [Deploy]`];
  // Rollbacks and reverts are left out: the line is about what went out, not the back-and-forth.
  const releases = deploys.filter((d) => !d.rollback_of && !REVERT.test(d.summary ?? ""));
  if (!releases.length) return [`No new releases of any service in the 2 hours before the alert, or since. [Deploy]`];
  const byService = new Map<string, Deploy[]>();
  for (const d of [...releases].sort((a, b) => a.at.localeCompare(b.at))) byService.set(d.service, [...(byService.get(d.service) ?? []), d]);
  const runs = [...byService.values()].flatMap(chains);
  // The alert service's latest run first (chains() lists each service's newest run first), then the rest, newest first.
  const lead = runs.find((r) => r[0]!.service === service);
  const rest = runs.filter((r) => r !== lead).sort((a, b) => b.at(-1)!.at.localeCompare(a.at(-1)!.at));
  runs.splice(0, runs.length, ...(lead ? [lead] : []), ...rest);
  return runs.slice(0, 3).map((run) => {
    const last = run.at(-1)!;
    const own = last.service === service ? "" : " (a different service from the alert's)";
    const what = last.summary ? `: "${last.summary}"` : "";
    if (run.length === 1) return `${last.service} ${last.version} was deployed${last.author ? ` by ${last.author}` : ""} at ${at(last.at)}, ${before(last.at, alertStartIso)}${own}${what}. [Deploy]`;
    if (run.length <= 3) {
      const steps = run.map((d, i) => `${d.version}${i === 0 ? " deployed" : ""} at ${at(d.at)}`);
      return `${last.service}: ${steps.join(", then ")}; the last ${before(last.at, alertStartIso)}${own}${what}. [Deploy]`;
    }
    return `${last.service}: ${run.length} releases between ${at(run[0]!.at)} and ${at(last.at)}; the latest, ${last.version}, ${before(last.at, alertStartIso)}${own}${what}. [Deploy]`;
  });
}

/** A release of the alert's service that went out shortly before the alert, and the version before it. */
export interface Suspect {
  service: string;
  version: string;
  previous: string | null;
  at: string;
}

/** The alert's service's latest release, if it went out within the hour before the alert (or since). */
export function suspectDeploy(deploys: Deploy[], alertStartIso: string, service: string): Suspect | null {
  const own = deploys.filter((d) => d.service === service).sort((a, b) => a.at.localeCompare(b.at));
  const last = own.at(-1);
  if (!last || last.rollback_of) return null;
  if (Date.parse(alertStartIso) - Date.parse(last.at) > 60 * 60_000) return null;
  return { service, version: last.version, previous: own.at(-2)?.version ?? null, at: last.at };
}

/** What to do next when a release looks like the trigger: roll back, or a code fix. */
export function nextStepFor(s: Suspect): string {
  const back = s.previous
    ? `roll it back to ${s.previous} (**Roll back to ${s.previous}** raises a change request for a second engineer to approve)`
    : "roll it back (**Raise a CR** asks a second engineer to approve)";
  return `${s.service} ${s.version} went out shortly before the alert: ${back}, or press **Fix this** for a code fix. [Deploy]`;
}

/** The service's most frequent errors since the alert window began. */
export function logLines(groups: ErrorGroup[], service: string, sinceIso: string): string[] {
  if (!groups.length) return [`No errors in ${service}'s logs since ${at(sinceIso)}. [Logs]`];
  return groups.slice(0, 2).map((g) => {
    const text = g.example.replace(/file:\/\/\/app\//g, "");
    const when = at(g.first) === at(g.last) ? `at ${at(g.first)}` : `between ${at(g.first)} and ${at(g.last)}`;
    return `${service} logged “${text}” ${g.count} time${g.count === 1 ? "" : "s"} ${when}. [Logs]`;
  });
}

/**
 * The change and log lines for an incident, gathered in parallel within a time budget. A source
 * that is not configured, fails or is slow is left out; the briefing never waits long for it.
 */
export async function gatherChanges(input: {
  incident: { service: string; startedAt: string; resolvedAt: string | null };
  deploys?: DeploysClient;
  logs?: LogsClient;
  nowMs: number;
  budgetMs?: number;
}): Promise<{ lines: string[]; sources: { tag: string; title: string }[]; suspect?: Suspect }> {
  const { incident } = input;
  const alertStart = incident.startedAt;
  const deploySince = new Date(Date.parse(alertStart) - 2 * 3600_000).toISOString();
  // Logs from a few minutes before the alert (startsAt is about 30 s after the symptom) to its end.
  const logSince = new Date(Date.parse(alertStart) - 10 * 60_000).toISOString();
  const budget = <T>(p: Promise<T>) =>
    Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("too slow")), input.budgetMs ?? 3_000))]);
  const [d, l] = await Promise.allSettled([
    input.deploys ? budget(input.deploys.deploys(deploySince)) : Promise.reject(new Error("off")),
    input.logs ? budget(input.logs.lines(incident.service, logSince, { errorsOnly: true, limit: 300 })) : Promise.reject(new Error("off")),
  ]);
  const lines: string[] = [];
  const sources: { tag: string; title: string }[] = [];
  let suspect: Suspect | null = null;
  if (d.status === "fulfilled") {
    const upTo = incident.resolvedAt ?? new Date(input.nowMs).toISOString();
    const inWindow = d.value.filter((x) => x.at <= upTo);
    lines.push(...deployLines(inWindow, alertStart, incident.service));
    sources.push({ tag: "[Deploy]", title: "TinkerCart deploy history" });
    suspect = suspectDeploy(inWindow, alertStart, incident.service);
  }
  if (l.status === "fulfilled") {
    const upTo = incident.resolvedAt ? Date.parse(incident.resolvedAt) + 5 * 60_000 : input.nowMs;
    lines.push(...logLines(groupErrors(l.value.filter((x) => Date.parse(x.at) <= upTo)), incident.service, logSince));
    sources.push({ tag: "[Logs]", title: `${incident.service} logs (Cloud Logging)` });
  }
  return { lines, sources, ...(suspect ? { suspect } : {}) };
}
