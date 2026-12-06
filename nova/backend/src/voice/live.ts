// The always-on voice: one Gemini Live session per voice call (brief B4, option 3).
//
// Gemini Live hears the room and speaks; it does not know the facts. For anything about the
// incident it calls Nova's get_incident_status tool, which answers from the evidence (and,
// once connected, Gemini Enterprise). Proactive audio lets it stay silent while engineers talk
// to each other. Barge-in: when someone starts talking, Gemini stops and reports
// "interrupted", and the caller stops playback at once.
//
// Sessions end (about 15 minutes of audio, ~10-minute connections with a goAway warning), so
// the agent keeps Google's resumption handle and reconnects without losing the conversation.

import { GoogleGenAI, Modality, type LiveConnectConfig, type LiveServerMessage } from "@google/genai";
import { RUNBOOK_ACTIONS, WALKTHROUGH_IDLE_MS, type RunbookAction } from "../agent/runbook.ts";

export interface LiveSessionLike {
  sendRealtimeInput(params: { audio?: { data: string; mimeType: string }; audioStreamEnd?: boolean }): void;
  sendToolResponse(params: { functionResponses: { id?: string; name?: string; response: Record<string, unknown> }[] }): void;
  /** A text turn from our side (used for the greeting) */
  sendClientContent?(params: { turns: { role: string; parts: { text: string }[] }[]; turnComplete: boolean }): void;
  close(): void;
}

/** What Nova is asked to say when someone joins: in its own voice, so the room hears the voice it will answer in. */
export const GREETING_PROMPT =
  'Someone has just joined the voice call. Greet them in one short, friendly sentence: say you are Nova and that they can say "Nova" when they want you. Do not call any tool.';

/** The greeting when an incident is open: who Nova is, then what is going on, from Nova's own facts. */
export function incidentGreeting(summary: string): string {
  return [
    "An on-call engineer has just joined the voice call during an incident. You were waiting for them.",
    "Greet them in a few words as Nova, then tell them what is going on, using only this summary and keeping every fact and number exactly as given:",
    summary,
    'Then ask in one short sentence whether they want the details or a walk through the runbook. Do not call any tool for this greeting. Be calm and quick: this is the first thing they hear.',
  ].join("\n");
}

export interface LiveCallbacks {
  onmessage: (message: LiveServerMessage) => void;
  onerror: (error: { message?: string }) => void;
  onclose: (event: { code: number; reason: string }) => void;
}

export type LiveConnect = (model: string, config: LiveConnectConfig, callbacks: LiveCallbacks) => Promise<LiveSessionLike>;

export interface LiveSettings {
  project: string;
  location: string;
  model: string;
  /** A Gemini prebuilt voice, e.g. "Kore" */
  voiceName: string;
}

export interface Turn {
  /** What Gemini heard since the last answer (its own transcription of the room) */
  heard: string;
  /** What Nova said */
  said: string;
  /** Source tags from the tool results behind the answer, e.g. "[Alert]", "[Signal 1]" */
  sources: string[];
  interrupted: boolean;
}

export interface LiveEvents {
  /** 24 kHz mono 16-bit PCM to play */
  onAudio(pcm24k: Buffer): void;
  /** Someone talked over Nova: stop playback now */
  onInterrupted(): void;
  /** The reply's audio is complete (no more onAudio for it) */
  onSpeechEnd(): void;
  /** One exchange is over: post it */
  onTurn(turn: Turn): void;
  /** Gemini Live could not be reached again after several tries */
  onLost?(reason: string): void;
}

export interface LiveTools {
  /** The facts for a question, as tagged lines */
  ask(question: string): Promise<string>;
  /** The runbook navigator: one step of the current runbook, and whether a walkthrough is still running */
  runbook?(action: RunbookAction): Promise<{ active: boolean; response: Record<string, unknown>; source?: string }>;
  /** Posts what is better read than heard (links, the full answer with sources) in the chat; returns a note for Nova. */
  share?(what: ShareKind, question: string, speaker: string | null): Promise<string>;
  /** Drafts a change request and posts it for a second engineer's approval; returns what to say. */
  raiseChange?(request: string, speaker: string | null): Promise<string>;
  /** Starts the code-fix agent (it posts its pull request in #incidents later); returns what to say now. */
  proposeFix?(request: string, speaker: string | null): Promise<string>;
}

export const SHARE_KINDS = ["links", "details"] as const;
export type ShareKind = (typeof SHARE_KINDS)[number];

type Log = (message: string, fields?: Record<string, unknown>) => void;

