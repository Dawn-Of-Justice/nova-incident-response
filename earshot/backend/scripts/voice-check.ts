// Joins the incident voice channel, says one sentence with Google's voice, and leaves.
// Checks the Discord voice connection (including its encryption handshake) and playback,
// with nobody needing to talk. Join the voice channel first if you want to hear it.
//
//   npm run voice-check

import { Client, Events, GatewayIntentBits } from "discord.js";
import { loadConfig } from "../src/config.ts";
import { createGoogleSpeech, DEFAULT_PHRASES } from "../src/voice/google.ts";
import { VoiceSession } from "../src/voice/session.ts";
import { speechConfigFrom } from "../src/voice/settings.ts";

const config = loadConfig();
if (!config.discord) throw new Error("Discord is not configured in .env");
const discord = config.discord;
const log = (message: string, fields: Record<string, unknown> = {}) => console.log(message, Object.keys(fields).length ? fields : "");

const { tts } = createGoogleSpeech({ ...speechConfigFrom(process.env), phrases: DEFAULT_PHRASES });
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
const ready = new Promise<void>((resolve) => client.once(Events.ClientReady, () => resolve()));
await client.login(discord.token);
await ready;

const guild = await client.guilds.fetch(discord.guildId);
const listeners = guild.voiceStates.cache.filter((v) => v.channelId === discord.voiceChannelId && v.id !== client.user!.id).size;
console.log(`in the voice channel right now: ${listeners} ${listeners === 1 ? "person" : "people"}`);

const session = new VoiceSession({ guildId: guild.id, channelId: discord.voiceChannelId, adapterCreator: guild.voiceAdapterCreator }, log);
let t = Date.now();
const ogg = await tts.speak("Earshot voice check. If you can hear this, voice is working.");
console.log(`speech ready in ${Date.now() - t} ms`);
t = Date.now();
try {
  await session.play(ogg);
  console.log(`played to the end in ${Date.now() - t} ms`);
} finally {
  session.leave();
  await client.destroy();
}
