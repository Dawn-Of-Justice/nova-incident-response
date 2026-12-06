// GitHub, as the "tinkerbotics-nova" GitHub App (docs/github-app.md): read and write on one
// repository (TinkerCart's), nothing else. Signs a short JWT with the app's private key, trades
// it for an installation token (valid an hour, cached until a minute before), and files issues.
// Nova only files what a second on-call engineer approved; it never merges or deploys.

import { createSign } from "node:crypto";

export interface GitHubSettings {
  appId: string;
  installationId: string;
  /** PEM, from Secret Manager (sm://earshot-github-app-key) */
  privateKey: string;
  /** owner/name, e.g. Dawn-Of-Justice/tinkercart */
  repository: string;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface Issue {
  number: number;
  url: string;
}

export interface GitHub {
  readonly repository: string;
  createIssue(issue: { title: string; body: string; labels?: string[] }): Promise<Issue>;
}

const API = "https://api.github.com";

function jwt(appId: string, privateKey: string, nowS: number): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  // Issued a minute early: GitHub rejects tokens "from the future" if clocks drift.
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: nowS - 60, exp: nowS + 540, iss: appId })}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(privateKey).toString("base64url");
  return `${unsigned}.${signature}`;
}

export function createGitHubApp(settings: GitHubSettings): GitHub {
  const doFetch = settings.fetch ?? fetch;
  const now = settings.now ?? Date.now;
  let token: { value: string; until: number } | null = null;

  async function installationToken(): Promise<string> {
    if (token && now() < token.until) return token.value;
    const res = await doFetch(`${API}/app/installations/${settings.installationId}/access_tokens`, {
      method: "POST",
      headers: { authorization: `Bearer ${jwt(settings.appId, settings.privateKey, Math.floor(now() / 1000))}`, accept: "application/vnd.github+json", "user-agent": "nova" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`GitHub app token: ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
    const body = (await res.json()) as { token: string; expires_at: string };
    token = { value: body.token, until: Date.parse(body.expires_at) - 60_000 };
    return token.value;
  }

  async function call(method: string, path: string, body: unknown): Promise<Response> {
    return doFetch(`${API}${path}`, {
      method,
      headers: { authorization: `token ${await installationToken()}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "nova" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  }

  return {
    repository: settings.repository,
    async createIssue({ title, body, labels }) {
      let res = await call("POST", `/repos/${settings.repository}/issues`, { title, body, ...(labels?.length ? { labels } : {}) });
      // Labels the app may not create are not worth losing the issue over.
      if (res.status === 422 && labels?.length) res = await call("POST", `/repos/${settings.repository}/issues`, { title, body });
      if (!res.ok) throw new Error(`GitHub issue: ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
      const issue = (await res.json()) as { number: number; html_url: string };
      return { number: issue.number, url: issue.html_url };
    },
  };
}
