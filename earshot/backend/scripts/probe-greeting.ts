// Checks that Nova greets in Gemini's own voice on joining: one greet(), then what came back.
//   npm run probe-greeting
import { LiveAgent } from "../src/voice/live.ts";

const agent = new LiveAgent(
  {
    project: process.env.GCP_PROJECT_ID!,
    location: process.env.LIVE_LOCATION || "us-central1",
    model: process.env.LIVE_MODEL || "gemini-3.8-live",
    voiceName: process.env.LIVE_VOICE || "Kore",
  },
  { ask: async () => "There is no open incident right now." },
  {
    onAudio: (pcm) => void (bytes += pcm.length),
    onInterrupted: () => {},
    onSpeechEnd: () => {},
    onTurn: () => {},
    onLost: (r) => console.log("lost", r),
  },
  (message, fields) => console.log(" ", message, fields ? JSON.stringify(fields) : ""),
);
let bytes = 0;
const started = Date.now();
await agent.start();
agent.greet();
await new Promise((r) => setTimeout(r, 12_000));
console.log(`audio: ${(bytes / 48_000).toFixed(1)} s (24 kHz 16-bit), first request ${Date.now() - started} ms ago`);
agent.stop();
process.exit(0);
