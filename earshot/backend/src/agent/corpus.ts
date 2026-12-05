// The corpus index: what documents exist and their metadata, read from the same
// metadata.jsonl Person A imports (contract section 3). Earshot checks every citation against
// it: an id that is not here is dropped, and "first check" must cite a runbook whose status is
// "current". Cached; refreshed every few minutes so a corpus reload is picked up.

import { GoogleAuth } from "google-auth-library";

export interface CorpusDoc {
  id: string;
  docType: "incident" | "runbook" | "ownership" | "deploy" | string;
  title: string;
  url: string;
  service: string;
  date: string;
  status?: string;
  version?: number;
  runbookId?: string;
  /** Who looks after the document (structData.owner), as recorded; a name, e.g. "arjun". */
  owner?: string;
}

export type CorpusIndex = Map<string, CorpusDoc>;

export function parseMetadata(jsonl: string): CorpusIndex {
  const index: CorpusIndex = new Map();
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as { id?: string; structData?: Record<string, unknown> };
    if (!row.id) continue;
    const s = row.structData ?? {};
    index.set(row.id, {
      id: row.id,
      docType: String(s.doc_type ?? ""),
      title: String(s.title ?? row.id),
      url: String(s.url ?? ""),
      service: String(s.service ?? ""),
      date: String(s.date ?? ""),
      ...(s.status !== undefined ? { status: String(s.status) } : {}),
      ...(s.version !== undefined ? { version: Number(s.version) } : {}),
      ...(s.runbook_id !== undefined ? { runbookId: String(s.runbook_id) } : {}),
      ...(typeof s.owner === "string" && s.owner.trim() ? { owner: s.owner.trim() } : {}),
    });
  }
  return index;
}

export interface Corpus {
  index(): Promise<CorpusIndex>;
}

export function createCorpus(
  bucket: string,
  options: { fetch?: typeof fetch; token?: () => Promise<string>; ttlMs?: number; now?: () => number } = {},
): Corpus {
  const doFetch = options.fetch ?? fetch;
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
  const token = options.token ?? (async () => (await (await auth.getClient()).getAccessToken()).token ?? "");
  const ttl = options.ttlMs ?? 5 * 60_000;
  const now = options.now ?? Date.now;
  let cached: { at: number; index: CorpusIndex } | null = null;

  return {
    async index() {
      if (cached && now() - cached.at < ttl) return cached.index;
      const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent("corpus/metadata.jsonl")}?alt=media`;
      const res = await doFetch(url, { headers: { authorization: `Bearer ${await token()}` }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) {
        if (cached) return cached.index; // keep the last good copy rather than lose verification
        throw new Error(`could not read gs://${bucket}/corpus/metadata.jsonl (${res.status})`);
      }
      cached = { at: now(), index: parseMetadata(await res.text()) };
      return cached.index;
    },
  };
}
