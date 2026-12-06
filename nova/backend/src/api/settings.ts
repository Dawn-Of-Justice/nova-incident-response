// Dashboard settings from the environment (brief B6).
//
// ACCESS: the dashboard is on its own listener, bound to the loopback address, so only
// processes on the same machine can reach it. On the VM that means an SSH tunnel over IAP:
//   gcloud compute ssh earshot --zone asia-south1-a --tunnel-through-iap -- -L 8080:localhost:8080
// It has no password because nobody else can reach it. The webhook listener (0.0.0.0:3001)
// never serves the dashboard.

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { baselineFromEnv, type BaselineInput } from "../metrics/metrics.ts";

export interface DashboardSettings {
  host: string;
  port: number;
  /** Hostnames a request may name in its Host header, on top of localhost, 127.0.0.1 and [::1] (DNS-rebinding guard). */
  extraAllowedHosts: string[];
  /** The built frontend, or null when there is none (the API still works). */
  staticDir: string | null;
  /** Where alert-firing.json and alert-resolved.json are, or null when not found. */
  fixturesDir: string | null;
  baseline: BaselineInput;
}

export const DEFAULT_DASHBOARD_PORT = 8080;
export const DEFAULT_DASHBOARD_HOST = "127.0.0.1";

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost" || host.startsWith("127.");
}

function firstExisting(candidates: string[], marker: string): string | null {
  for (const dir of candidates) if (existsSync(`${dir}/${marker}`)) return dir;
  return null;
}

const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url)).replace(/[\\/]$/, "");

/**
 * Returns null when the dashboard is switched off (DASHBOARD_PORT=off). Throws on a value that
 * cannot be right, so a typo is not silently ignored (the caller logs it and carries on without
 * the dashboard: it must never take the webhook down).
 */
export function dashboardSettingsFrom(env: NodeJS.ProcessEnv, webhookPort: number): DashboardSettings | null {
  const rawPort = env.DASHBOARD_PORT?.trim() ?? "";
  if (rawPort.toLowerCase() === "off") return null;
  const port = rawPort === "" ? DEFAULT_DASHBOARD_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`DASHBOARD_PORT must be a port number or "off", got "${rawPort}"`);
  }
  if (port === webhookPort) throw new Error(`DASHBOARD_PORT ${port} is the webhook port: the dashboard needs its own listener`);

  const staticDir = env.DASHBOARD_STATIC_DIR?.trim() || firstExisting([here("../../public")], "index.html");
  const fixturesDir =
    env.DASHBOARD_FIXTURES_DIR?.trim() ||
    // /app/fixtures in the image; the repository's own fixtures/ when running from a checkout.
    firstExisting([here("../../fixtures"), here("../../../../fixtures")], "alert-firing.json");

  return {
    host: env.DASHBOARD_HOST?.trim() || DEFAULT_DASHBOARD_HOST,
    port,
    extraAllowedHosts: (env.DASHBOARD_ALLOWED_HOSTS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    staticDir,
    fixturesDir,
    baseline: baselineFromEnv(env),
  };
}
