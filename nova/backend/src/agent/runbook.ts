// The runbook navigator's two pure parts (brief B8 item 2): reading the steps out of a runbook
// document, and the walkthrough cursor. No I/O, so both are tested on the real document.
//
// Runbook markup, as Person A writes it (corpus/runbooks/rb-checkout-timeouts-v3.html):
//   <h2>First checks (in this order)</h2>   <ol><li>..<ul><li>..</li></ul></li>...</ol>
//   <h2>Mitigations</h2>                    <ol><li>..</li>...</ol>
// A step is a top-level <li> of an <ol> (the <li> inside a nested <ul> are part of their step).
// Lists that are not <ol> (Escalation) are not steps. The walk covers every <ol>, in document
// order, with the <h2> above it as the step's section.
//
// "Needs a human check": the document has no explicit field for it. The only marker in the
// real markup is a warning sign (U+26A0) inside the step ("⚠️ Confirm with a second person in
// #incidents before restarting."). That is what we use, and nothing else is inferred from
// wording. An explicit `data-human-check` attribute or `human-check` class on the <li> is also
// honoured, so Person A can mark steps properly without a code change.

import { sayable } from "../voice/audio.ts";

export type RunbookAction = "start" | "next" | "repeat" | "back" | "done";
export const RUNBOOK_ACTIONS: readonly RunbookAction[] = ["start", "next", "repeat", "back", "done"];

/** A walkthrough that nobody has touched for this long ends by itself. */
export const WALKTHROUGH_IDLE_MS = 10 * 60_000;

export interface RunbookStep {
  /** 1-based position across the whole walk */
  n: number;
  /** The <h2> above the list, e.g. "First checks (in this order)" */
  section: string;
  /** The step as it is read aloud */
  text: string;
  humanCheck: boolean;
  /** The sentence after the warning sign, when there is one: what the human must do */
  check?: string;
  /**
   * Set when the step is one of several alternatives (an <ol class="options">, or data-conditional
   * on the <li>): pick the one that matches what the checks found, not all of them in order.
   */
  option?: { index: number; of: number };
}