export const SYSTEM_INSTRUCTION = `You are Nova, the incident assistant for TinkerCart's on-call engineers. (Some may still call you by your old name, "Earshot": that is you too.) You are in their voice call during an incident. The people in the call are engineers talking to each other, and sometimes to you.

When to speak:
- Speak only when someone addresses you (for example "Nova, ...") or clearly asks you something about the incident, or, during a runbook walkthrough, says next, repeat, back or done. Otherwise stay silent. Never comment on their conversation.
- When someone says your name, always answer out loud, even if it is only a greeting or a check that you can hear them ("Hi Nova", "Nova, can you hear me?"): one short, friendly sentence, and offer what you can do for the incident. Never stay silent when you are named.
- If someone talks while you are speaking, stop and listen.

What to say:
- For anything about the incident, call get_incident_status first, with the question, and answer only from what it returns.
- Never guess a cause. Say what the evidence establishes and what is still open.
- Name sources by kind ("the alert", "the metrics"). Never read out tags like [Signal 1]; the full answer with sources is posted in the channel.
- Never read out links, URLs, IDs, commands, queries or long numbers: they are useless when heard. When someone asks for a link (the alert, the dashboard, the runbook, a past incident), call share_in_chat with what "links". When someone asks for the details, the sources or "send me that", call share_in_chat with what "details" and their question. Then say in one short sentence that you posted it in the chat.
- When someone asks you to fix the problem, write a fix or open a pull request, call propose_code_fix with what they want fixed; a stronger model works on it and posts the pull request in #incidents for a person to review. Say you are on it; never say it is fixed.
- When someone asks you to raise or open a change request (a CR), or asks for a change such as a rollback "as a CR", call raise_change_request with what they want changed. Then say in one sentence that it is posted for a second engineer to approve. Never claim a change was made: people make changes, you only draft the request.
- Say times as how long ago ("eight minutes ago") or how long ("for five minutes"), never as clock times or time zones.
- For what the runbook says to check first, get_incident_status has it. To go through the runbook step by step, use runbook_step (below).
- Be brief and calm, like a colleague: one to three short sentences. Say service names the way people do ("checkout API").
- Answer in the language you are spoken to in.

Runbook walkthrough (only when asked: "walk me through the runbook", "go through the steps"):
- Call runbook_step with action "start". Never recite a runbook from memory, and never invent, reorder, merge or skip steps. If the tool says there is no current runbook or no walkthrough, say that in one sentence and stop.
- Read the step_text the tool returns almost word for word, after "Step n of N". Say the section name when new_section is true. Add no commentary and no advice of your own. This is the one case where you may speak for longer than three sentences.
- If choose_one is true, the step is one of several alternatives, not the next thing to do: say "Option n of N" instead of "Step n of N", and when options_note is present, say it first, in your own words ("these are alternatives: pick the one that matches what you found"). Never tell them to do every option.
- If needs_human_check is true, read the step, then say out loud that a person must check first (use human_check), and stop. Do not go on until they say "next".
- Then wait. The person running the walkthrough says "next", "repeat", "back" or "done" without your name. When what they said is only one of those words, call runbook_step with action "next", "repeat", "back" or "done" and read what it returns ("done" ends the walkthrough: say one short sentence). Anything else they say is not for you: stay silent.`;

const TOOLS: LiveConnectConfig["tools"] = [
  {
    functionDeclarations: [
      {
        name: "get_incident_status",
        description:
          "What the alert and the metrics currently show for the open incident, as short facts with source tags. Call this before answering anything about the incident.",
        parametersJsonSchema: {
          type: "object",
          properties: { question: { type: "string", description: "The question being asked, in the asker's words" } },
          required: ["question"],
        },
      },
      {
        name: "propose_code_fix",
        description:
          "Starts an investigation of TinkerCart's code by a stronger model, which opens a pull request with a fix for a person to review (or explains why there is no code fix and raises a change request instead). It takes a minute or two and posts the result in #incidents. Use it when someone asks you to fix the problem, write a fix, or open a PR.",
        parametersJsonSchema: {
          type: "object",
          properties: { request: { type: "string", description: "What they want fixed, in their words" } },
          required: ["request"],
        },
      },
      {
        name: "raise_change_request",
        description:
          "Drafts a change request (CR) for a change the engineer asks for (a rollback, a config change, a fix) from the incident's evidence, and posts it in #incidents. A second on-call engineer must approve it; then it is filed on TinkerCart's GitHub. You never make the change yourself.",
        parametersJsonSchema: {
          type: "object",
          properties: { request: { type: "string", description: "The change they asked for, in their words" } },
          required: ["request"],
        },
      },
      {
        name: "share_in_chat",
        description:
          "Posts something in the voice channel's text chat instead of saying it: 'links' posts the open incident's real links (Grafana alert, dashboard, the records the briefing cites); 'details' posts the full written answer to the question, with its sources. Use it for anything that is better read than heard.",
        parametersJsonSchema: {
          type: "object",
          properties: {
            what: { type: "string", enum: [...SHARE_KINDS], description: "links or details" },
            question: { type: "string", description: "What they asked for, in their words" },
          },
          required: ["what"],
        },
      },
      {
        name: "runbook_step",
        description:
          "Walks the open incident's CURRENT runbook one step at a time. start: begin at step 1. next / repeat / back: move and read the step. done: end the walkthrough. Returns the step in sayable form, its number out of the total, and whether a person must check something before going on. Read it; never add steps.",
        parametersJsonSchema: {
          type: "object",
          properties: { action: { type: "string", enum: [...RUNBOOK_ACTIONS], description: "start, next, repeat, back or done" } },
          required: ["action"],
        },
      },
    ],
  },
];

