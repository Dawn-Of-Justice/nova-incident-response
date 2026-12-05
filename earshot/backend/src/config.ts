// Reads settings from the environment once, at start-up.

export type SignatureMode = "timestamp" | "body";

export interface Config {
  port: number;
  dbPath: string;
  prometheusUrl: string;
  grafana: {
    secret: string;
    signatureMode: SignatureMode;
    maxSkewSeconds: number;
  };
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
  };
}
