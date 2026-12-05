// Secrets from Google Secret Manager. In production no secret is on disk or in the image: an
// environment value of the form `sm://<secret-name>` is replaced at start-up by the latest
// version of that secret in GCP_PROJECT_ID, read as the service account Earshot runs as.
//
//   DISCORD_BOT_TOKEN=sm://earshot-discord-bot-token
//
// Locally, plain values in .env keep working unchanged.

import { GoogleAuth } from "google-auth-library";

const PREFIX = "sm://";

export type Fetch = typeof fetch;

export async function resolveSecrets(
  env: NodeJS.ProcessEnv,
  options: { fetch?: Fetch; token?: () => Promise<string> } = {},
): Promise<string[]> {
  const wanted = Object.entries(env).filter(([, v]) => typeof v === "string" && v.startsWith(PREFIX));
  if (wanted.length === 0) return [];

  const project = env.GCP_PROJECT_ID;
  if (!project) throw new Error("GCP_PROJECT_ID is needed to read secrets from Secret Manager");
  const doFetch = options.fetch ?? fetch;
  const token =
    options.token ??
    (async () => {
      const client = await new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] }).getClient();
      return (await client.getAccessToken()).token ?? "";
    });
  const bearer = await token();

  const resolved: string[] = [];
  for (const [key, value] of wanted) {
    const name = value!.slice(PREFIX.length);
    if (!/^[A-Za-z0-9_-]{1,255}$/.test(name)) throw new Error(`${key}: "${name}" is not a Secret Manager secret name`);
    const res = await doFetch(
      `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${name}/versions/latest:access`,
      { headers: { authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(10_000) },
    );
    const body = (await res.json().catch(() => null)) as { payload?: { data?: string }; error?: { message?: string } } | null;
    if (!res.ok || !body?.payload?.data) {
      throw new Error(`${key}: could not read secret "${name}" (${res.status} ${body?.error?.message ?? "no payload"})`);
    }
    env[key] = Buffer.from(body.payload.data, "base64").toString("utf8").trim();
    resolved.push(key);
  }
  return resolved;
}