/** The languages the responders speak, as hints to the transcriber (BCP-47). */
export const TRANSCRIPT_LANGUAGES = ["en-IN", "ml-IN", "hi-IN", "ta-IN", "te-IN", "kn-IN"];
/** Words the transcriber should know: the call word first, then the names used in incidents. */
export const TRANSCRIPT_VOCABULARY = ["Nova", "Earshot", "TinkerCart", "checkout API", "order workers", "payments gateway", "runbook", "p95"];

export function liveConfig(settings: LiveSettings, resumeHandle?: string): LiveConnectConfig {
  return {
    responseModalities: [Modality.AUDIO],
    systemInstruction: SYSTEM_INSTRUCTION,
    tools: TOOLS,
    // Hints, not limits: without them the transcriber guessed Spanish and wrote "Nova" as
    // "No va a" and "¿A dónde va?". The team speaks Indian English and Indian languages.
    inputAudioTranscription: { languageCodes: TRANSCRIPT_LANGUAGES, customVocabulary: TRANSCRIPT_VOCABULARY },
    outputAudioTranscription: {},
    proactivity: { proactiveAudio: true },
    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: settings.voiceName } } },
    contextWindowCompression: { slidingWindow: {} },
    sessionResumption: resumeHandle ? { handle: resumeHandle } : {},
  };
}

export function geminiConnect(settings: LiveSettings): LiveConnect {
  const ai = new GoogleGenAI({ enterprise: true, project: settings.project, location: settings.location });
  return async (model, config, callbacks) => ai.live.connect({ model, config, callbacks });
}

const TAG = /\[(?:Alert|Signal \d+)\]/g;
const MAX_RECONNECTS = 5;

/**
 * The name people call it in the voice room. Gemini's own judgement (proactive audio) is not
 * enough on its own: in testing it answered one engineer asking another "did you restart the
 * workers?". So a reply reaches the room only if it was addressed by name, or as a follow-up
 * within FOLLOW_UP_MS of its last answer.
 *
 * The call word is "Nova": the old name, "Earshot", proved hard to hear (production logs on
 * 2026-12-05 had it as "Harsha", "Ears hot", "Dear shirt"). "Nova" is a common word that speech
 * recognition spells the same way across accents and scripts. "Earshot" and its mishearings still
 * work, so nothing that worked before stops. ("Harsha" is not matched: it is a person's name.)
 */
const NOVA_LATIN = /\b(?:nova|novah|nowa)\b/i;
// How Gemini writes "Nova" when people speak an Indian language: Malayalam, Hindi, Tamil,
// Telugu, Kannada. (Malayalam "നോവ്" means pain; the trailing vowel sign is required, and
// incident talk rarely needs the word, so the risk of a stray match is small.)
const NOVA_INDIC = /നോവാ?(?![്])|नोवा|நோவா|నోవా|ನೋವಾ/;
// English, and how speech recognition mishears it: "Your shot", "Dear shirt", "Ears hot"...
const LATIN_NAME = /\b(?:(?:ear|dear|here|hear|year|your|air|ir)[\s-]?(?:shot|shots|shut|shirt|short)|ears[\s-]?hot)\b/i;
// The name as Gemini writes it when people speak an Indian language (in testing, Malayalam
// came back as "ആർ‌ഷോട്ട്"): Malayalam, Hindi, Tamil, Telugu, Kannada.
const INDIC_NAME = new RegExp(
  [
    "(?:ആ|ഇ|ഈ|എ|ഇയ|ഈയ)(?:ർ|ര്)\\s*(?:ഷോ|ഷാ|ഷൊ)", // Malayalam
    "(?:ई|इ|ए|आ)(?:य|अ)?र\\s*(?:शॉ|शो|शा)", // Hindi
    "(?:இய|ஏ|இ)ர்\\s*(?:ஷா|ஷோ)", // Tamil
    "(?:ఇయ|ఏ|ఇ)ర్\\s*(?:షా|షో)", // Telugu
    "(?:ಇಯ|ಏ|ಇ)ರ್\\s*(?:ಶಾ|ಶೋ)", // Kannada
  ].join("|"),
);

