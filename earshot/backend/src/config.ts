// Reads settings from the environment once, at start-up.

export type SignatureMode = "timestamp" | "body";

export interface DiscordConfig {
  applicationId: string;
  token: string;
  guildId: string;
  incidentChannelId: string;
  voiceChannelId: string;
  allowedUserIds: string[];
}

export interface Config {
  port: number;
  dbPath: string;
  prometheusUrl: string;
  grafana: {
    secret: string;
    signatureMode: SignatureMode;
    maxSkewSeconds: number;
  };
  /** null when the Discord settings are not filled in: Earshot then logs briefings instead. */
  discord: DiscordConfig | null;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing environment variable ${name} (see .env.example)`);
  return value;
}

function signatureMode(value: string | undefined): SignatureMode {
  if (value === undefined || value === "" || value === "timestamp") return "timestamp";
  if (value === "body") return "body";
  throw new Error(`GRAFANA_SIGNATURE_MODE must be "timestamp" or "body", got "${value}"`);
}

const DISCORD_KEYS = [
  "DISCORD_APPLICATION_ID",
  "DISCORD_BOT_TOKEN",
  "DISCORD_GUILD_ID",
  "DISCORD_INCIDENT_CHANNEL_ID",
  "DISCORD_VOICE_CHANNEL_ID",
  "DISCORD_ALLOWED_USER_IDS",
] as const;

function discord(env: NodeJS.ProcessEnv): DiscordConfig | null {
  const missing = DISCORD_KEYS.filter((k) => !env[k]);
  if (missing.length === DISCORD_KEYS.length) return null;
  if (missing.length > 0) throw new Error(`Discord is half configured; missing ${missing.join(", ")}`);
  return {
    applicationId: env.DISCORD_APPLICATION_ID!,
    token: env.DISCORD_BOT_TOKEN!,
    guildId: env.DISCORD_GUILD_ID!,
    incidentChannelId: env.DISCORD_INCIDENT_CHANNEL_ID!,
    voiceChannelId: env.DISCORD_VOICE_CHANNEL_ID!,
    allowedUserIds: env.DISCORD_ALLOWED_USER_IDS!.split(",").map((s) => s.trim()).filter(Boolean),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 3001),
    dbPath: env.EARSHOT_DB_PATH ?? "data/earshot.sqlite",
    prometheusUrl: env.PROMETHEUS_URL ?? "http://localhost:9090",
    grafana: {
      secret: required(env, "GRAFANA_WEBHOOK_SECRET"),
      signatureMode: signatureMode(env.GRAFANA_SIGNATURE_MODE),
      maxSkewSeconds: Number(env.GRAFANA_MAX_SKEW_S ?? 300),
    },
    discord: discord(env),
  };
}
