// The always-on voice: one Gemini Live session per voice call (brief B4, option 3).
//
// Gemini Live hears the room and speaks; it does not know the facts. For anything about the
// incident it calls Earshot's get_incident_status tool, which answers from the evidence (and,
// once connected, Gemini Enterprise). Proactive audio lets it stay silent while engineers talk
// to each other. Barge-in: when someone starts talking, Gemini stops and reports
// "interrupted", and the caller stops playback at once.
//
// Sessions end (about 15 minutes of audio, ~10-minute connections with a goAway warning), so
// the agent keeps Google's resumption handle and reconnects without losing the conversation.

import { GoogleGenAI, Modality, type LiveConnectConfig, type LiveServerMessage } from "@google/genai";

export interface LiveSessionLike {
  sendRealtimeInput(params: { audio?: { data: string; mimeType: string }; audioStreamEnd?: boolean }): void;
  sendToolResponse(params: { functionResponses: { id?: string; name?: string; response: Record<string, unknown> }[] }): void;
  close(): void;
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
  /** What Earshot said */
  said: string;
  /** Source tags from the tool results behind the answer, e.g. "[Alert]", "[Signal 1]" */
  sources: string[];
  interrupted: boolean;
}

export interface LiveEvents {
  /** 24 kHz mono 16-bit PCM to play */
  onAudio(pcm24k: Buffer): void;
  /** Someone talked over Earshot: stop playback now */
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
}

type Log = (message: string, fields?: Record<string, unknown>) => void;

export const SYSTEM_INSTRUCTION = `You are Earshot, the incident assistant for TinkerCart's on-call engineers. You are in their voice call during an incident. The people in the call are engineers talking to each other, and sometimes to you.

When to speak:
- Speak only when someone addresses you (for example "Earshot, ...") or clearly asks you something about the incident. Otherwise stay silent. Never comment on their conversation.
- If someone talks while you are speaking, stop and listen.

What to say:
- For anything about the incident, call get_incident_status first, with the question, and answer only from what it returns.
- Never guess a cause. Say what the evidence establishes and what is still open.
- Name sources by kind ("the alert", "the metrics"). Never read out tags like [Signal 1]; the full answer with sources is posted in the channel.
- Past incidents and runbooks are not connected yet. If asked, say so.
- Be brief and calm, like a colleague: one to three short sentences. Say service names the way people do ("checkout API").
- Answer in the language you are spoken to in.`;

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
    ],
  },
];

export function liveConfig(settings: LiveSettings, resumeHandle?: string): LiveConnectConfig {
  return {
    responseModalities: [Modality.AUDIO],
    systemInstruction: SYSTEM_INSTRUCTION,
    tools: TOOLS,
    inputAudioTranscription: {},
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
 * "Earshot", and the ways speech recognition mishears it ("Your shot" in our first test).
 * Gemini's own judgement (proactive audio) is not enough on its own: in testing it answered
 * one engineer asking another "did you restart the workers?". So a reply reaches the room only
 * if Earshot was addressed by name, or as a follow-up within FOLLOW_UP_MS of its last answer.
 */
// English, and how speech recognition mishears it: "Your shot", "Dear shirt", "Here short"...
const LATIN_NAME = /\b(?:ear|dear|here|hear|year|your|air|ir)[\s-]?(?:shot|shots|shut|shirt|short)\b/i;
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

/** Did someone say Earshot's name? Ignores the invisible joiners Indic text often carries. */
export function saysEarshot(text: string): boolean {
  const t = text.normalize("NFC").replace(/[​-‍﻿]/g, "");
  return LATIN_NAME.test(t) || INDIC_NAME.test(t);
}
const FOLLOW_UP_MS = 20_000;
/** How long to hold the start of a reply while waiting for the transcript of the question */
const DECIDE_WAIT_MS = 800;

interface TurnState extends Turn {
  /** Who held the floor when this turn's question was asked */
  speaker: string | null;
  audio: boolean;
  tool: boolean;
  gate: "undecided" | "allow" | "mute";
  held: Buffer[];
}

function newTurn(): TurnState {
  return { heard: "", said: "", sources: [], interrupted: false, audio: false, tool: false, gate: "undecided", held: [], speaker: null };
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
  private decideTimer: NodeJS.Timeout | null = null;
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

  /** Was Earshot spoken to: its name in what was heard, or a follow-up soon after an answer? */
  private addressed(): boolean {
    if (saysEarshot(this.turn.heard)) return true;
    // A follow-up without the name counts only from the person Earshot just answered.
    const sameSpeaker = !this.turn.speaker || !this.lastAnswerSpeaker || this.turn.speaker === this.lastAnswerSpeaker;
    return sameSpeaker && this.now() - this.lastAnswerAt < FOLLOW_UP_MS;
  }

  private decide(): void {
    if (this.decideTimer) clearTimeout(this.decideTimer);
    this.decideTimer = null;
    if (this.turn.gate !== "undecided") return;
    // Nothing transcribed yet even after waiting: we cannot tell, so do not drop a real answer.
    this.turn.gate = !this.turn.heard.trim() || this.addressed() ? "allow" : "mute";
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
    if (this.turn.heard.trim()) this.decide();
    else this.decideTimer ??= setTimeout(() => this.decide(), DECIDE_WAIT_MS);
  }

  private finishTurn(): void {
    this.decide();
    const turn = this.turn;
    this.turn = newTurn();
    const said = turn.said.trim();
    if (!said) return;
    const heard = turn.heard.trim();
    if (this.addressing && turn.gate === "mute") {
      this.log("live: muted reply was", { said: said.slice(0, 160) });
      return;
    }
    this.lastAnswerAt = this.now();
    this.lastAnswerSpeaker = turn.speaker;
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
      } else {
        // Proactive audio: nothing said back is the room talking among themselves.
        if (this.turn.heard.trim()) this.log("live: heard, stayed quiet", { heard: this.turn.heard.trim().slice(0, 160) });
        this.turn = newTurn();
      }
    }
  }

  private async answerTools(calls: { id?: string; name?: string; args?: Record<string, unknown> }[]): Promise<void> {
    const functionResponses = await Promise.all(
      calls.map(async (call) => {
        if (call.name !== "get_incident_status") {
          return { id: call.id, name: call.name, response: { error: `unknown tool ${call.name}` } };
        }
        const question = typeof call.args?.question === "string" ? call.args.question : this.turn.heard;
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
