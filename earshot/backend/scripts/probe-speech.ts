// Round trip through Google speech, with no microphone: Text-to-Speech says a question,
// Speech-to-Text hears it back. Proves auth, both APIs, the region, the voice and the phrase
// list (Q10: does chirp_3 get "checkout-api" right?).
//
//   npm run probe-speech
//   npm run probe-speech -- "Is the order queue still growing?"

import { writeFileSync } from "node:fs";
import { GoogleAuth } from "google-auth-library";
import { createGoogleSpeech, DEFAULT_PHRASES } from "../src/voice/google.ts";
import { speechConfigFrom } from "../src/voice/settings.ts";

const question = process.argv[2] ?? "Is it the order workers or the payments gateway? What should I check first on checkout API?";
const config = speechConfigFrom(process.env);
const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
const { stt, tts } = createGoogleSpeech({ ...config, phrases: DEFAULT_PHRASES }, auth);

console.log(`project ${config.projectId}, speech-to-text in "${config.sttLocation}" (${config.languageCode}), voice ${config.voiceName}\n`);

// 1. The voice Discord will play: Ogg Opus.
let t = Date.now();
const ogg = await tts.speak("Incident two, checkout timeouts on checkout API. Jobs processed by order workers fell to zero at sixteen thirty-six.");
console.log(`text-to-speech: ${ogg.length} bytes of ${ogg.subarray(0, 4).toString() === "OggS" ? "Ogg" : "UNKNOWN"} audio in ${Date.now() - t} ms`);
const out = process.env.PROBE_OUT ?? "data/probe-voice.ogg";
writeFileSync(out, ogg);
console.log(`  saved to ${out} (play it to hear the voice)\n`);

// 2. The same question as 16 kHz PCM, which is what Earshot sends after capturing a speaker.
const client = await auth.getClient();
const token = (await client.getAccessToken()).token;
const res = await fetch("https://texttospeech.googleapis.com/v1/text:synthesize", {
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-goog-user-project": config.projectId },
  body: JSON.stringify({
    input: { text: question },
    voice: { languageCode: "en-IN", name: "en-IN-Chirp3-HD-Charon" },
    audioConfig: { audioEncoding: "LINEAR16", sampleRateHertz: 16000 },
  }),
});
const wav = Buffer.from(((await res.json()) as { audioContent: string }).audioContent, "base64");
const pcm = wav.subarray(44); // drop the WAV header

t = Date.now();
const heard = await stt.transcribe(pcm);
console.log(`speech-to-text: ${(pcm.length / 32000).toFixed(1)} s of audio in ${Date.now() - t} ms`);
console.log(`  said:  ${question}`);
console.log(`  heard: ${heard || "(nothing)"}`);
