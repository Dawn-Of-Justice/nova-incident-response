// Drives the real Earshot Live agent (its own instructions, tool, proactive audio) with spoken
// lines from Google TTS standing in for people in the call, no Discord. Checks the two
// behaviours that matter most:
//   1. engineers talking to each other -> Earshot stays quiet
//   2. someone addresses Earshot        -> it calls the tool and answers out loud
//
//   npm run probe-live
//   LIVE_MODEL=gemini-live-2.5-flash-native-audio npm run probe-live

import { writeFileSync } from "node:fs";
import { GoogleAuth } from "google-auth-library";
import { LiveAgent, type Turn } from "../src/voice/live.ts";

const project = process.env.GCP_PROJECT_ID!;
const settings = {
  project,
  location: process.env.LIVE_LOCATION || "us-central1",
  model: process.env.LIVE_MODEL || "gemini-3.8-live",
  voiceName: process.env.LIVE_VOICE || "Kore",
};
const LINES = [
  { who: "engineer to engineer", text: "Did you already restart the workers, or should I do it?", voice: "en-IN-Chirp3-HD-Charon" },
  { who: "to Earshot", text: "Earshot, what's happening with checkout right now?", voice: "en-IN-Chirp3-HD-Puck" },
];

const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
async function speak(text: string, voice: string): Promise<Buffer> {
  const token = (await (await auth.getClient()).getAccessToken()).token;
  const res = await fetch("https://texttospeech.googleapis.com/v1/text:synthesize", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-goog-user-project": project },
    body: JSON.stringify({ input: { text }, voice: { languageCode: "en-IN", name: voice }, audioConfig: { audioEncoding: "LINEAR16", sampleRateHertz: 16000 } }),
  });
  return Buffer.from(((await res.json()) as { audioContent: string }).audioContent, "base64").subarray(44);
}

const audioOut: Buffer[] = [];
const turns: Turn[] = [];
let toolCalls = 0;
let lineStartedAt = 0;
let firstAudioAt = 0;
const agent = new LiveAgent(
  settings,
  {
    ask: async (q) => {
      toolCalls++;
      console.log(`  tool called with: "${q}"`);
      return "[Alert] CheckoutTimeoutsHigh on checkout-api, firing for 3 minutes. [Signal 1] Jobs processed by order workers fell to zero 8 minutes ago. [Signal 6] Payments p95 latency is steady.";
    },
  },
  {
    onAudio: (pcm) => {
      if (!firstAudioAt) firstAudioAt = Date.now();
      audioOut.push(pcm);
    },
    onInterrupted: () => console.log("  (interrupted)"),
    onSpeechEnd: () => {},
    onTurn: (t) => turns.push(t),
  },
  (message, fields) => {
    if (message.startsWith("live:")) console.log(`  ${message}`, fields ? JSON.stringify(fields) : "");
  },
);

console.log(`model ${settings.model} in ${settings.location}`);
await agent.start();

for (const line of LINES) {
  const pcm = await speak(line.text, line.voice);
  console.log(`\n== ${line.who}: "${line.text}"`);
  const turnsBefore = turns.length;
  const toolsBefore = toolCalls;
  audioOut.length = 0;
  firstAudioAt = 0;
  lineStartedAt = Date.now();
  const audio = Buffer.concat([pcm, Buffer.alloc(32000)]); // the line, then a second of silence
  for (let i = 0; i < audio.length; i += 3200) {
    agent.sendAudio(audio.subarray(i, i + 3200));
    await new Promise((r) => setTimeout(r, 100));
  }
  agent.endAudio();
  await new Promise((r) => setTimeout(r, 16000)); // time to answer, if it is going to (replies stream at about real time)
  const spoke = turns.length > turnsBefore;
  const seconds = Buffer.concat(audioOut).length / 48000;
  console.log(`  result: ${spoke ? "ANSWERED" : "stayed quiet"}; tool calls ${toolCalls - toolsBefore}; ${seconds.toFixed(1)} s of audio`);
  if (spoke) {
    const t = turns.at(-1)!;
    console.log(`  heard: ${t.heard}`);
    console.log(`  said:  ${t.said}`);
    console.log(`  sources: ${t.sources.join(" ")}`);
    console.log(`  first audio ${firstAudioAt - lineStartedAt} ms after the line started`);
    writeFileSync("data/probe-live-answer.pcm", Buffer.concat(audioOut));
  }
}
agent.stop();
process.exit(0);
