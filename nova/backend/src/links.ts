// Links people can open from anywhere. Grafana sends links to http://localhost:3000 (it runs on
// the world VM, private), and TinkerCart's records carry an invented wiki address. When the
// public, read-only link service (nova/links, on Cloud Run) is configured, every link Nova shows
// goes through publicUrl():
//
//   https://wiki.tinkercart.example/incidents/inc-2026-014  -> <base>/docs/inc-2026-014
//   https://wiki.tinkercart.example/runbooks/rb-x?v=3       -> <base>/docs/rb-x-v3
//   https://wiki.tinkercart.example/ownership               -> <base>/docs/own-services
//   http://localhost:3000/... (Grafana)                     -> <base>/public-dashboards/<token>
//                                                              (with the alert's time range), or
//                                                              no link until a token is set
//
// Without LINKS_BASE_URL, links are shown as they come (local development).

export interface LinkSettings {
  /** The link service, e.g. https://nova-links-....run.app (no trailing slash) */
  base?: string;
  /** The access token of Grafana's public (read-only) shop dashboard */
  grafanaPublicDashboard?: string;
}

export function linkSettingsFrom(env: Record<string, string | undefined>): LinkSettings {
  const base = env.LINKS_BASE_URL?.trim().replace(/\/+$/, "");
  const token = env.GRAFANA_PUBLIC_DASHBOARD?.trim();
  return { ...(base ? { base } : {}), ...(token ? { grafanaPublicDashboard: token } : {}) };
}

const PRIVATE_HOST = /^(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|\[::1\]|(?:[a-z0-9-]+\.)+internal)$/i;
const GRAFANA_HOST =/^https?:\/\/(?:localhost|127\.0\.0\.1|10\.160\.0\.2|\[::1\]):3000(?:\/|$)/;

/** The address to show for a link, or null when it would not open from outside (better no link). */
export function publicUrl(url: string | undefined, settings: LinkSettings = linkSettingsFrom(process.env)): string | null {
  if (!url) return null;
  const { base, grafanaPublicDashboard } = settings;
  if (!base) return url;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.hostname === "wiki.tinkercart.example") {
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts[0] === "incidents" && parts[1]) return `${base}/docs/${encodeURIComponent(parts[1])}`;
    if (parts[0] === "runbooks" && parts[1]) {
      const v = u.searchParams.get("v");
      return `${base}/docs/${encodeURIComponent(v ? `${parts[1]}-v${v}` : parts[1])}`;
    }
    if (parts[0] === "ownership") return `${base}/docs/own-services`;
    return `${base}/docs`;
  }
  if (GRAFANA_HOST.test(url)) {
    if (!grafanaPublicDashboard) return null;
    const from = u.searchParams.get("from");
    const to = u.searchParams.get("to");
    const range = from && to ? `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` : "";
    return `${base}/public-dashboards/${encodeURIComponent(grafanaPublicDashboard)}${range}`;
  }
  // Anything else on a private or local address (Prometheus at 10.160.0.2:9090, say) opens
  // nowhere outside the network: no link rather than a broken one.
  if (PRIVATE_HOST.test(u.hostname)) return null;
  return url;
}