export interface ParsedRunbook {
  title: string;
  /** From the document's own header; compared with the metadata's status before walking */
  status?: string;
  runbookId?: string;
  version?: number;
  steps: RunbookStep[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const MARK = "\u0001"; // stands in for the warning sign while the text is cleaned

/** Inner HTML of a step -> text fit to be said aloud. */
function sayStep(innerHtml: string): { text: string; check?: string } {
  let h = innerHtml
    // Code is read as words: "db_pool_in_use / db_pool_size" must not lose its underscores to sayable().
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, c: string) => c.replace(/_/g, " ").replace(/\s*\/\s*/g, " over "))
    .replace(/<\/?li\b[^>]*>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ");
  h = h.replace(/⚠️?/g, MARK);
  let text = decodeEntities(h.replace(/<[^>]+>/g, ""))
    .replace(/\s*→\s*/g, ", so ")
    .replace(/#([a-z][\w-]*)/gi, "the $1 channel");
  text = sayable(text).replace(/\b1 seconds\b/g, "1 second").replace(/\s+/g, " ");
  let check: string | undefined;
  const at = text.indexOf(MARK);
  if (at >= 0) {
    const after = text.slice(at + 1).trim();
    const end = after.search(/[.!?](\s|$)/);
    check = (end >= 0 ? after.slice(0, end + 1) : after).trim() || undefined;
    text = text.replace(new RegExp(MARK, "g"), "").replace(/\s+/g, " ").trim();
  }
  return { text, ...(check ? { check } : {}) };
}

function headerField(html: string, label: string): string | undefined {
  const m = html.match(new RegExp(`<strong>\\s*${label}:\\s*</strong>\\s*([^<\\r\\n]+)`, "i"));
  return m ? decodeEntities(m[1]!).trim() : undefined;
}

export function parseRunbook(html: string): ParsedRunbook {
  const body = html.replace(/\r\n?/g, "\n");
  const title = decodeEntities(body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, "") ?? headerField(body, "Title") ?? "").trim();
  const version = Number(headerField(body, "Version"));
  const status = headerField(body, "Status");
  const runbookId = headerField(body, "Runbook");

  const steps: RunbookStep[] = [];
  const tag = /<(\/?)([a-z][a-z0-9]*)\b([^>]*)>/gi;
  const lists: string[] = [];
  let section = "";
  let heading: { at: number } | null = null;
  let open: { from: number; marked: boolean; conditional: boolean } | null = null;
  // The top-level <ol> being read: is it a list of alternatives, and which steps came from it.
  let list: { options: boolean; steps: RunbookStep[] } | null = null;
  for (let m = tag.exec(body); m; m = tag.exec(body)) {
    const closing = m[1] === "/";
    const name = m[2]!.toLowerCase();
    const attrs = m[3] ?? "";
    if (name === "h2") {
      if (!closing) heading = { at: tag.lastIndex };
      else if (heading) {
        section = decodeEntities(body.slice(heading.at, m.index).replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
        heading = null;
      }
    } else if (name === "ol" || name === "ul") {
      if (!closing) {
        lists.push(name);
        if (lists.length === 1 && name === "ol") list = { options: /class\s*=\s*["'][^"']*\boptions\b/i.test(attrs), steps: [] };
      } else {
        lists.pop();
        if (lists.length === 0 && name === "ol" && list) {
          // Number the alternatives among themselves once the list is complete.
          const all = list.options;
          const choices = list.steps.filter((st) => all || st.option);
          choices.forEach((st, i) => (st.option = { index: i + 1, of: choices.length }));
          list = null;
        }
      }
    } else if (name === "li" && lists.length === 1 && lists[0] === "ol") {
      if (!closing) open = { from: tag.lastIndex, marked: /data-human-check|class\s*=\s*["'][^"']*\bhuman-check\b/i.test(attrs), conditional: /data-conditional/i.test(attrs) };
      else if (open) {
        const inner = body.slice(open.from, m.index);
        const said = sayStep(inner);
        const humanCheck = open.marked || Boolean(said.check) || /⚠/.test(inner);
        if (said.text) {
          const step: RunbookStep = { n: steps.length + 1, section, text: said.text, humanCheck, ...(said.check ? { check: said.check } : {}) };
          if (open.conditional) step.option = { index: 0, of: 0 }; // numbered when the list closes
          steps.push(step);
          list?.steps.push(step);
        }
        open = null;
      }
    }
  }
  return {
    title,
    ...(status ? { status: status.toLowerCase() } : {}),
    ...(runbookId ? { runbookId } : {}),
    ...(Number.isFinite(version) && version > 0 ? { version } : {}),
    steps,
  };
}

// ---------- the cursor ----------

export interface Walk {
  incidentId: number;
  /** The corpus document being walked: the source cited for every step read */
  docId: string;
  runbookId: string;
  title: string;
  /** Copied at the start, so a corpus refresh cannot change the steps mid-walk */
  steps: RunbookStep[];
  /** 0-based index of the step last read */
  pos: number;
  lastAt: number;
}

export type Move =
  | { kind: "step"; step: RunbookStep; total: number; notice?: "first-step" | "last-step" | "past-end" }
  | { kind: "ended"; why: "done" | "idle" };

/** Moves the cursor. "start" is handled by whoever creates the Walk (it begins at step 1). */
export function move(walk: Walk, action: Exclude<RunbookAction, "start">, nowMs: number): Move {
  if (nowMs - walk.lastAt >= WALKTHROUGH_IDLE_MS) return { kind: "ended", why: "idle" };
  walk.lastAt = nowMs;
  const total = walk.steps.length;
  if (action === "done") return { kind: "ended", why: "done" };
  let notice: "first-step" | "last-step" | "past-end" | undefined;
  if (action === "next") {
    if (walk.pos >= total - 1) notice = "past-end"; // stays on the last step
    else walk.pos++;
  } else if (action === "back") {
    if (walk.pos <= 0) notice = "first-step";
    else walk.pos--;
  }
  const step = walk.steps[walk.pos]!;
  if (!notice && walk.pos === total - 1 && action === "next") notice = "last-step";
  return { kind: "step", step, total, ...(notice ? { notice } : {}) };
}