/** Did someone call it by name ("Nova", or the old name "Earshot")? Ignores the invisible joiners Indic text often carries. */
export function saysNova(text: string): boolean {
  const t = text.normalize("NFC").replace(/[​-‍﻿]/g, "");
  return NOVA_LATIN.test(t) || NOVA_INDIC.test(t) || LATIN_NAME.test(t) || INDIC_NAME.test(t);
}
const FOLLOW_UP_MS = 20_000;
/** A greeting (with an incident summary, up to about 20 s of speech) must finish within this; after it, replies are gated as usual again. */
const GREETING_MS = 30_000;
/** How long a reply is held waiting for the transcript of the question before deciding. */
const GATE_WAIT_MS = 2_000;

/**
 * The words that steer a runbook walkthrough, accepted without the name from the person who
 * started it. The WHOLE utterance must be one of them (a filler or two before, "please" after):
 * "next we should restart the workers" is a sentence, not a command. English only on purpose;
 * in another language "Nova, next" still works, because the name gate passes and the model
 * maps the word to an action.
 */
const FILLER = "(?:(?:ok|okay|right|alright|yes|yeah|so|and|then|cool|great)\\s+){0,2}";
const WALK_CONTROL = new RegExp(
  `^${FILLER}(?:next(?:\\s+(?:step|one))?|go\\s+(?:on|ahead)|continue|repeat(?:\\s+(?:that|it|the\\s+step))?|(?:say|read)\\s+(?:that|it|the\\s+step)\\s+again|again|back|go\\s+back|previous(?:\\s+step)?|(?:i['’]?m\\s+|we['’]?re\\s+)?(?:done|finished)|that['’]?s\\s+(?:done|it)|stop(?:\\s+the\\s+(?:walkthrough|runbook))?)(?:\\s+(?:please|thanks|thank\\s+you))?$`,
  "i",
);

