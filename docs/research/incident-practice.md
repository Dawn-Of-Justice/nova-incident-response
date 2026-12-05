# Research: how real incidents are run and written up

Looked up 2026-12-05 from Google's SRE books, PagerDuty's incident response guide and the
danluu/post-mortems list. Used for two things: making Person A's corpus realistic, and
deciding what Person B's briefing, handoff and postmortem features should contain.

## What a postmortem contains

**Google's example postmortem:** date, authors, status, summary; impact; root causes;
trigger; resolution; detection; action items (each with type — mitigate, prevent, process —
owner, ticket id, done or to do); lessons learned (what went well, what went wrong, where we
got lucky); a minute-by-minute timeline in UTC; supporting links.

**PagerDuty's template:** overview; what happened; contributing factors; resolution
(temporary and long-term); impact with exact numbers; responders; timeline (time, event,
data link); how did we do; action items as tickets; internal and external messaging.

## What makes real records messy (copy this into the corpus)

- Timelines include dead ends: a wrong calculation, a change that was reverted, a
  coincidental event that looked related.
- The first suspect is often wrong (commonly "the last deploy") and the fix comes from
  another direction.
- Trigger and root cause are different things ("traffic spike" vs "latent bug + leak").
- Detection is usually an automated alert, sometimes a customer.
- Action items are partly done, partly open, and some were re-scoped later.
- Quality varies by author; the live incident document "can be messy, but must be functional".
- Tone is blameless: what the system allowed, not who erred.

## Roles and handoff

- **Incident commander:** holds the overall state, assigns work, owns every role not delegated.
- **Operations lead:** the only people changing the system.
- **Communications lead:** periodic updates to everyone else.
- **Planning lead:** tickets, handoffs, tracking what was changed so it can be undone.
- PagerDuty adds a **deputy**, a **scribe** (keeps the timeline live), **subject matter
  experts** who report in Condition / Actions / Needs form, and **liaisons**.
- One person can hold several roles in a small incident.
- **Handoff:** explicit, acknowledged out loud ("you are now the incident commander, okay?"),
  with a briefing first and everyone told who leads now. Earshot's handoff feature should
  produce exactly that briefing: state, decisions and why, owners, open checks, what was
  changed.

Earshot is, in these terms, a scribe and a first-pass subject matter expert. It never takes
the operations role: it does not change the system.

## What a runbook entry contains

Per the SRE workbook: the alert's meaning, severity and impact; debugging suggestions; and
possible mitigations. It should be updated whenever the alert fires. If a runbook is a
fixed list of commands, it should have been automated. Pages should link to the relevant
dashboards.

Corpus runbook template for Person A:

```
Title, runbook id, version, status (current/superseded), owner, effective date
What this alert means / customer impact
First checks (ordered)           <- some marked "confirm with a human before continuing"
Mitigations (with when NOT to use each)
Escalation (who, when)
Change note (what changed from the previous version and why)
```

## Numbers worth quoting

- Response-time expectations vary by impact: about 5 minutes for a revenue-affecting outage,
  30 minutes for a stuck batch, a ticket in working hours for the rest.
- A healthy on-call sees at most about two incidents per 12-hour shift.
- 99.99% availability leaves about 15 minutes of downtime per quarter — the time spent
  gathering context at the start is a large share of that budget.
- The workbook says playbooks reduce stress, time to repair and human error, without
  putting a number on it. We should measure our own.

(The second half of the workbook chapter reached us only as a summary; check figures before
putting them on a slide.)

## Metrics for our measurement

Standard usage, not defined in the sources:

- **Time to acknowledge:** alert → a human acknowledges.
- **Time to detect:** failure starts → detected.
- **Time to mitigate:** failure starts → customer impact stops.
- **Time to repair / recover:** ambiguous; say which.
- **Ours:** alert → first *verified* check (the engineer looks at the right signal), with and
  without Earshot; and the share of incidents where the briefing was there first.

## Failure patterns from public postmortems

Patterns only — write original records. Links as listed by danluu/post-mortems; entries
marked * came from a summary and should be checked before citing.

| Pattern | Example |
|---|---|
| Queue stops being drained after a deploy | CircleCI, Nov 2021 — schema change stopped job scheduling: https://discuss.circleci.com/t/incident-report-november-8-2021-jobs-stuck-in-a-not-running-state/41890 |
| Queue backlog after a broker upgrade * | CircleCI, May 2021 — consumer timeout dropped workers |
| Bad config push without staged rollout | Cloudflare, Dec 2025: https://blog.cloudflare.com/5-december-2025-outage/ |
| Health checks wrong after a config change | GitHub, Aug 2024: https://github.blog/news-insights/company-news/github-availability-report-august-2024/ |
| Background-job writes failing | GitHub, Oct 2020: https://github.blog/news-insights/company-news/github-availability-report-october-2020/ |
| Bad deploy amplified by client retries | crates.io, Jul 2023: https://blog.rust-lang.org/inside-rust/2023/07/21/crates-io-postmortem.html |
| Retries with payment side effects * | Twilio, 2013 — billing retried charges after a failover |
| Connection pool exhaustion * | incident.io — short transactions held pool connections |
| Retry storm without backoff * | Spotify, 2013 |
| Dependency slowdown takes down callers * | BBC Online, 2014 |
| Expired certificate * | Mozilla add-ons, 2019 |
| Full disk from unbounded logs * | Tarsnap |

These map onto our faults: `workers-stall` (queue not drained), `bad-deploy`,
`db-pool-exhausted`, `payments-slow` (dependency slowdown), `novel-disk-full`.

## Sources

- https://sre.google/sre-book/example-postmortem/
- https://sre.google/sre-book/postmortem-culture/
- https://sre.google/sre-book/managing-incidents/
- https://sre.google/workbook/on-call/
- https://docs.pagerduty.com/ops-guides/incident-response-guide/different-roles
- https://docs.pagerduty.com/ops-guides/incident-response-guide/postmortem-template
- https://github.com/danluu/post-mortems
