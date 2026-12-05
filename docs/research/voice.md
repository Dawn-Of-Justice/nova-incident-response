# Research: voice on Google Cloud

Looked up 2026-12-05. Earshot captures a short spoken question as 16 kHz mono PCM and plays
the answer into Discord as Opus. **Prices were not readable** (both pricing pages returned
nothing to our fetch) — open question Q9.

## Option 1 (recommended first): three separate steps

trigger → capture → **Speech-to-Text** → agent → **Text-to-Speech** → play

### Speech-to-Text V2, model `chirp_3`

- Only in the V2 API, and only on **regional or multi-regional endpoints** (for example
  `us-speech.googleapis.com`, `eu-speech.googleapis.com`). Not on `global`.
- Recognizer path: `projects/PROJECT_ID/locations/REGION/recognizers/_`
- Languages include `en-IN` and `hi-IN` (seen under `eu`; confirm the region list in the
  console). `["auto"]` detects the language.
- Synchronous `recognize` suits audio under one minute — our case. Streaming also exists.
- REST shape. **Assembled by us and untested:** the quickstart shows this call against
  `global` with model `long` and auto decoding; the explicit decoding block comes from the
  streaming sample. `eu` is used because that is where we saw `en-IN` listed for `chirp_3`:

  ```
  POST https://eu-speech.googleapis.com/v2/projects/PROJECT_ID/locations/eu/recognizers/_:recognize
  { "config": { "explicit_decoding_config": { "encoding": "LINEAR16", "sample_rate_hertz": 16000, "audio_channel_count": 1 },
                "language_codes": ["en-IN"], "model": "chirp_3" },
    "content": "<base64 audio>" }
  ```

  `auto_decoding_config: {}` also works if we send a WAV.
- **Phrase hints:** supported (`adaptation.phrase_sets[].inline_phrase_set.phrases[].value`),
  up to 1,000 phrases; Chirp 3 ignores numeric `boost`. Put service names, runbook names and
  alert names in. Hyphenated names are untested (Q10).
- No Node sample on the pages read; the package would be `@google-cloud/speech` (v2 client),
  or call REST with `fetch`.

### Text-to-Speech, Chirp 3 HD

- Voice name: `<locale>-Chirp3-HD-<voice>`, for example `en-IN-Chirp3-HD-Kore`. 30 voices
  (Kore, Puck, Charon, Aoede, Fenrir, Leda, Orus, Zephyr, ...). `en-IN` and `hi-IN` are GA.
- **OGG_OPUS output is supported**, batch and streaming — what Discord playback wants.
- Regions: global, us, eu, asia-southeast1, europe-west2, asia-northeast1.
- Streaming synthesis exists; SSML is not supported when streaming.
- Alternative: Gemini TTS (`gemini-2.5-flash-tts`, `gemini-2.5-pro-tts`), same voice names,
  takes a style `prompt`, also OGG_OPUS. Input limit 4,000 bytes per field.
- Needs billing enabled; Gemini TTS needs `roles/aiplatform.user`.

### Where it plugs in

Earshot is being written from scratch. Define two small interfaces in `earshot/backend/src/voice/`
(`transcribe(pcm) → text`, `speak(text) → opus`) and write the Google implementations behind
them. Auth with Application Default Credentials (a service account on the server).

## Option 2 (later): Gemini Live API

One bidirectional session instead of three calls: lower latency and natural interruption.

- Models: `gemini-3.8-live` (GA, recommended), `gemini-live-2.5-flash-native-audio` (GA).
- Audio in: raw 16-bit PCM, 16 kHz — matches our capture. Audio out: raw 16-bit PCM,
  **24 kHz** — must be resampled to 48 kHz and Opus-encoded for Discord.
- Function calling is supported, so the Live model can call a `ask_incident_agent(question)`
  tool that goes to Gemini Enterprise. Grounding still comes from Gemini Enterprise.
- Built-in voice activity detection and barge-in.
- Limits: audio-only session 15 minutes; connection about 10 minutes with a `goAway` warning
  60 seconds before; resumable within 24 hours.
- `en-IN` and `hi-IN` are supported together.
- Endpoint: `wss://LOCATION-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1.LlmBidiService/BidiGenerateContent`
  with a bearer token. Only Python samples were on the pages read.

Why not first: two more moving parts (resampling, session lifetime), and the answer must
still be posted as text with sources, which the three-step pipeline produces as a matter of course.
Since nothing is built yet, B may reasonably choose Live from the start; decide in B0.

## Voice design notes for incidents

- Spoken answers are short: the conclusion and the first check. Sources are named
  ("from the August incident and runbook version 3") and the links go in the channel.
- Read numbers and identifiers the way people say them ("version three", "checkout A-P-I").
- Always post the text of a spoken answer; people join late and rooms are noisy.
- Private reply option: answer one responder by direct message instead of the room.

## Sources

- https://docs.cloud.google.com/speech-to-text/docs/models/chirp-3
- https://docs.cloud.google.com/speech-to-text/docs/transcribe-api
- https://docs.cloud.google.com/speech-to-text/docs/speech-to-text-supported-languages.md.txt
- https://docs.cloud.google.com/text-to-speech/docs/chirp3-hd
- https://docs.cloud.google.com/text-to-speech/docs/gemini-tts
- https://docs.cloud.google.com/vertex-ai/generative-ai/docs/live-api
- https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/live-api/start-manage-session.md.txt
- https://adk.dev/live/get-started/streaming-python/
