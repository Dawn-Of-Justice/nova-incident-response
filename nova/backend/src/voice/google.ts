// Google speech, behind two small interfaces (brief B4) so the voice code never depends on a
// provider: transcribe(pcm) -> text, speak(text) -> Opus audio.
//
// - Speech-to-Text V2, model chirp_3. Only on regional endpoints, not global
//   (docs/research/voice.md). A phrase list of our own names helps it hear "checkout-api".
// - Text-to-Speech, Chirp 3 HD voices, OGG_OPUS output: Discord plays that with no ffmpeg.
//
// Auth: Application Default Credentials (earshot-server; impersonated locally, attached
// when deployed). Plain REST with fetch: no extra client libraries.

import { GoogleAuth } from "google-auth-library";

export interface SpeechToText {
  /** 16 kHz, mono, signed 16-bit little-endian PCM in; the words heard out ("" if none). */
  transcribe(pcm16kMono: Buffer): Promise<string>;
}

export interface TextToSpeech {
  /** Text in; an Ogg Opus file out. */
  speak(text: string): Promise<Buffer>;
}

export interface GoogleSpeechConfig {
  projectId: string;
  /** Speech-to-Text region for chirp_3, e.g. "eu" or "us" */
  sttLocation: string;
  languageCode: string;
  /** e.g. en-IN-Chirp3-HD-Kore */
  voiceName: string;
  phrases: string[];
}

export class SpeechError extends Error {}

/** Names a responder will say that a general model may mishear. */
export const DEFAULT_PHRASES = [
  "Nova",
  "Earshot",
  "TinkerCart",
  "checkout-api",
  "order-queue",
  "order-workers",
  "orders-db",
  "payments-gateway",
  "checkout API",
  "order queue",
  "order workers",
  "orders DB",
  "payments gateway",
  "runbook",
  "queue depth",
  "p95",
  "CheckoutTimeoutsHigh",
  "rollback",
  "deploy",
];

export function createGoogleSpeech(config: GoogleSpeechConfig, auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] })) {
  async function call(url: string, body: unknown): Promise<any> {
    const client = await auth.getClient();
    const token = (await client.getAccessToken()).token;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-goog-user-project": config.projectId,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await res.json().catch(() => null)) as { error?: { message?: string; status?: string } } | null;
    if (!res.ok) throw new SpeechError(`${res.status} ${json?.error?.status ?? ""}: ${json?.error?.message ?? "no details"}`.trim());
    return json;
  }

  const sttHost = config.sttLocation === "global" ? "speech.googleapis.com" : `${config.sttLocation}-speech.googleapis.com`;
  const recognizeUrl = `https://${sttHost}/v2/projects/${config.projectId}/locations/${config.sttLocation}/recognizers/_:recognize`;
  const voiceLanguage = config.voiceName.split("-").slice(0, 2).join("-");

  const stt: SpeechToText = {
    async transcribe(pcm) {
      if (pcm.length === 0) return "";
      const result = await call(recognizeUrl, {
        config: {
          explicitDecodingConfig: { encoding: "LINEAR16", sampleRateHertz: 16000, audioChannelCount: 1 },
          languageCodes: [config.languageCode],
          model: "chirp_3",
          ...(config.phrases.length
            ? { adaptation: { phraseSets: [{ inlinePhraseSet: { phrases: config.phrases.map((value) => ({ value })) } }] } }
            : {}),
        },
        content: pcm.toString("base64"),
      });
      const results = (result?.results ?? []) as { alternatives?: { transcript?: string }[] }[];
      return results
        .map((r) => r.alternatives?.[0]?.transcript?.trim() ?? "")
        .filter(Boolean)
        .join(" ");
    },
  };

  const tts: TextToSpeech = {
    async speak(text) {
      const result = await call("https://texttospeech.googleapis.com/v1/text:synthesize", {
        input: { text },
        voice: { languageCode: voiceLanguage, name: config.voiceName },
        audioConfig: { audioEncoding: "OGG_OPUS" },
      });
      if (!result?.audioContent) throw new SpeechError("Text-to-Speech returned no audio");
      return Buffer.from(result.audioContent, "base64");
    },
  };

  return { stt, tts };
}
