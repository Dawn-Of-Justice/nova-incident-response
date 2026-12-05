// One spoken question, start to finish (brief B4): listen -> transcribe -> answer -> post ->
// speak. Every step is injected, so this is tested with fakes; the bot supplies the real
// Discord voice session and Google speech.
//
// The answer is always posted as text with its sources, even if speaking it fails: people
// join late and voice rooms are noisy.

import type { Answer } from "../pipeline.ts";
import { seconds16k } from "./audio.ts";
import type { SpeechToText, TextToSpeech } from "./google.ts";
import { NoSpeechError } from "./session.ts";

export interface VoiceQuestionDeps {
  /** Joins the voice channel; done before saying "Listening", so nobody talks to an empty room */
  join(): Promise<void>;
  listen(): Promise<Buffer>;
  stt: SpeechToText;
  tts: TextToSpeech;
  ask(question: string): Promise<Answer | null>;
  play(ogg: Buffer): Promise<void>;
  /** Updates the visible status message for this question */
  status(text: string): Promise<void>;
  /** Posts the full answer, with sources */
  postAnswer(text: string): Promise<void>;
  log: (message: string, fields?: Record<string, unknown>) => void;
  now?: () => number;
}

export type VoiceOutcome = "answered" | "answered-text-only" | "no-speech" | "not-understood" | "no-incident";

const MIN_SPEECH_S = 0.4;

export async function voiceQuestion(deps: VoiceQuestionDeps): Promise<VoiceOutcome> {
  const now = deps.now ?? Date.now;
  const t0 = now();
  const ms = () => now() - t0;

  await deps.join();
  await deps.status("Listening. Ask your question in the voice channel.");
  let pcm: Buffer;
  try {
    pcm = await deps.listen();
  } catch (err) {
    if (err instanceof NoSpeechError) {
      deps.log("voice: no speech heard (muted, or no audio reached Earshot)");
      await deps.status("I didn't hear anything. Check you're not muted, run /listen again and speak after \"Listening\".");
      return "no-speech";
    }
    throw err;
  }
  const audioSeconds = Number(seconds16k(pcm).toFixed(1));
  deps.log("voice: captured", { audioSeconds });
  if (seconds16k(pcm) < MIN_SPEECH_S) {
    await deps.status("That was too short to make out. Run /listen and try again.");
    return "no-speech";
  }
  const heardAt = ms();

  await deps.status("Got it, working on it…");
  const question = (await deps.stt.transcribe(pcm)).trim();
  deps.log("voice: transcribed", { audioSeconds, characters: question.length, ms: ms() - heardAt });
  if (!question) {
    await deps.status("I couldn't make that out. Run /listen and try again.");
    return "not-understood";
  }
  await deps.status(`Heard: “${question}”`);

  const answer = await deps.ask(question);
  if (!answer) {
    await deps.status(`Heard: “${question}”. There is no incident to ask about.`);
    return "no-incident";
  }
  await deps.postAnswer(answer.text);
  const postedAt = ms();

  try {
    await deps.play(await deps.tts.speak(answer.spoken));
  } catch (err) {
    deps.log("could not speak the answer", { error: err instanceof Error ? err.message : String(err) });
    await deps.status(`Heard: “${question}”. The answer is posted; I couldn't speak it.`);
    return "answered-text-only";
  }
  deps.log("voice question answered", { audioSeconds: Number(seconds16k(pcm).toFixed(1)), heardAtMs: heardAt, postedAtMs: postedAt, spokenAtMs: ms() });
  return "answered";
}
