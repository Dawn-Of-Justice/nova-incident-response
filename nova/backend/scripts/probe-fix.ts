// Dry run of the code-fix agent against the real TinkerCart repository: investigates, prints the
// outcome, opens nothing. Usage: node scripts/probe-fix.ts [model] [location]
import { execSync } from "node:child_process";
import { createGitHubApp } from "../src/changes/github.ts";
import { geminiFixModel, investigate } from "../src/changes/fixer.ts";
const key = execSync("gcloud secrets versions access latest --secret earshot-github-app-key --project hackathon-510415", { encoding: "utf8" });
const github = createGitHubApp({ appId: "6084872", installationId: "189690332", privateKey: key, repository: "Dawn-Of-Justice/tinkercart" });
const model = process.argv[2] ?? "gemini-3.1-pro-preview";
const t = Date.now();
const out = await investigate({
  github,
  model: geminiFixModel({ project: "hackathon-510415", location: process.argv[3] ?? "global", model }),
  request: "fix the checkout errors",
  facts: [
    "CheckoutErrorsHigh on checkout-api: more than 5% of orders failing with a 5xx other than 504. [Alert]",
    "Checkout error share rose from 0% to 30% at 18:12 UTC, right after checkout-api v42 was deployed. [Signal 3]",
    "checkout-api log: POST /orders 500 TypeError: Cannot read properties of undefined (reading 'currency') at applyPricingRules (pricing-rules.js:88). [Alert]",
  ],
  log: (m, f) => console.log("  log:", m, JSON.stringify(f ?? {})),
});
console.log(model, "seconds:", Math.round((Date.now() - t) / 1000), "outcome:", out.kind, "read:", out.read.join(", "));
console.log(out.kind === "none" ? `reason: ${out.reason}\nsuggestion: ${out.suggestion}` : `title: ${out.proposal.title}\nfiles: ${out.proposal.files.map((f) => f.path).join(", ")}\ndiagnosis: ${out.proposal.diagnosis.slice(0, 500)}`);