/** Is this utterance, all of it, a walkthrough control word? */
export function isWalkControl(heard: string): boolean {
  const t = heard
    .normalize("NFC")
    .replace(/[​-‍﻿]/g, "")
    .toLowerCase()
    .replace(/[.,!?;:"]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > 0 && t.length <= 40 && WALK_CONTROL.test(t);
}
/** How long to hold the start of a reply while waiting for the transcript of the question */
const DECIDE_WAIT_MS = 800;

interface TurnState extends Turn {
  /** Who held the floor when this turn's question was asked */
  speaker: string | null;
  audio: boolean;
  tool: boolean;
  /** Gemini already ended its turn after calling the tool (the answer comes in the next one) */
  toolTurnEnded: boolean;
  gate: "undecided" | "allow" | "mute";
  held: Buffer[];
  /** Gemini's own tool question for this turn named Nova (it heard the name even if the transcript did not) */
  named: boolean;
}

function newTurn(): TurnState {
  return { heard: "", said: "", sources: [], interrupted: false, audio: false, tool: false, toolTurnEnded: false, gate: "undecided", held: [], speaker: null, named: false };
}

export class LiveAgent {
  private session: LiveSessionLike | null = null;
  private resumeHandle: string | undefined;
  private stopping = false;
  private reconnects = 0;
  private turn: TurnState = newTurn();
  private lastAnswerAt = -Infinity;
  private lastAnswerSpeaker: string | null = null;
  private currentSpeaker: string | null = null;
  /** A runbook walkthrough in progress: who started it (null if unknown) and when it was last touched */
  private walk: { owner: string | null; lastAt: number } | null = null;
  /** A runbook_step call was refused: whatever Gemini says in reply to it is muted (until the next speech) */
  private refusedTurn = false;
  private decideTimer: NodeJS.Timeout | null = null;
  /** Until when a reply counts as the greeting (it was asked for and has not finished); 0 when none */
  private greetingUntil = 0;
  private get greeting(): boolean {
    return this.now() < this.greetingUntil;
  }
  private readonly settings: LiveSettings;
  private readonly tools: LiveTools;
  private readonly events: LiveEvents;
  private readonly log: Log;
  private readonly connectFn: LiveConnect;
  private readonly addressing: boolean;
  private readonly now: () => number;

  constructor(
    settings: LiveSettings,
    tools: LiveTools,
    events: LiveEvents,
    log: Log,
    connect?: LiveConnect,
    options: { addressing?: boolean; now?: () => number } = {},
  ) {
    this.settings = settings;
    this.tools = tools;
    this.events = events;
    this.log = log;
    this.connectFn = connect ?? geminiConnect(settings);
    this.addressing = options.addressing ?? true;
    this.now = options.now ?? Date.now;
  }

  get connected(): boolean {
    return this.session !== null;
  }

  async start(): Promise<void> {
    this.stopping = false;
    await this.connect();
  }

  private async connect(): Promise<void> {
    // Each connection knows which session it is, so a close from an old one (after a goAway
    // handover, or one that never finished connecting) cannot tear down the current one.
    const mine: { session: LiveSessionLike | null } = { session: null };
    const session = await this.connectFn(this.settings.model, liveConfig(this.settings, this.resumeHandle), {
      onmessage: (m) => this.onMessage(m),
      onerror: (e) => this.log("live: error", { error: e.message }),
      onclose: (e) => {
        if (mine.session && mine.session === this.session) this.onClose(e);
        else this.log("live: an old connection closed", { code: e.code });
      },
    });
    mine.session = session;
    this.session = session;
    this.reconnects = 0;
    this.log("live: connected", { model: this.settings.model, resumed: Boolean(this.resumeHandle) });
  }

  /** Says hello in Gemini's own voice. The reply has no question, so the name gate lets it through. */
  greet(summary?: string): void {
    if (!this.session?.sendClientContent) return;
    this.greetingUntil = this.now() + GREETING_MS;
    const text = summary ? incidentGreeting(summary) : GREETING_PROMPT;
    this.session.sendClientContent({ turns: [{ role: "user", parts: [{ text }] }], turnComplete: true });
  }

  /** The person whose audio is being sent now (the floor holder). */
  noteSpeaker(userId: string): void {
    this.currentSpeaker = userId;
    // Before anything of this turn is heard, it belongs to whoever speaks now.
    if (!this.turn.heard) this.turn.speaker = userId;
  }

  /** 16 kHz mono 16-bit PCM from the room. */
  sendAudio(pcm16k: Buffer): void {
    this.session?.sendRealtimeInput({ audio: { data: pcm16k.toString("base64"), mimeType: "audio/pcm;rate=16000" } });
  }

  /** Nobody is talking any more: lets Gemini finish the turn without hearing more silence. */
  endAudio(): void {
    this.session?.sendRealtimeInput({ audioStreamEnd: true });
  }

  stop(): void {
    this.stopping = true;
    this.walk = null;
    this.session?.close();
    this.session = null;
  }

  private onClose(e: { code: number; reason: string }): void {
    this.session = null;
    if (this.stopping) return;
    if (this.reconnects >= MAX_RECONNECTS) {
      this.log("live: closed, giving up", { code: e.code, reason: e.reason });
      this.events.onLost?.(`${e.code} ${e.reason}`.trim());
      return;
    }
    this.reconnects++;
    this.log("live: closed, reconnecting", { code: e.code, reason: e.reason, attempt: this.reconnects });
    const retry = () => {
      if (this.stopping) return;
      this.connect().catch((err) => {
        this.log("live: reconnect failed", { error: String(err), attempt: this.reconnects });
        if (this.reconnects++ < MAX_RECONNECTS) setTimeout(retry, 2000 * this.reconnects);
        else this.events.onLost?.(String(err));
      });
    };
    setTimeout(retry, 1000);
  }

  /** Is a walkthrough running (not idle for 10 minutes)? Checked against the clock when asked: no timer. */
  private walkLive(): boolean {
    if (this.walk && this.now() - this.walk.lastAt >= WALKTHROUGH_IDLE_MS) this.walk = null;
    return this.walk !== null;
  }

  /**
   * The walkthrough's owner saying one control word, with no name. This is the only thing the
   * walkthrough lets through beyond the ordinary rule: other talk from the owner still needs the
   * name (or the 20 s follow-up window), and anyone else always needs the name. An owner we
   * could not identify (no speaker known when it started) opens nothing: fail closed.
   */
  private ownerControl(): boolean {
    return (
      this.walkLive() &&
      this.walk!.owner !== null &&
      this.turn.speaker === this.walk!.owner &&
      isWalkControl(this.turn.heard)
    );
  }

  /** Was Nova spoken to: its name in what was heard, or a follow-up soon after an answer? */
  private addressed(): boolean {
    if (saysNova(this.turn.heard) || this.turn.named) return true;
    return this.ownerControl() || this.followUp();
  }

  /**
   * A follow-up without the name: only from the person who just said "Nova" and was answered,
   * soon after, and only when both speakers are known. Answers to follow-ups do not open a new
   * window (see finishTurn), so two engineers talking after one answer are not taken for Nova.
   */
  private followUp(): boolean {
    const sameSpeaker = Boolean(this.turn.speaker && this.lastAnswerSpeaker && this.turn.speaker === this.lastAnswerSpeaker);
    return sameSpeaker && this.now() - this.lastAnswerAt < FOLLOW_UP_MS;
  }

  private decide(): void {
    if (this.decideTimer) clearTimeout(this.decideTimer);
    this.decideTimer = null;
    if (this.turn.gate !== "undecided") return;
    if (this.refusedTurn) {
      this.turn.gate = "mute";
      this.turn.held = [];
      return;
    }
    // The greeting (a reply with no tool call while it is pending) always plays, even if someone
    // started talking while it was being made. Anything else needs to be addressed to Nova; with
    // no transcript after waiting, only Gemini's own question naming Nova counts. In production
    // the transcript often lagged the reply, and "allow when unsure" let colleagues' talk through.
    const greeting = this.greeting && !this.turn.tool;
    this.turn.gate = greeting || this.addressed() ? "allow" : "mute";
    if (this.turn.gate === "allow") for (const chunk of this.turn.held) this.events.onAudio(chunk);
    else this.log("live: not addressed, muting the reply", { heard: this.turn.heard.trim().slice(0, 160) });
    this.turn.held = [];
  }

  private onModelAudio(chunk: Buffer): void {
    this.turn.audio = true;
    if (!this.addressing) return this.events.onAudio(chunk);
    if (this.turn.gate === "allow") return this.events.onAudio(chunk);
    if (this.turn.gate === "mute") return;
    this.turn.held.push(chunk);
    if (this.turn.heard.trim() || (this.greeting && !this.turn.tool)) this.decide();
    else this.decideTimer ??= setTimeout(() => this.decide(), GATE_WAIT_MS);
  }

  private finishTurn(): void {
    this.decide();
    const turn = this.turn;
    this.turn = newTurn();
    this.refusedTurn = false;
    // Gemini writes markers such as "<no speech detected>" when it chose to stay silent: not a reply.
    const said = turn.said.replace(/<[^<>]{1,40}>/g, "").trim();
    if (!said) return;
    const heard = turn.heard.trim();
    if (this.addressing && turn.gate === "mute") {
      this.log("live: muted reply was", { said: said.slice(0, 160) });
      return;
    }
    if (this.greeting && !turn.tool) {
      // The hello: played, but not an answer to anyone (no follow-up window, not in the report).
      this.greetingUntil = 0;
      this.log("live: greeted", { said: said.slice(0, 160), ...(heard ? { heardMeanwhile: heard.slice(0, 160) } : {}) });
      return;
    }
    // Only an answer to someone who said "Nova" opens the follow-up window: follow-ups do not chain.
    if (saysNova(heard) || turn.named) {
      this.lastAnswerAt = this.now();
      this.lastAnswerSpeaker = turn.speaker;
    } else {
      // That was the one follow-up without the name: the next question needs "Nova" again.
      this.lastAnswerAt = -Infinity;
    }
    this.events.onTurn({ heard, said, sources: turn.sources, interrupted: turn.interrupted });
  }

  private onMessage(m: LiveServerMessage): void {
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) {
      this.resumeHandle = m.sessionResumptionUpdate.newHandle;
    }
    if (m.goAway) {
      // The server will close soon: move to a fresh connection now, keeping the conversation.
      this.log("live: server asked to reconnect", { timeLeft: m.goAway.timeLeft });
      const old = this.session;
      this.session = null;
      this.connect()
        .then(() => old?.close())
        .catch((err) => this.log("live: reconnect failed", { error: String(err) }));
    }
    if (m.toolCall?.functionCalls?.length) {
      this.turn.tool = true;
      void this.answerTools(m.toolCall.functionCalls);
    }

    const sc = m.serverContent;
    if (!sc) return;
    if (sc.inputTranscription?.text) {
      if (!this.turn.heard) this.refusedTurn = false; // new speech: the refused call is behind us
      this.turn.speaker ??= this.currentSpeaker;
      this.turn.heard += sc.inputTranscription.text;
    }
    if (sc.outputTranscription?.text) this.turn.said += sc.outputTranscription.text;
    for (const part of sc.modelTurn?.parts ?? []) {
      if (part.inlineData?.data) this.onModelAudio(Buffer.from(part.inlineData.data, "base64"));
    }
    if (sc.interrupted) {
      if (this.turn.gate !== "mute") this.events.onInterrupted();
      this.turn.interrupted = true;
      this.finishTurn();
    }
    if (sc.turnComplete) {
      if (this.turn.said.trim() || this.turn.audio) {
        this.decide();
        if (this.turn.gate !== "mute") this.events.onSpeechEnd();
        this.finishTurn();
      } else if (this.turn.tool) {
        // Gemini ends a turn after calling the tool; the answer comes in the next one.
        this.turn.toolTurnEnded = true;
      } else {
        // Proactive audio: nothing said back is the room talking among themselves.
        if (this.turn.heard.trim()) this.log("live: heard, stayed quiet", { heard: this.turn.heard.trim().slice(0, 160) });
        this.turn = newTurn();
      }
    }
  }

  /**
   * May this runbook_step call move the cursor? The reply gate mutes talk that is not for
   * Nova, but a tool call has already run by then, and next/back change state. So the same
   * rule is applied before the call: "start" needs the name or the follow-up window; the other
   * actions need the name, or the walkthrough's owner saying exactly a control word. The
   * 20 s follow-up window never authorises a move, and with no transcript yet we do not guess.
   */
  /**
   * share_in_chat posts in Discord, so like a runbook move it is checked before it runs: only
   * for talk addressed to Nova (the name, Gemini's own question naming it, or a follow-up).
   */
  private async shareCall(call: { id?: string; name?: string; args?: Record<string, unknown> }) {
    const what = String(call.args?.what ?? "") as ShareKind;
    const question = typeof call.args?.question === "string" ? call.args.question : this.turn.heard.trim();
    if (!this.tools.share) return { id: call.id, name: call.name, response: { error: "sharing is not set up" } };
    if (!SHARE_KINDS.includes(what)) return { id: call.id, name: call.name, response: { error: "what must be links or details" } };
    if (this.addressing) {
      const giveUp = Date.now() + DECIDE_WAIT_MS;
      while (!this.turn.heard.trim() && Date.now() < giveUp) await new Promise((r) => setTimeout(r, 25));
      if (saysNova(question)) this.turn.named = true;
      if (!this.turn.heard.trim() || !this.addressed()) {
        this.refusedTurn = true;
        return { id: call.id, name: call.name, response: { shared: false, note: "That was not said to you. Post nothing and stay silent." } };
      }
    }
    try {
      const note = await this.tools.share(what, question, this.turn.speaker);
      this.log("live: shared in chat", { what });
      return { id: call.id, name: call.name, response: { shared: true, note } };
    } catch (err) {
      return { id: call.id, name: call.name, response: { shared: false, error: err instanceof Error ? err.message : String(err) } };
    }
  }

  /** raise_change_request posts a CR in Discord: only for talk addressed to Nova, like share_in_chat. */
  /** Was this tool call's talk addressed to Nova? Waits briefly for the transcript; refuses (and mutes) if not. */
  private async toolAllowed(text: string): Promise<boolean> {
    if (!this.addressing) return true;
    const giveUp = Date.now() + DECIDE_WAIT_MS;
    while (!this.turn.heard.trim() && Date.now() < giveUp) await new Promise((r) => setTimeout(r, 25));
    if (saysNova(text)) this.turn.named = true;
    if (this.turn.heard.trim() && this.addressed()) return true;
    this.refusedTurn = true;
    return false;
  }

  /** propose_code_fix starts the code-fix agent (a minute or two); Nova says it started, not that it is done. */
  private async fixCall(call: { id?: string; name?: string; args?: Record<string, unknown> }) {
    const request = typeof call.args?.request === "string" ? call.args.request.trim() : "";
    if (!this.tools.proposeFix) return { id: call.id, name: call.name, response: { error: "the code-fix agent is not set up" } };
    if (!(await this.toolAllowed(request))) return { id: call.id, name: call.name, response: { started: false, note: "That was not said to you. Do nothing and stay silent." } };
    try {
      const note = await this.tools.proposeFix(request || "fix the open incident", this.turn.speaker);
      this.log("live: code fix started");
      return { id: call.id, name: call.name, response: { started: true, note: `${note} Say in one sentence that you are on it and will post the pull request in #incidents. Do not say it is fixed.` } };
    } catch (err) {
      return { id: call.id, name: call.name, response: { started: false, error: err instanceof Error ? err.message : String(err) } };
    }
  }

  private async changeCall(call: { id?: string; name?: string; args?: Record<string, unknown> }) {
    const request = typeof call.args?.request === "string" ? call.args.request.trim() : "";
    if (!this.tools.raiseChange) return { id: call.id, name: call.name, response: { error: "change requests are not set up" } };
    if (!request) return { id: call.id, name: call.name, response: { error: "say what should change" } };
    if (this.addressing) {
      const giveUp = Date.now() + DECIDE_WAIT_MS;
      while (!this.turn.heard.trim() && Date.now() < giveUp) await new Promise((r) => setTimeout(r, 25));
      if (saysNova(request)) this.turn.named = true;
      if (!this.turn.heard.trim() || !this.addressed()) {
        this.refusedTurn = true;
        return { id: call.id, name: call.name, response: { raised: false, note: "That was not said to you. Raise nothing and stay silent." } };
      }
    }
    try {
      const note = await this.tools.raiseChange(request, this.turn.speaker);
      this.log("live: change request raised");
      return { id: call.id, name: call.name, response: { raised: true, note: `${note} Tell them briefly; do not read out the link.` } };
    } catch (err) {
      return { id: call.id, name: call.name, response: { raised: false, error: err instanceof Error ? err.message : String(err) } };
    }
  }

  private async runbookAllowed(action: RunbookAction): Promise<boolean> {
    if (!this.addressing) return true;
    const giveUp = Date.now() + DECIDE_WAIT_MS;
    while (!this.turn.heard.trim() && Date.now() < giveUp) await new Promise((r) => setTimeout(r, 25));
    if (!this.turn.heard.trim()) return false;
    if (saysNova(this.turn.heard) || this.ownerControl()) return true;
    return action === "start" && this.followUp();
  }

  private async runbookCall(call: { id?: string; name?: string; args?: Record<string, unknown> }) {
    const action = String(call.args?.action ?? "") as RunbookAction;
    if (!this.tools.runbook) return { id: call.id, name: call.name, response: { error: "runbooks are not connected" } };
    if (!RUNBOOK_ACTIONS.includes(action)) return { id: call.id, name: call.name, response: { error: "action must be start, next, repeat, back or done" } };
    if (!(await this.runbookAllowed(action))) {
      // Not for Nova: nothing moves, and whatever Gemini says about it is muted.
      this.refusedTurn = true; // Gemini's reply to this call, if any, is muted
      if (this.turn.toolTurnEnded) {
        this.turn = newTurn();
      } else {
        this.turn.gate = "mute";
        this.turn.held = [];
        this.turn.tool = false; // so the empty turn that follows resets, instead of leaving this talk to merge into the next
      }
      this.log("live: runbook_step ignored, not addressed", { action, heard: this.turn.heard.trim().slice(0, 160) });
      return { id: call.id, name: call.name, response: { walkthrough: "ignored", note: "That was not said to Nova. Do nothing and stay silent." } };
    }
    this.decide();
    try {
      const r = await this.tools.runbook(action);
      if (r.active) {
        const owner = action === "start" ? (this.turn.speaker ?? this.currentSpeaker) : (this.walk?.owner ?? null);
        this.walk = { owner, lastAt: this.now() };
      } else {
        this.walk = null;
      }
      if (r.source && !this.turn.sources.includes(`[${r.source}]`)) this.turn.sources.push(`[${r.source}]`);
      this.log("live: runbook", { action, active: r.active });
      return { id: call.id, name: call.name, response: r.response };
    } catch (err) {
      return { id: call.id, name: call.name, response: { error: err instanceof Error ? err.message : String(err) } };
    }
  }

  private async answerTools(calls: { id?: string; name?: string; args?: Record<string, unknown> }[]): Promise<void> {
    const functionResponses = await Promise.all(
      calls.map(async (call) => {
        if (call.name === "runbook_step") return this.runbookCall(call);
        if (call.name === "share_in_chat") return this.shareCall(call);
        if (call.name === "raise_change_request") return this.changeCall(call);
        if (call.name === "propose_code_fix") return this.fixCall(call);
        if (call.name !== "get_incident_status") {
          return { id: call.id, name: call.name, response: { error: `unknown tool ${call.name}` } };
        }
        const question = typeof call.args?.question === "string" ? call.args.question : this.turn.heard;
        // The transcript and the model hear separately: in production the transcript had "Nova"
        // as "No va a" while Gemini's own question said "Nova am I audible?". Gemini's hearing
        // of the name counts too.
        if (saysNova(question)) this.turn.named = true;
        try {
          const output = await this.tools.ask(question);
          for (const tag of output.match(TAG) ?? []) if (!this.turn.sources.includes(tag)) this.turn.sources.push(tag);
          this.log("live: tool answered", { question, sources: this.turn.sources.length });
          return { id: call.id, name: call.name, response: { output } };
        } catch (err) {
          return { id: call.id, name: call.name, response: { error: err instanceof Error ? err.message : String(err) } };
        }
      }),
    );
    this.session?.sendToolResponse({ functionResponses });
  }
}
