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
  /** Where the document lives (metadata content.uri), e.g. gs://bucket/corpus/runbooks/x.html */
  uri?: string;
}

export type CorpusIndex = Map<string, CorpusDoc>;

export function parseMetadata(jsonl: string): CorpusIndex {
  const index: CorpusIndex = new Map();
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as { id?: string; structData?: Record<string, unknown>; content?: { uri?: string } };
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
      ...(row.content?.uri ? { uri: String(row.content.uri) } : {}),
    });
  }
  return index;
}

export interface Corpus {
  index(): Promise<CorpusIndex>;
}

/** Document text, for the voice runbook navigator. Separate from Corpus so the briefing agent's fakes stay small. */
export interface CorpusDocuments {
  /** The HTML of one document (cached like the index) */
  document(doc: CorpusDoc): Promise<string>;
}

/**
 * The runbook to walk for an alert's runbook_id: the version whose status is "current" (the
 * highest version if several are), never a superseded one. "none" means the corpus has no such
 * runbook at all; "superseded-only" that every version it has is superseded.
 */
export function currentRunbook(index: CorpusIndex, runbookId: string): { doc: CorpusDoc } | { missing: "none" | "superseded-only" } {
  const versions = [...index.values()].filter((d) => d.docType === "runbook" && d.runbookId === runbookId);
  const current = versions.filter((d) => d.status === "current").sort((a, b) => (b.version ?? 0) - (a.version ?? 0))[0];
  if (current) return { doc: current };
  return { missing: versions.length ? "superseded-only" : "none" };
}

/** The object name inside the bucket for a document: from its gs:// uri, else the contract's layout. */
function objectName(bucket: string, doc: CorpusDoc): string {
  const m = doc.uri?.match(/^gs:\/\/([^/]+)\/(.+)$/);
  if (m && m[1] === bucket) return m[2]!;
  const folder = { incident: "incidents", runbook: "runbooks" }[doc.docType] ?? "other";
  return `corpus/${folder}/${doc.id}.html`;
}

export function createCorpus(
  bucket: string,
  options: { fetch?: typeof fetch; token?: () => Promise<string>; ttlMs?: number; now?: () => number } = {},
): Corpus & CorpusDocuments {
  const doFetch = options.fetch ?? fetch;
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
  const token = options.token ?? (async () => (await (await auth.getClient()).getAccessToken()).token ?? "");
  const ttl = options.ttlMs ?? 5 * 60_000;
  const now = options.now ?? Date.now;
  let cached: { at: number; index: CorpusIndex } | null = null;
  const documents = new Map<string, { at: number; text: string }>();

  async function read(name: string): Promise<Response> {
    const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}?alt=media`;
    return doFetch(url, { headers: { authorization: `Bearer ${await token()}` }, signal: AbortSignal.timeout(15_000) });
  }

  return {
    async document(doc) {
      const hit = documents.get(doc.id);
      if (hit && now() - hit.at < ttl) return hit.text;
      const name = objectName(bucket, doc);
      const res = await read(name);
      if (!res.ok) {
        if (hit) return hit.text; // keep the last good copy
        throw new Error(`could not read gs://${bucket}/${name} (${res.status})`);
      }
      const text = await res.text();
      documents.set(doc.id, { at: now(), text });
      return text;
    },

    async index() {
      if (cached && now() - cached.at < ttl) return cached.index;
      const res = await read("corpus/metadata.jsonl");
      if (!res.ok) {
        if (cached) return cached.index; // keep the last good copy rather than lose verification
        throw new Error(`could not read gs://${bucket}/corpus/metadata.jsonl (${res.status})`);
      }
      cached = { at: now(), index: parseMetadata(await res.text()) };
      return cached.index;
    },
  };
}
