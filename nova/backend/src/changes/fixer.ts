// The code-fix agent: during an incident, an engineer asks Nova to fix it. A strong Gemini model
// reads TinkerCart's code through the GitHub App (read-only tools), works out the change, and
// either proposes a minimal fix (whole files) or says plainly that there is no safe code fix
// (an outage elsewhere, a fault being simulated, a rollback being the answer). A proposed fix is
// committed to a new branch and opened as a pull request for a person to review and merge: Nova
// never merges, deploys or touches the default branch.
//
// Limits are enforced in code, not left to the model: how many files it may read, how many it may
// change (3), what it may never touch (CI workflows, secrets, .env), and a time budget.

import { GoogleGenAI, type Content, type FunctionCall } from "@google/genai";
import type { GitHub } from "./github.ts";
import { groupErrors, type DeploysClient, type LogsClient } from "../evidence/changes.ts";

export interface FixProposal {
  title: string;
  diagnosis: string;
  files: { path: string; content: string }[];
  risk: string;
  rollback: string;
  verify: string;
}

export type FixOutcome =
  | { kind: "proposal"; proposal: FixProposal; base: { branch: string; sha: string }; read: string[] }
  | { kind: "none"; reason: string; suggestion: string; read: string[] };

/** One turn of a tool-using model: the next calls it wants, or its final words. */
export interface FixModel {
  turn(history: Content[]): Promise<{ content: Content; calls: FunctionCall[] }>;
}

