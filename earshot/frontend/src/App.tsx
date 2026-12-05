import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, type ConfigView, type DurationStats, type IncidentDetail, type IncidentRow, type Metrics, type ReplayResult } from "./api.ts";
import { describeShare, formatDuration, formatTime, NOT_AVAILABLE, safeHref, withOffset } from "./format.ts";

const REFRESH_MS = 10_000;

/** Runs `load` now and every few seconds; keeps the last good value if a refresh fails. */
function useLoaded<T>(load: () => Promise<T>, deps: unknown[]): { value: T | null; error: string | null; reload: () => void } {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    const run = () =>
      load().then(
        (v) => alive && (setValue(v), setError(null)),
        (e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)),
      );
    void run();
    const timer = setInterval(run, REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { value, error, reload: useCallback(() => setTick((t) => t + 1), []) };
}

function useHashId(): number | null {
  const read = () => {
    const m = /^#\/incidents\/(\d+)$/.exec(window.location.hash);
    return m ? Number(m[1]) : null;
  };
  const [id, setId] = useState(read);
  useEffect(() => {
    const on = () => setId(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return id;
}

export function App() {
  const selected = useHashId();
  const [includeTests, setIncludeTests] = useState(false);
  const incidents = useLoaded(() => api.incidents(), []);
  const metrics = useLoaded(() => api.metrics(includeTests), [includeTests]);
  const config = useLoaded(() => api.config(), []);

  const refreshAll = () => {
    incidents.reload();
    metrics.reload();
  };

  return (
    <>
      <header className="top">
        <div>
          <h1>Earshot</h1>
          <span className="sub">Dashboard</span>
        </div>
        <span className="pill" title="This page is served on the machine's loopback address only, through your SSH tunnel.">
          local access only
        </span>
      </header>
      <main>
        {selected === null ? (
          <>
            <MeasurementPanel metrics={metrics.value} error={metrics.error} includeTests={includeTests} onIncludeTests={setIncludeTests} />
            <IncidentTable rows={incidents.value} error={incidents.error} showTests={includeTests} />
            <div className="two">
              <ReplayPanel config={config.value} onDone={refreshAll} />
              <ConfigPanel config={config.value} error={config.error} />
            </div>
          </>
        ) : (
          <IncidentView id={selected} />
        )}
      </main>
    </>
  );
}

// ---------------------------------------------------------------- measurement (B7)

function Stat({ label, value, note, tone }: { label: string; value: ReactNode; note?: ReactNode; tone?: "muted" }) {
  return (
    <div className="stat">
      <div className="label">{label}</div>
      <div className={`value${tone === "muted" ? " muted" : ""}`}>{value}</div>
      {note ? <div className="note">{note}</div> : null}
    </div>
  );
}

const median = (s: DurationStats) => (s.n === 0 ? NOT_AVAILABLE : formatDuration(s.medianMs));
const over = (s: DurationStats) => (s.n === 0 ? "no data yet" : `median of ${s.n} incident${s.n === 1 ? "" : "s"}`);

function MeasurementPanel(props: { metrics: Metrics | null; error: string | null; includeTests: boolean; onIncludeTests: (v: boolean) => void }) {
  const { metrics: m } = props;
  return (
    <section>
      <div className="row between">
        <h2>Measurement</h2>
        <label className="check">
          <input type="checkbox" checked={props.includeTests} onChange={(e) => props.onIncludeTests(e.target.checked)} />
          count test alerts
          {m && !props.includeTests && m.testIncidentsExcluded > 0 ? ` (${m.testIncidentsExcluded} left out)` : ""}
        </label>
      </div>
      {props.error ? <p className="error">Could not load the numbers: {props.error}</p> : null}
      {!m ? (
        <p className="muted">Loading…</p>
      ) : (
        <>
          <div className="stats">
            <Stat
              label="Briefing posted before the responder arrived"
              value={describeShare(m.briefingBeforeResponder)}
              tone={m.briefingBeforeResponder.share === null ? "muted" : undefined}
              note={`${m.briefingBeforeResponder.noResponderYet} still without a responder${
                m.briefingBeforeResponder.noBriefing ? `, ${m.briefingBeforeResponder.noBriefing} with no briefing` : ""
              }`}
            />
            <Stat label="Alert → briefing" value={median(m.alertToBriefing)} note={over(m.alertToBriefing)} tone={m.alertToBriefing.n ? undefined : "muted"} />
            <Stat label="Alert → first responder" value={median(m.alertToFirstResponder)} note={over(m.alertToFirstResponder)} tone={m.alertToFirstResponder.n ? undefined : "muted"} />
            <Stat label="Alert → first follow-up" value={median(m.alertToFirstFollowup)} note={over(m.alertToFirstFollowup)} tone={m.alertToFirstFollowup.n ? undefined : "muted"} />
          </div>
          <div className="verified">
            <h3>Alert → first verified check</h3>
            <div className="compare">
              <div>
                <div className="label">With Earshot (proxy)</div>
                <div className={`value${m.firstVerifiedCheck.earshot.n ? "" : " muted"}`}>{median(m.firstVerifiedCheck.earshot)}</div>
                <div className="note">{over(m.firstVerifiedCheck.earshot)}</div>
              </div>
              <div>
                <div className="label">Manual triage baseline</div>
                <div className={`value${m.firstVerifiedCheck.baseline.measured ? "" : " muted"}`}>
                  {m.firstVerifiedCheck.baseline.measured ? formatDuration((m.firstVerifiedCheck.baseline.seconds ?? 0) * 1000) : "not measured"}
                </div>
                <div className="note">{m.firstVerifiedCheck.baseline.measured ? `set by ${m.firstVerifiedCheck.baseline.source}` : "hand-timed, same faults, no Earshot: not done yet"}</div>
              </div>
              <div>
                <div className="label">Difference (median)</div>
                <div className={`value${m.firstVerifiedCheck.medianImprovementMs === null ? " muted" : ""}`}>
                  {m.firstVerifiedCheck.medianImprovementMs === null
                    ? "no comparison"
                    : `${m.firstVerifiedCheck.medianImprovementMs >= 0 ? "" : "−"}${formatDuration(Math.abs(m.firstVerifiedCheck.medianImprovementMs))} ${m.firstVerifiedCheck.medianImprovementMs >= 0 ? "faster" : "slower"}`}
                </div>
              </div>
            </div>
            <p className="note">
              <strong>This is a proxy.</strong> {m.firstVerifiedCheck.basisNote}
            </p>
          </div>
          <ul className="notes">
            {m.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- incidents (B6)

function StatusBadge({ row }: { row: Pick<IncidentRow, "status" | "isTest"> }) {
  return (
    <>
      <span className={`badge ${row.status}`}>{row.status}</span>
      {row.isTest ? <span className="badge test" title="Sent from this dashboard's replay button">TEST</span> : null}
    </>
  );
}

function IncidentTable({ rows, error, showTests }: { rows: IncidentRow[] | null; error: string | null; showTests: boolean }) {
  const visible = rows?.filter((r) => showTests || !r.isTest) ?? null;
  return (
    <section>
      <h2>Incidents</h2>
      {error ? <p className="error">Could not load incidents: {error}</p> : null}
      {!visible ? (
        <p className="muted">Loading…</p>
      ) : visible.length === 0 ? (
        <p className="muted">No incidents yet. Replay a test alert below, or wait for Grafana.</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>Alert</th>
                <th>Alert received</th>
                <th>Briefing posted</th>
                <th>First responder</th>
                <th>Status</th>
                <th>Discord</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((r) => {
                const href = safeHref(r.discordUrl);
                return (
                  <tr key={r.id} className={r.isTest ? "test-row" : undefined}>
                    <td>
                      <a href={`#/incidents/${r.id}`}>#{r.id}</a>
                    </td>
                    <td>
                      <a href={`#/incidents/${r.id}`}>{r.alertname}</a>
                      <div className="note">{r.service}</div>
                    </td>
                    <td title={r.timings.alertAt}>{formatTime(r.timings.alertAt)}</td>
                    <td title={r.timings.briefingPostedAt ?? ""}>
                      {withOffset(r.timings.briefingPostedAt, r.timings.alertToBriefingMs)}
                      {r.briefingKind ? <div className="note">{r.briefingKind}</div> : null}
                    </td>
                    <td title={r.timings.firstResponderSeenAt ?? ""}>
                      {r.timings.firstResponderSeenAt ? withOffset(r.timings.firstResponderSeenAt, r.timings.alertToFirstResponderMs) : <span className="muted">not yet</span>}
                      {r.timings.briefingBeforeResponder === true ? <div className="note ok">briefing was first</div> : null}
                      {r.timings.briefingBeforeResponder === false ? <div className="note warn">responder was first</div> : null}
                    </td>
                    <td>
                      <StatusBadge row={r} />
                    </td>
                    <td>{href ? <a href={href} target="_blank" rel="noreferrer noopener">open message</a> : <span className="muted">–</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function IncidentView({ id }: { id: number }) {
  const loaded = useLoaded<IncidentDetail>(() => api.incident(id), [id]);
  const d = loaded.value;
  return (
    <section>
      <p>
        <a href="#/">← All incidents</a>
      </p>
      {loaded.error && !d ? <p className="error">Could not load incident #{id}: {loaded.error}</p> : null}
      {!d ? null : (
        <>
          <div className="row between">
            <h2>
              #{d.id} {d.alertname} <span className="muted">on {d.service}</span>
            </h2>
            <div>
              <StatusBadge row={d} />{" "}
              {safeHref(d.discordUrl) ? (
                <a href={safeHref(d.discordUrl)!} target="_blank" rel="noreferrer noopener">
                  open in Discord
                </a>
              ) : null}
            </div>
          </div>
          {d.isTest ? <p className="banner">This is a test alert sent from the dashboard's replay button, not a real incident.</p> : null}

          <h3>Timeline</h3>
          <dl className="timeline">
            <dt>Alert received</dt>
            <dd>{formatTime(d.timings.alertAt)}</dd>
            <dt>Briefing posted</dt>
            <dd>{withOffset(d.timings.briefingPostedAt, d.timings.alertToBriefingMs)}</dd>
            <dt>First responder seen</dt>
            <dd>{withOffset(d.timings.firstResponderSeenAt, d.timings.alertToFirstResponderMs)}</dd>
            <dt>First follow-up</dt>
            <dd>{withOffset(d.timings.firstFollowupAt, d.timings.alertToFirstFollowupMs)} <span className="note">(the proxy for the first verified check)</span></dd>
            <dt>Resolved</dt>
            <dd>{withOffset(d.timings.resolvedAt, d.timings.alertToResolvedMs)}</dd>
          </dl>
          {d.timings.warnings.length ? <p className="warn">Left out: {d.timings.warnings.join("; ")}.</p> : null}

          <h3>Briefing</h3>
          {!d.briefing ? (
            <p className="muted">No briefing stored for this incident yet.</p>
          ) : (
            <div className="briefing">
              <p className="note">
                {d.briefing.kind}
                {d.briefing.consulting ? " · still consulting past incidents and runbooks" : ""}
              </p>
              {Object.entries(d.briefing.sections).map(([heading, lines]) => (
                <div key={heading}>
                  <h4>{heading}</h4>
                  <ul>
                    {lines.map((l, i) => (
                      <li key={i}>{l}</li>
                    ))}
                  </ul>
                </div>
              ))}
              {d.briefing.stillOpen.length ? (
                <div>
                  <h4>Still open</h4>
                  <ul>
                    {d.briefing.stillOpen.map((l, i) => (
                      <li key={i}>{l}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <h4>Sources</h4>
              {d.briefing.sources.length === 0 ? (
                <p className="muted">None.</p>
              ) : (
                <ul>
                  {d.briefing.sources.map((s, i) => {
                    const href = safeHref(s.url);
                    return (
                      <li key={i}>
                        <code>{s.tag}</code> {href ? <a href={href} target="_blank" rel="noreferrer noopener">{s.title}</a> : s.title}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          <h3>Alerts</h3>
          {d.alerts.map((a) => (
            <details key={a.fingerprint}>
              <summary>
                {a.labels.alertname ?? "alert"} · {a.status} · from {formatTime(a.startsAt)}
              </summary>
              <pre>{JSON.stringify({ labels: a.labels, annotations: a.annotations, values: a.values }, null, 2)}</pre>
              <p className="note">
                {[
                  ["rule", a.generatorUrl],
                  ["dashboard", a.dashboardUrl],
                  ["panel", a.panelUrl],
                ].map(([label, url]) => {
                  const href = safeHref(url);
                  return href ? (
                    <span key={label}>
                      <a href={href} target="_blank" rel="noreferrer noopener">{label}</a>{" "}
                    </span>
                  ) : null;
                })}
              </p>
            </details>
          ))}

          <h3>Follow-ups</h3>
          {d.turns.length === 0 ? (
            <p className="muted">Nobody has asked Earshot anything about this incident.</p>
          ) : (
            <ol className="turns">
              {d.turns.map((t, i) => (
                <li key={i}>
                  <span className="note">
                    {formatTime(t.at)} · {t.kind}
                    {t.interrupted ? " · interrupted" : ""}
                  </span>
                  <div>
                    <strong>Asked:</strong> {t.heard}
                  </div>
                  {t.said ? (
                    <div>
                      <strong>Earshot:</strong> {t.said}
                    </div>
                  ) : null}
                  {t.sources.length ? <div className="note">Sources: {t.sources.join(", ")}</div> : null}
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- replay and config (B6)

function ReplayPanel({ config, onDone }: { config: ConfigView | null; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ReplayResult | null>(null);
  const channel = config?.discord.configured ? config.discord.incidentChannelId : null;

  async function send(kind: "firing" | "resolved") {
    const warning =
      kind === "firing"
        ? `Send a TEST alert?\n\nIt goes through the real webhook and posts a real briefing, marked [TEST], in the incident channel${channel ? ` (${channel})` : ""}. Anyone watching Discord will see it.`
        : "Resolve the TEST alert?\n\nThis posts the resolved update and a report thread for the test incident in Discord.";
    if (!window.confirm(warning)) return;
    setBusy(true);
    try {
      setResult(await api.replay(kind));
    } finally {
      setBusy(false);
      onDone();
    }
  }

  return (
    <section>
      <h2>Replay test alert</h2>
      <p className="banner">
        <strong>This is a test.</strong> It sends <code>fixtures/alert-firing.json</code>, signed with the webhook secret and with fresh timestamps, through the same webhook path as Grafana. It
        posts a real message in the incident Discord channel, marked <strong>[TEST]</strong>. It has its own alert identity, so it never touches a real incident, and it is left out of the
        measurement numbers unless you count test alerts.
      </p>
      <div className="row">
        <button disabled={busy || config?.replayAvailable === false} onClick={() => void send("firing")}>
          Send test alert
        </button>
        <button className="secondary" disabled={busy || config?.replayAvailable === false} onClick={() => void send("resolved")}>
          Resolve test alert
        </button>
      </div>
      {config?.replayAvailable === false ? <p className="error">The alert fixtures are not on this machine, so replay is off.</p> : null}
      {result ? (
        <p className={result.ok ? "ok" : "error"} role="status">
          {result.ok ? result.detail : result.error}
          {result.ok && result.incidentId ? (
            <>
              {" "}
              <a href={`#/incidents/${result.incidentId}`}>View #{result.incidentId}</a>
            </>
          ) : null}
        </p>
      ) : null}
    </section>
  );
}

function ConfigPanel({ config, error }: { config: ConfigView | null; error: string | null }) {
  return (
    <section>
      <h2>Configuration</h2>
      {error ? <p className="error">Could not load settings: {error}</p> : null}
      {!config ? (
        <p className="muted">Loading…</p>
      ) : (
        <dl className="config">
          <dt>Webhook URL</dt>
          <dd>
            <code>{config.webhook.url}</code>
            <div className="note">{config.webhook.urlNote}</div>
          </dd>
          <dt>Webhook secret</dt>
          <dd>
            {config.webhook.secret} <span className="note">never shown · signature {config.webhook.signatureMode}, {config.webhook.maxSkewSeconds} s skew</span>
          </dd>
          <dt>Briefing agent</dt>
          <dd>
            {config.agent.on ? "on" : "off (briefings are from the signals alone)"}
            {config.agent.on && config.agent.dataStoreId ? <span className="note"> · data store {config.agent.dataStoreId}</span> : null}
          </dd>
          <dt>Voice</dt>
          <dd>{config.voiceMode}</dd>
          {config.discord.configured ? (
            <>
              <dt>On-call role id</dt>
              <dd>{config.discord.oncallRoleId ? <code>{config.discord.oncallRoleId}</code> : "none"}</dd>
              <dt>Also allowed (user ids)</dt>
              <dd>{config.discord.allowedUserIds.length ? config.discord.allowedUserIds.map((u) => <code key={u}>{u} </code>) : "none"}</dd>
              <dt>Incident channel</dt>
              <dd><code>{config.discord.incidentChannelId}</code></dd>
              <dt>Voice channel</dt>
              <dd><code>{config.discord.voiceChannelId}</code></dd>
              <dt>Voice log channel</dt>
              <dd><code>{config.discord.voiceLogChannelId}</code></dd>
              <dt>Server (guild)</dt>
              <dd><code>{config.discord.guildId}</code></dd>
            </>
          ) : (
            <>
              <dt>Discord</dt>
              <dd>not configured: briefings are printed to the log</dd>
            </>
          )}
          <dt>Prometheus</dt>
          <dd><code>{config.prometheusUrl}</code></dd>
          <dt>This dashboard</dt>
          <dd>
            {config.dashboard.host}:{config.dashboard.port} {config.dashboard.localOnly ? "(local only, no password)" : "(NOT local only, and has no password)"}
          </dd>
        </dl>
      )}
    </section>
  );
}
