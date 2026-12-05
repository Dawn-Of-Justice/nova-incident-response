// One streamAssist call that answers three open questions at once:
//   Q1  Can the server's identity (a service account) call streamAssist?   -> HTTP status
//   Q3  Do citations come back filled for our data store?                    -> references
//   Q4  Does a structData filter work through vertexAiSearchSpec.filter?    -> --filter
//
// Usage (from earshot/backend, with .env filled in):
//   npm run probe -- "Why would checkout time out while the order queue grows?"
//   npm run probe -- "current runbook for checkout timeouts" --filter 'structData.status: ANY("current")'
//   npm run probe -- "..." --raw      # also print every raw chunk
//
// Request and response shapes: docs/research/gemini-enterprise.md section 3.

import { GoogleAuth } from "google-auth-library";

function env(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. Fill in earshot/backend/.env (see .env.example).`);
    process.exit(2);
  }
  return value;
}

const args = process.argv.slice(2);
const raw = args.includes("--raw");
const filterAt = args.indexOf("--filter");
const filter = filterAt >= 0 ? args[filterAt + 1] : undefined;
const question = args.find((a, i) => !a.startsWith("--") && !(filterAt >= 0 && i === filterAt + 1)) ??
  "Checkout p95 latency is above 2 seconds and the order queue is growing. Have we seen this before, and what should be checked first?";

const projectId = env("GCP_PROJECT_ID");
const projectNumber = env("GCP_PROJECT_NUMBER");
const location = process.env.GE_LOCATION || "global";
const appId = env("GE_APP_ID");
const dataStoreId = env("GE_DATA_STORE_ID");

const host = location === "global" ? "discoveryengine.googleapis.com" : `${location}-discoveryengine.googleapis.com`;
const endpoint = `https://${host}/v1/projects/${projectId}/locations/${location}/collections/default_collection/engines/${appId}/assistants/default_assistant:streamAssist`;
const dataStore = `projects/${projectNumber}/locations/${location}/collections/default_collection/dataStores/${dataStoreId}`;

const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
const client = await auth.getClient();
const token = (await client.getAccessToken()).token;

// Ask Google whose token this is, rather than guessing from the credentials file: with
// impersonation the file is the user's, but the calls are made as the service account.
const info = (await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${token}`)
  .then((r) => r.json())
  .catch(() => ({}))) as { email?: string };
// Borrowed (impersonated) tokens carry no email; the target is in the client instead.
const target = (client as { targetPrincipal?: string }).targetPrincipal;
const identity = info.email ?? target ?? "(unknown: Google did not say)";
const isServiceAccount = identity.endsWith(".gserviceaccount.com");

console.log("== Who is calling (Q1)");
console.log(`   identity: ${identity}${isServiceAccount ? "  (service account)" : ""}`);
if (!isServiceAccount) {
  console.log("   NOTE: this run does not answer Q1, which is about a service account. Sign in with");
  console.log("   gcloud auth application-default login --impersonate-service-account <earshot-server email>");
}
console.log(`   endpoint: ${endpoint}`);
console.log(`   filter:   ${filter ?? "(none)"}`);
console.log(`   question: ${question}\n`);

const body = {
  query: { text: question },
  userMetadata: { timeZone: "Asia/Kolkata", preferredLanguageCode: "en" },
  toolsSpec: {
    vertexAiSearchSpec: {
      // One store in the app: dataStoreSpecs is ignored there, so the filter goes top-level.
      dataStoreSpecs: [{ dataStore }],
      ...(filter ? { filter } : {}),
    },
  },
};

const started = Date.now();
const res = await fetch(endpoint, {
  method: "POST",
  headers: {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "x-goog-user-project": projectId,
  },
  body: JSON.stringify(body),
});
const text = await res.text();
console.log(`== HTTP ${res.status} in ${Date.now() - started} ms`);
if (!res.ok) {
  console.log(text);
  console.log("\nQ1 hint: 403 PERMISSION_DENIED or a licence error means this identity cannot call streamAssist.");
  console.log("Try roles/discoveryengine.user + roles/serviceusage.serviceUsageConsumer, then the fallback in docs/open-questions.md.");
  process.exit(1);
}

// REST streaming returns a JSON array of chunks; be lenient about newline-delimited JSON too.
type Chunk = Record<string, any>;
let chunks: Chunk[];
try {
  const parsed = JSON.parse(text);
  chunks = Array.isArray(parsed) ? parsed : [parsed];
} catch {
  chunks = text.split("\n").map((l) => l.trim().replace(/^data:\s*/, "")).filter(Boolean).map((l) => JSON.parse(l));
}
if (raw) console.log(JSON.stringify(chunks, null, 2));

let answer = "";
let state = "";
let session = "";
const references: any[] = [];
const segments: any[] = [];
const skipped: unknown[] = [];
for (const chunk of chunks) {
  const a = chunk.answer ?? {};
  if (a.state) state = a.state;
  if (a.assistSkippedReasons) skipped.push(...a.assistSkippedReasons);
  for (const reply of a.replies ?? []) {
    const g = reply.groundedContent ?? {};
    if (g.content?.text && !g.content.thought) answer += g.content.text;
    const meta = g.textGroundingMetadata;
    if (meta?.references) references.push(...meta.references);
    if (meta?.segments) segments.push(...meta.segments);
  }
  if (chunk.sessionInfo?.session) session = chunk.sessionInfo.session;
}

console.log(`   chunks: ${chunks.length}, final state: ${state || "(none)"}`);
if (skipped.length) console.log(`   skipped reasons: ${JSON.stringify(skipped)}`);
console.log(`   session: ${session || "(none returned)"}\n`);
console.log("== Answer\n" + (answer || "(empty)") + "\n");

console.log(`== Citations (Q3): ${references.length} references, ${segments.length} segments`);
references.forEach((r, i) => {
  const m = r.documentMetadata ?? {};
  console.log(`   [${i}] ${m.title ?? "(no title)"}  ${m.uri ?? ""}  ${m.document ?? ""}`);
});
segments.slice(0, 10).forEach((s) => {
  console.log(`   segment ${s.startIndex}-${s.endIndex} -> refs ${JSON.stringify(s.referenceIndices)} score ${s.groundingScore ?? "?"}`);
});
if (references.length === 0) {
  console.log("\n   No citations. If this holds for a question the documents clearly answer, Q3 fails:");
  console.log("   cite by document id ourselves (milestone 1, step 1), or move to path 2.");
}
