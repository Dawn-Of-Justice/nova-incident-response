// Who was that said to? Nova hears the whole voice call, so it must tell a question meant for it
// from engineers talking to each other, without making people say "Nova" every time. Gemini
// Live's own judgement (proactive audio) answered colleagues' talk, so a separate, fast model
// decides from the recent conversation: who said what, whether Nova just spoke, and how many
// people are in the call. Saying "Nova" still passes at once, without asking.

import { GoogleGenAI } from "@google/genai";

export interface Line {
  /** "Nova", or a speaker label such as "A" / "B" (stable per person within the call) */
  who: string;
  text: string;
}

export interface AddresseeInput {
  /** The conversation so far, oldest first (a few lines are enough) */
  recent: Line[];
  /** What was just said, and by whom */
  last: Line;
  /** People in the call (Nova not counted) */
  people: number;
  /** An incident is open */
  incidentOpen: boolean;
}

export interface AddresseeClassifier {
  /** true: said to Nova. Throws on failure or timeout (callers fall back to the strict rules). */
  saidToNova(input: AddresseeInput): Promise<boolean>;
}

export const ADDRESSEE_SYSTEM = `You listen to an on-call engineers' voice call that includes Nova, an AI incident assistant. Decide whether the LAST line was said to Nova (so Nova should answer) or to the other people in the call (so Nova must stay quiet).

Said to Nova:
- a question or request about the incident, the system, metrics, logs, runbooks, past incidents or what to do, put to the room or to "you"/"the assistant", when it is not clearly aimed at a colleague;
- a follow-up to what Nova just said ("and payments?", "why?", "go on", "send me that");
- a request for Nova's actions: walk through the runbook, raise a change request, fix it, post the links.

Not said to Nova:
- one engineer asking or telling another something ("did you restart them?", "can you check the graph?", "should I do it or you?"), naming a colleague, agreeing, coordinating who does what;
- thinking aloud, reading numbers to each other, jokes, small talk, anything off-topic;
- talk that only makes sense as a reply to another person's line.

When only one person is in the call, an incident question is almost always for Nova. When several are, prefer quiet unless it is clearly meant for Nova. Answer only JSON: {"to_nova": true or false}.`;

export function formatInput(input: AddresseeInput): string {
  return [
    `People in the call: ${input.people}. ${input.incidentOpen ? "An incident is open." : "No incident is open."}`,
    "Conversation:",
    ...input.recent.slice(-8).map((l) => `${l.who}: ${l.text}`),
    `LAST line, ${input.last.who}: ${input.last.text}`,
  ].join("\n");
}

export function geminiAddressee(settings: { project: string; location: string; model: string; timeoutMs?: number }): AddresseeClassifier {
  const ai = new GoogleGenAI({ enterprise: true, project: settings.project, location: settings.location });
  return {
    async saidToNova(input) {
      const res = await ai.models.generateContent({
        model: settings.model,
        contents: formatInput(input),
        config: {
          systemInstruction: ADDRESSEE_SYSTEM,
          responseMimeType: "application/json",
          temperature: 0,
          thinkingConfig: { thinkingBudget: 0 },
          abortSignal: AbortSignal.timeout(settings.timeoutMs ?? 1_800),
        },
      });
      const parsed = JSON.parse(res.text ?? "{}") as { to_nova?: unknown };
      if (typeof parsed.to_nova !== "boolean") throw new Error("no to_nova in the answer");
      return parsed.to_nova;
    },
  };
}
