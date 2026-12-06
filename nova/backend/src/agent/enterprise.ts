// Gemini Enterprise streamAssist, from the backend (brief B3, path 1).
//
// Findings that shape this client (docs/open-questions.md Q1, Q3, Q4):
// - the service account earshot-server may call it (Q1);
// - the data store must be named in toolsSpec, or the assistant does not search the corpus;
// - structData filters do not work on this one-store app (Q4), so nothing is filtered here;
// - citation metadata comes back for free-form answers but not always for tightly formatted
//   ones (Q3), so callers should not depend on it: the agent asks for [doc-id] citations in the
//   text and verifies them itself.

import { GoogleAuth } from "google-auth-library";

export interface EnterpriseSettings {
  projectId: string;
  projectNumber: string;
  location: string;
  appId: string;
  dataStoreId: string;
  /**
   * Model for the answer. The assistant's default model sometimes thinks for well over a
   * minute; gemini-2.5-flash answered the briefing question in about 30 s with all five lines.
   */
  model?: string;
  /**
   * Path 2 (brief B3): the id of a custom ADK agent registered in the app (the last numeric
   * segment of its resource name). When set, the request invokes that agent through
   * `agentsSpec` and sends no toolsSpec/generationSpec (the agent has its own tools and model).
   * Unset: path 1, and the request is byte-for-byte what it always was.
   */
  agentId?: string;
}

/** The streamAssist request body. Exported so a test can pin both paths. */
export function buildRequestBody(settings: EnterpriseSettings, query: string, session?: string | null): Record<string, unknown> {
  const dataStore = `projects/${settings.projectNumber}/locations/${settings.location}/collections/default_collection/dataStores/${settings.dataStoreId}`;
  return {
    query: { text: query },
    ...(session ? { session } : {}),
    userMetadata: { timeZone: "Asia/Kolkata", preferredLanguageCode: "en" },
    ...(settings.agentId
      ? { agentsSpec: { agentSpecs: [{ agentId: settings.agentId }] } }
      : {
          // Naming the data store is what makes the assistant search TinkerCart's corpus.
          toolsSpec: { vertexAiSearchSpec: { dataStoreSpecs: [{ dataStore }] } },
          ...(settings.model ? { generationSpec: { modelId: settings.model } } : {}),
        }),
  };
}

export interface AssistReference {
  documentId: string;
  title: string;
  uri: string;
}

export interface AssistResult {
  text: string;
  /** Documents the grounding metadata pointed at, when Google returned any */
  references: AssistReference[];
  session: string | null;
  state: string;
}

export interface Enterprise {
  assist(query: string, session?: string | null): Promise<AssistResult>;
}

export class EnterpriseError extends Error {}

type Chunk = {
  answer?: {
    state?: string;
    replies?: { groundedContent?: { content?: { text?: string; thought?: boolean }; textGroundingMetadata?: { references?: { documentMetadata?: { document?: string; title?: string; uri?: string } }[] } } }[];
    assistSkippedReasons?: unknown[];
  };
  sessionInfo?: { session?: string };
};

/** Parses a streamAssist response body: a JSON array of chunks (or newline-delimited JSON). */
export function parseAssist(body: string): AssistResult {
  let chunks: Chunk[];
  try {
    const parsed = JSON.parse(body);
    chunks = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    chunks = body
      .split("\n")
      .map((l) => l.trim().replace(/^data:\s*/, ""))
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Chunk);
  }
  let text = "";
  let state = "";
  let session: string | null = null;
  const refs = new Map<string, AssistReference>();
  for (const c of chunks) {
    if (c.answer?.state) state = c.answer.state;
    if (c.sessionInfo?.session) session = c.sessionInfo.session;
    for (const r of c.answer?.replies ?? []) {
      const g = r.groundedContent;
      if (g?.content?.text && !g.content.thought) text += g.content.text;
      for (const ref of g?.textGroundingMetadata?.references ?? []) {
        const doc = ref.documentMetadata?.document ?? "";
        const documentId = doc.split("/").pop() ?? "";
        if (documentId && !refs.has(documentId)) {
          refs.set(documentId, { documentId, title: ref.documentMetadata?.title ?? documentId, uri: ref.documentMetadata?.uri ?? "" });
        }
      }
    }
  }
  return { text: text.trim(), references: [...refs.values()], session, state };
}

export function createEnterprise(
  settings: EnterpriseSettings,
  options: { fetch?: typeof fetch; token?: () => Promise<string>; timeoutMs?: number } = {},
): Enterprise {
  const host = settings.location === "global" ? "discoveryengine.googleapis.com" : `${settings.location}-discoveryengine.googleapis.com`;
  const url = `https://${host}/v1/projects/${settings.projectId}/locations/${settings.location}/collections/default_collection/engines/${settings.appId}/assistants/default_assistant:streamAssist`;
  const doFetch = options.fetch ?? fetch;
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
  const token = options.token ?? (async () => (await (await auth.getClient()).getAccessToken()).token ?? "");

  return {
    async assist(query, session) {
      const res = await doFetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await token()}`,
          "content-type": "application/json",
          "x-goog-user-project": settings.projectId,
        },
        body: JSON.stringify(buildRequestBody(settings, query, session)),
        signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
      });
      const body = await res.text();
      if (!res.ok) {
        let message = body.slice(0, 300);
        try {
          message = (JSON.parse(body) as { error?: { message?: string } }).error?.message ?? message;
        } catch {}
        throw new EnterpriseError(`streamAssist ${res.status}: ${message}`);
      }
      const result = parseAssist(body);
      if (result.state && result.state !== "SUCCEEDED") throw new EnterpriseError(`streamAssist ended ${result.state}`);
      if (!result.text) throw new EnterpriseError("streamAssist returned no answer");
      return result;
    },
  };
}
