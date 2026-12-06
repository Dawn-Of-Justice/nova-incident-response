// Speech settings from the environment, with defaults that suit an Indian English team.

import type { GoogleSpeechConfig } from "./google.ts";

export function speechConfigFrom(env: NodeJS.ProcessEnv): Omit<GoogleSpeechConfig, "phrases"> {
  const projectId = env.GCP_PROJECT_ID;
  if (!projectId) throw new Error("Missing GCP_PROJECT_ID (see .env.example)");
  return {
    projectId,
    sttLocation: env.SPEECH_LOCATION || "eu",
    languageCode: env.SPEECH_LANGUAGE || "en-IN",
    voiceName: env.TTS_VOICE || "en-IN-Chirp3-HD-Kore",
  };
}
