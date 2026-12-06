// Live check of "what changed?": TinkerCart's deploy history and checkout-api's errors, as the
// briefing would show them. Read-only. Usage: node scripts/probe-changes.ts [service] [minutes]
import { execSync } from "node:child_process";
import { createDeploysClient, createLogsClient, gatherChanges } from "../src/evidence/changes.ts";
const token = execSync("gcloud secrets versions access latest --secret tinkercart-world-token --project hackathon-510415", { encoding: "utf8" }).trim();
const service = process.argv[2] ?? "checkout-api";
const minutes = Number(process.argv[3] ?? 60);
const out = await gatherChanges({
  incident: { service, startedAt: new Date(Date.now() - minutes * 60_000).toISOString(), resolvedAt: null },
  deploys: createDeploysClient({ url: process.env.WORLD_URL ?? "http://localhost:18081", token }),
  logs: createLogsClient({ project: "hackathon-510415" }),
  nowMs: Date.now(),
  budgetMs: 8_000,
});
console.log(out.lines.join("\n") || "(nothing)");
console.log("sources:", out.sources.map((s) => s.tag).join(" "));
