# Open questions

Things the research could not settle. Each has an owner and a way to find out. Write the
answer here when known, with the date.

| # | Question | Why it matters | Owner | How to find out |
|---|---|---|---|---|
| Q1 | Can a plain **service account** call `streamAssist`, or must the caller be a licensed user? | The alert-time briefing runs with nobody signed in. | both, first | Try it: grant the service account `roles/discoveryengine.user` and call. The docs only describe user identities and Workload Identity Federation (which is "not per-user"). Fallback: a licensed user's OAuth refresh token held by the server. |
| Q2 | Which **edition** do we use, and what does it cost? | Business edition has no Cloud project and so no API. Seat prices were not on any page we could read. | both | Console → Gemini Enterprise → Plans & billing. A 30-day free trial exists; pay-as-you-go has no licence fee. Check whether the $100 credits apply. **Partly answered 2026-12-05:** the app was created in `hackathon-510415` (location `global`, company name TinkerCart) with a 30-day free trial licence, so nothing is billed until about 4 Jan 2027. Before then, if the extended deadline runs past it: buy a licence or move to pay-as-you-go (trials cannot use pay-as-you-go). |
| Q3 | Do **citations** really come back from `streamAssist` for our data store? | Every example in the guide shows an empty `groundedContent`. The reference defines `textGroundingMetadata`, but we have not seen it filled. | B | First real call against A's six documents. If empty, try path 2 (ADK grounding metadata). |
| Q4 | Does a **filter on `structData`** work through `toolsSpec.vertexAiSearchSpec.filter`? | Needed to pick the current runbook and exclude superseded ones. Filter syntax is documented for search, assumed for assist. | B, with A marking fields indexable | One call with `structData.status: ANY("current")`. |
| Q5 | Exact string Grafana signs for the **HMAC** | The docs read ambiguously (`timestamp:body` vs body). | A sends, B verifies | One real webhook; try both. |
| Q6 | Is **HTML** the right source format, and is `text/plain` accepted? | Markdown is not a supported type. | A | Import one of each and query. |
| Q7 | Indexing time for ~30 documents | Sets how early A must reload before a joint run. | A | Time the first import. |
| Q8 | Can a **registered custom agent** be invoked from the backend with `agentsSpec.agentId`? | Needed for path 2. The field exists in the reference; the flow is untested. | B | After path 1 works. |
| Q9 | Google speech **prices** and free tier | The pricing pages returned nothing to our fetch. | B | Open them in a browser. |
| Q10 | Does `chirp_3` recognise hyphenated names like `checkout-api` from a phrase list? | Follow-ups name services. | B | Record five test questions. **Partly answered 2026-12-05:** with the phrase list, a synthetic en-IN question ("…order workers or the payments gateway? What should I check first on checkout API?") came back word for word (`npm run probe-speech`, `eu`, chirp_3, about 3.5 s). Still to do: real voices, accents and a noisy room. |
| Q11 | Are both of us **eligible**, and were we **shortlisted**? | Working professionals in India, work email; only shortlisted teams submit. | team lead | Hack2skill dashboard and email. |
| Q13 | What is the **new deadline** for the prototype? | The event page said development closes 6 Dec; we expect an extension and are planning the full build on that basis. The milestones need a date to be sized against. | team lead | Hack2skill dashboard and email; write the date here when announced. |
| Q12 | How does a spoken question start: a "listen" button, a wake word, or a Gemini Live session? | Earshot is written from scratch (decided 2026-12-05; the earlier code is not reused), so this is open again. | B | Choose in B0; start with the button unless Live is chosen outright. |
