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

/** Where a pull request stands: the latest review of each person counts. */
export interface PullRequestStatus {
  state: "open" | "merged" | "closed";
  /** Who merged it, or closed it without merging */
  by: string | null;
  approvedBy: string[];
  changesRequestedBy: string[];
}

export interface GitHub {
  readonly repository: string;
  createIssue(issue: { title: string; body: string; labels?: string[] }): Promise<Issue>;
  /** The default branch and its head commit. */
  head?(): Promise<{ branch: string; sha: string }>;
  /** Every file path in the tree at a commit, with sizes. */
  files?(sha: string): Promise<{ path: string; size: number }[]>;
  /** One file's text at a commit (null if missing or not text). */
  readFile?(path: string, sha: string): Promise<string | null>;
  /** A new branch from `base` with these files written in one commit. */
  commitBranch?(input: { base: string; branch: string; message: string; files: { path: string; content: string }[] }): Promise<{ sha: string }>;
  /** A pull request from `head` into `base`, with review requested from people (best effort). */
  openPullRequest?(input: { head: string; base: string; title: string; body: string; reviewers?: string[] }): Promise<Issue>;
  /** Reviews and merge state of a pull request. */
  pullRequest?(number: number): Promise<PullRequestStatus>;
}

/** The latest APPROVED / CHANGES_REQUESTED review of each person; comments do not change it, a dismissal clears it. */
export function reviewVerdicts(reviews: { user?: { login?: string } | null; state: string }[]): { approvedBy: string[]; changesRequestedBy: string[] } {
  const latest = new Map<string, string>();
  for (const r of reviews) {
    const who = r.user?.login;
    if (!who) continue;
    if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED") latest.set(who, r.state);
    else if (r.state === "DISMISSED") latest.delete(who);
  }
  const of = (state: string) => [...latest].filter(([, s]) => s === state).map(([who]) => who);
  return { approvedBy: of("APPROVED"), changesRequestedBy: of("CHANGES_REQUESTED") };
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

  async function json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = body === undefined
      ? await doFetch(`${API}${path}`, { headers: { authorization: `token ${await installationToken()}`, accept: "application/vnd.github+json", "user-agent": "nova" }, signal: AbortSignal.timeout(15_000) })
      : await call(method, path, body);
    if (!res.ok) throw new Error(`GitHub ${method} ${path.split("?")[0]}: ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
    return (await res.json()) as T;
  }
  const repo = `/repos/${settings.repository}`;

  return {
    repository: settings.repository,
    async head() {
      const r = await json<{ default_branch: string }>("GET", repo);
      const ref = await json<{ object: { sha: string } }>("GET", `${repo}/git/ref/heads/${encodeURIComponent(r.default_branch)}`);
      return { branch: r.default_branch, sha: ref.object.sha };
    },
    async files(sha) {
      const t = await json<{ tree: { path: string; type: string; size?: number }[] }>("GET", `${repo}/git/trees/${sha}?recursive=1`);
      return t.tree.filter((e) => e.type === "blob").map((e) => ({ path: e.path, size: e.size ?? 0 }));
    },
    async readFile(path, sha) {
      try {
        const c = await json<{ content?: string; encoding?: string; size: number }>("GET", `${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`);
        if (!c.content || c.encoding !== "base64") return null;
        const text = Buffer.from(c.content, "base64").toString("utf8");
        return text.includes("\u0000") ? null : text;
      } catch {
        return null;
      }
    },
    async commitBranch({ base, branch, message, files }) {
      const baseCommit = await json<{ tree: { sha: string } }>("GET", `${repo}/git/commits/${base}`);
      const tree = await json<{ sha: string }>("POST", `${repo}/git/trees`, {
        base_tree: baseCommit.tree.sha,
        tree: files.map((f) => ({ path: f.path, mode: "100644", type: "blob", content: f.content })),
      });
      const commit = await json<{ sha: string }>("POST", `${repo}/git/commits`, { message, tree: tree.sha, parents: [base] });
      await json("POST", `${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
      return { sha: commit.sha };
    },
    async openPullRequest({ head, base, title, body, reviewers }) {
      const pr = await json<{ number: number; html_url: string }>("POST", `${repo}/pulls`, { head, base, title, body, maintainer_can_modify: true });
      if (reviewers?.length) await call("POST", `${repo}/pulls/${pr.number}/requested_reviewers`, { reviewers }).catch(() => undefined);
      return { number: pr.number, url: pr.html_url };
    },
    async pullRequest(number) {
      const pr = await json<{ state: string; merged: boolean; merged_by?: { login: string } | null }>("GET", `${repo}/pulls/${number}`);
      const reviews = await json<{ user?: { login?: string } | null; state: string }[]>("GET", `${repo}/pulls/${number}/reviews?per_page=100`);
      let by: string | null = pr.merged_by?.login ?? null;
      if (pr.state === "closed" && !pr.merged) {
        const issue = await json<{ closed_by?: { login: string } | null }>("GET", `${repo}/issues/${number}`).catch(() => null);
        by = issue?.closed_by?.login ?? null;
      }
      return { state: pr.merged ? "merged" : pr.state === "closed" ? "closed" : "open", by, ...reviewVerdicts(reviews) };
    },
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