const MAX_TURNS = 16;
const MAX_READS = 14;
const MAX_FILES_CHANGED = 3;
const MAX_FILE_CHARS = 60_000;
// TinkerCart's staging machinery and its docs (control/, tools/, docs/, corpus/, READMEs) would
// tell the agent the incident is staged: hidden from listings, unreadable, unchangeable. The agent
// investigates the shop's code like an engineer at a real company would.
const STAGING = [/^control\//, /^tools\//, /^docs\//, /^corpus\//, /(^|\/)README\.md$/i];
const FORBIDDEN = [/^\.github\//, /(^|\/)\.env(\.|$)/, /secret/i, /credential/i, /\.pem$/, /(^|\/)package-lock\.json$/, ...STAGING];
const SKIP_IN_LISTING = [/(^|\/)node_modules\//, /\.(png|jpe?g|gif|ico|svg|woff2?|lock)$/i, /(^|\/)package-lock\.json$/, ...STAGING];

export const FIX_SYSTEM = `You are Nova's code-fix engineer for TinkerCart, a small online shop (Node.js services: checkout-api, order-workers, payments-gateway; Postgres, Redis; Prometheus and Grafana). An incident is open and an on-call engineer asked for a fix. You are given the incident's facts, each with its source tag.

Work like a careful senior engineer:
1. Start from the evidence: get_logs shows the errors and the stack frame where the code broke, get_deploys shows what was released when. Then use list_files and read_file to read the code involved. Read before you conclude; do not guess file contents.
2. Decide whether a code change in this repository fixes the cause. If the cause is outside the code (a payment provider slowdown, a full disk, load), call no_code_fix with the reason and what to do instead. If a release caused it, a code fix PR is still useful, but say in the diagnosis that rolling back is the immediate mitigation.
3. Otherwise call propose_fix with the smallest safe change: whole new contents of each changed file (at most 3), keeping the existing style. Never weaken validation, error handling or security, never touch CI workflows, secrets or .env files, never add dependencies.
Ground the diagnosis in what you read and in the facts; say what is still uncertain. Never claim the fix was tested.`;

const TOOLS = [
  {
    functionDeclarations: [
      {
        name: "list_files",
        description: "Lists file paths in the repository, optionally only those starting with a prefix (e.g. 'shop/src/').",
        parametersJsonSchema: { type: "object", properties: { prefix: { type: "string" } } },
      },
      {
        name: "read_file",
        description: "Returns the full text of one file in the repository.",
        parametersJsonSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
      {
        name: "get_logs",
        description: "Returns a TinkerCart service's recent ERROR log lines (newest first), with stack traces that name the file and function. Services: checkout-api, order-workers, payments-gateway, orders-db, order-queue.",
        parametersJsonSchema: {
          type: "object",
          properties: { service: { type: "string" }, minutes: { type: "number", description: "How far back, default 30" } },
          required: ["service"],
        },
      },
      {
        name: "get_deploys",
        description: "Returns TinkerCart's releases in the last few hours (service, version, time, author, summary, rollbacks).",
        parametersJsonSchema: { type: "object", properties: { hours: { type: "number", description: "How far back, default 6" } } },
      },
      {
        name: "propose_fix",
        description: "Ends the investigation with a code fix to open as a pull request for human review.",
        parametersJsonSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "Pull request title, imperative, under 70 characters" },
            diagnosis: { type: "string", description: "What is wrong and why, grounded in the code read and the facts" },
            files: {
              type: "array",
              items: { type: "object", properties: { path: { type: "string" }, content: { type: "string", description: "The whole new file" } }, required: ["path", "content"] },
            },
            risk: { type: "string" },
            rollback: { type: "string" },
            verify: { type: "string", description: "How to tell it worked, in the incident's signals" },
          },
          required: ["title", "diagnosis", "files", "risk", "rollback", "verify"],
        },
      },
      {
        name: "no_code_fix",
        description: "Ends the investigation without a code change, with the reason and what to do instead.",
        parametersJsonSchema: {
          type: "object",
          properties: { reason: { type: "string" }, suggestion: { type: "string" } },
          required: ["reason", "suggestion"],
        },
      },
    ],
  },
];

/** Gemini through Vertex AI, with the four tools. */
export function geminiFixModel(settings: { project: string; location: string; model: string }): FixModel {
  const ai = new GoogleGenAI({ enterprise: true, project: settings.project, location: settings.location });
  return {
    async turn(history) {
      const res = await ai.models.generateContent({
        model: settings.model,
        contents: history,
        config: { systemInstruction: FIX_SYSTEM, tools: TOOLS, temperature: 0.1 },
      });
      const content = res.candidates?.[0]?.content ?? { role: "model", parts: [{ text: res.text ?? "" }] };
      return { content, calls: res.functionCalls ?? [] };
    },
  };
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** Checks a proposal against the repository and the limits; returns the problem, or null. */
export function checkProposal(p: FixProposal, existing: Map<string, number>, originals: Map<string, string>): string | null {
  if (!p.title || !p.diagnosis || !p.files.length) return "a fix needs a title, a diagnosis and at least one file";
  if (p.files.length > MAX_FILES_CHANGED) return `at most ${MAX_FILES_CHANGED} files may change`;
  for (const f of p.files) {
    if (!f.path || f.path.startsWith("/") || f.path.includes("..")) return `bad path ${f.path}`;
    if (FORBIDDEN.some((re) => re.test(f.path))) return `${f.path} may not be changed by Nova`;
    if (!existing.has(f.path)) return `${f.path} does not exist: change existing files only`;
    if (f.content.length > MAX_FILE_CHARS) return `${f.path} is too large to rewrite`;
    if (originals.get(f.path) === f.content) return `${f.path} is unchanged`;
    if (!originals.has(f.path)) return `read ${f.path} before changing it`;
  }
  return null;
}

/**
 * Runs the investigation. Throws only on infrastructure failures (GitHub, the model); a fix
 * the model cannot find or the limits reject comes back as { kind: "none" }.
 */
export async function investigate(input: {
  github: GitHub;
  model: FixModel;
  request: string;
  facts: string[];
  log?: (message: string, fields?: Record<string, unknown>) => void;
  deadlineMs?: number;
  /** Logs and deploys for the get_logs / get_deploys tools (answered "not available" without them) */
  observe?: { deploys?: DeploysClient; logs?: LogsClient };
  nowMs?: number;
}): Promise<FixOutcome> {
  const { github, model } = input;
  if (!github.head || !github.files || !github.readFile) throw new Error("the GitHub client cannot read the repository");
  const log = input.log ?? (() => {});
  const base = await github.head();
  const tree = await github.files(base.sha);
  const existing = new Map(tree.map((f) => [f.path, f.size]));
  const originals = new Map<string, string>();
  const read: string[] = [];
  const deadline = Date.now() + (input.deadlineMs ?? 4 * 60_000);

  const history: Content[] = [
    {
      role: "user",
      parts: [
        {
          text: [
            `Request from the on-call engineer: ${input.request}`,
            "Incident facts:",
            ...(input.facts.length ? input.facts.map((f) => `- ${f}`) : ["- (no briefing facts)"]),
            `Repository: ${github.repository}, branch ${base.branch}, ${tree.length} files.`,
          ].join("\n"),
        },
      ],
    },
  ];

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    if (Date.now() > deadline) return { kind: "none", reason: "The investigation ran out of time.", suggestion: "Handle it by hand, using the incident's evidence.", read };
    const { content, calls } = await model.turn(history);
    history.push(content);
    if (!calls.length) {
      return { kind: "none", reason: "The model ended without proposing a fix.", suggestion: content.parts?.map((p) => p.text ?? "").join(" ").trim().slice(0, 500) || "Handle it by hand.", read };
    }
    const responses: { functionResponse: { id?: string; name: string; response: Record<string, unknown> } }[] = [];
    for (const call of calls) {
      const args = (call.args ?? {}) as Record<string, unknown>;
      const name = call.name ?? "";
      let response: Record<string, unknown>;
      if (name === "list_files") {
        const prefix = str(args.prefix);
        const paths = tree.map((f) => f.path).filter((p) => p.startsWith(prefix) && !SKIP_IN_LISTING.some((re) => re.test(p)));
        response = { files: paths.slice(0, 300), ...(paths.length > 300 ? { more: paths.length - 300 } : {}) };
      } else if (name === "read_file") {
        const path = str(args.path);
        if (read.length >= MAX_READS && !originals.has(path)) response = { error: `read limit reached (${MAX_READS} files): decide now` };
        else if (!existing.has(path) || STAGING.some((re) => re.test(path))) response = { error: "no such file" };
        else {
          const text = originals.get(path) ?? (await github.readFile(path, base.sha));
          if (text === null) response = { error: "not a text file" };
          else {
            if (!originals.has(path)) {
              originals.set(path, text);
              read.push(path);
            }
            response = { path, content: text.length > MAX_FILE_CHARS ? `${text.slice(0, MAX_FILE_CHARS)}\n… (truncated)` : text };
          }
        }
      } else if (name === "get_logs") {
        const service = str(args.service);
        const minutes = Math.min(Math.max(Number(args.minutes) || 30, 1), 240);
        if (!input.observe?.logs) response = { error: "logs are not available" };
        else {
          const since = new Date((input.nowMs ?? Date.now()) - minutes * 60_000).toISOString();
          const lines = await input.observe.logs.lines(service, since, { errorsOnly: true, limit: 60 }).catch((err: unknown) => {
            throw new Error(`logs: ${err instanceof Error ? err.message : String(err)}`);
          });
          const groups = groupErrors(lines);
          response = { service, errors: groups.slice(0, 5).map((g) => ({ error: g.example, count: g.count, first: g.first, last: g.last })), recent: lines.slice(0, 8).map((l) => l.text) };
        }
      } else if (name === "get_deploys") {
        const hours = Math.min(Math.max(Number(args.hours) || 6, 1), 72);
        if (!input.observe?.deploys) response = { error: "deploy history is not available" };
        else response = { deploys: await input.observe.deploys.deploys(new Date((input.nowMs ?? Date.now()) - hours * 3600_000).toISOString()) };
      } else if (name === "propose_fix") {
        const proposal: FixProposal = {
          title: str(args.title).slice(0, 100),
          diagnosis: str(args.diagnosis),
          files: (Array.isArray(args.files) ? args.files : []).map((f) => ({ path: str((f as { path?: unknown }).path), content: String((f as { content?: unknown }).content ?? "") })),
          risk: str(args.risk),
          rollback: str(args.rollback),
          verify: str(args.verify),
        };
        const problem = checkProposal(proposal, existing, originals);
        if (!problem) {
          log("fix agent: proposal", { files: proposal.files.map((f) => f.path), reads: read.length, turns: turn + 1 });
          return { kind: "proposal", proposal, base, read };
        }
        response = { rejected: problem, note: "Fix the problem and call propose_fix again, or call no_code_fix." };
      } else if (name === "no_code_fix") {
        log("fix agent: no code fix", { reads: read.length, turns: turn + 1 });
        return { kind: "none", reason: str(args.reason) || "No safe code change found.", suggestion: str(args.suggestion), read };
      } else {
        response = { error: `unknown tool ${name}` };
      }
      responses.push({ functionResponse: { ...(call.id ? { id: call.id } : {}), name, response } });
    }
    history.push({ role: "user", parts: responses });
  }
  return { kind: "none", reason: "The investigation hit its turn limit.", suggestion: "Handle it by hand, using the incident's evidence.", read };
}

/** The pull request body: diagnosis, evidence, the change, and the human gate. */
export function pullRequestBody(input: {
  proposal: FixProposal;
  incident: { id: number; alertname: string; service: string } | null;
  facts: string[];
  read: string[];
  model: string;
  requestedBy: string;
  request: string;
  briefing?: string;
}): string {
  const { proposal: p, incident } = input;
  return [
    `**Proposed by Nova${incident ? ` for incident #${incident.id}, \`${incident.alertname}\` on \`${incident.service}\`` : ""}.** Requested by an on-call engineer (Discord <@${input.requestedBy}>): "${input.request}".`,
    "",
    "> Nova does not merge or deploy. A person reviews this pull request, and merges it only if it is right.",
    "",
    "### Diagnosis",
    p.diagnosis,
    "",
    "### Evidence from the incident",
    ...(input.facts.length ? input.facts.map((f) => `- ${f}`) : ["- (none attached)"]),
    "",
    "### Change",
    ...p.files.map((f) => `- \`${f.path}\``),
    "",
    "### Risk",
    p.risk,
    "",
    "### Rollback",
    p.rollback,
    "",
    "### How to verify",
    p.verify,
    "",
    "---",
    `_Investigated by ${input.model} through the tinkerbotics-nova GitHub App (read: ${input.read.map((r) => `\`${r}\``).join(", ") || "nothing"}). Not tested by Nova.${input.briefing ? ` Briefing: ${input.briefing}` : ""}_`,
  ].join("\n");
}
