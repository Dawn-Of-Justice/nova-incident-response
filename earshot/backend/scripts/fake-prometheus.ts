// A stand-in for Person A's Prometheus: answers /api/v1/query_range with series shaped like
// the world's faults (brief A3), so the evidence step can be built and tested without the
// world. Used by the tests, and runnable on its own:
//
//   npm run fake-prometheus -- workers-stall      # or payments-slow, healthy
//
// It serves on port 9090 (contract) as if the alert started firing when it was launched.
// The shapes are our guess at what the real world will show; compare them at joint run 1.

import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";

/** Value of the metric a query asks for at time t (Unix seconds), or null for no sample. */
export type Scenario = (query: string, tS: number) => number | null;

// Deterministic wobble so the lines look lived-in but tests stay repeatable.
function jitter(tS: number, amplitude: number): number {
  return amplitude * Math.sin(tS / 37) * Math.cos(tS / 11);
}

type Metric = "payments_p95" | "jobs_processed" | "queue_depth" | "checkout_p95" | "checkout_failing" | "db_pool";

function metricOf(query: string): Metric | null {
  // Most specific first: the payments histogram also contains "request_duration".
  if (query.includes("payments_request_duration")) return "payments_p95";
  if (query.includes("worker_jobs_processed_total")) return "jobs_processed";
  if (query.includes("queue_depth")) return "queue_depth";
  if (query.includes("http_requests_total") && query.includes("5..")) return "checkout_failing";
  if (query.includes("http_request_duration")) return "checkout_p95";
  if (query.includes("db_pool")) return "db_pool";
  return null;
}

type Shape = (t: number) => number;

function scenario(shapes: Record<Metric, Shape>): Scenario {
  return (query, t) => {
    const metric = metricOf(query);
    return metric ? Math.max(0, shapes[metric](t)) : null;
  };
}

const healthyShapes: Record<Metric, Shape> = {
  payments_p95: (t) => 0.4 + jitter(t, 0.03),
  jobs_processed: (t) => 5 + jitter(t, 0.4),
  queue_depth: (t) => 2 + jitter(t, 2),
  checkout_p95: (t) => 0.18 + jitter(t, 0.02),
  checkout_failing: () => 0.002,
  db_pool: (t) => 0.3 + jitter(t, 0.02),
};

export function healthy(): Scenario {
  return scenario(healthyShapes);
}

/**
 * workers-stall: workers stop taking jobs 5 minutes before the alert fires. Jobs processed
 * drop to zero, the queue grows at the order rate, and checkout (which waits for its order)
 * hits its 10-second timeout 30 seconds later. Payments are untouched.
 */
export function workersStall(alertStartS: number): Scenario {
  const stall = alertStartS - 300;
  const h = healthyShapes;
  return scenario({
    ...h,
    jobs_processed: (t) => (t < stall ? h.jobs_processed(t) : 0),
    queue_depth: (t) => (t < stall ? h.queue_depth(t) : 2 + (t - stall) * 5),
    checkout_p95: (t) => (t < stall + 30 ? h.checkout_p95(t) : 9.6 + jitter(t, 0.2)),
    checkout_failing: (t) => (t < stall + 30 ? 0.002 : 0.92),
  });
}

/**
 * payments-slow: the payment provider slows to 5 s, 7 minutes before the alert fires.
 * Workers slow down but keep going, the queue grows more gently, and checkout follows later.
 */
export function paymentsSlow(alertStartS: number): Scenario {
  const slow = alertStartS - 420;
  const h = healthyShapes;
  return scenario({
    ...h,
    payments_p95: (t) => (t < slow ? h.payments_p95(t) : 5.1 + jitter(t, 0.2)),
    jobs_processed: (t) => (t < slow ? h.jobs_processed(t) : 1.6 + jitter(t, 0.1)),
    queue_depth: (t) => (t < slow ? h.queue_depth(t) : 2 + (t - slow) * 3.4),
    checkout_p95: (t) => (t < slow + 120 ? h.checkout_p95(t) : 6 + jitter(t, 0.3)),
    checkout_failing: (t) => (t < slow + 180 ? 0.002 : 0.35),
  });
}

function time(value: string | null): number {
  if (value === null) return NaN;
  return /^\d+(\.\d+)?$/.test(value) ? Number(value) : Date.parse(value) / 1000;
}

function seconds(step: string | null): number {
  if (step === null) return NaN;
  const m = /^(\d+(?:\.\d+)?)(s|m)?$/.exec(step);
  return m ? Number(m[1]) * (m[2] === "m" ? 60 : 1) : NaN;
}

export function createFakePrometheus(play: Scenario): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname !== "/api/v1/query_range") return reply(404, { status: "error", error: "not found" });

    const query = url.searchParams.get("query") ?? "";
    const start = time(url.searchParams.get("start"));
    const end = time(url.searchParams.get("end"));
    const step = seconds(url.searchParams.get("step"));
    if (!query || !Number.isFinite(start) || !Number.isFinite(end) || !(step > 0) || end < start) {
      return reply(400, { status: "error", errorType: "bad_data", error: "invalid query_range parameters" });
    }
    if (query.includes("syntax_error")) {
      return reply(400, { status: "error", errorType: "bad_data", error: "parse error: unexpected identifier" });
    }

    const values: [number, string][] = [];
    for (let t = start; t <= end; t += step) {
      const v = play(query, t);
      if (v !== null) values.push([t, String(v)]);
    }
    reply(200, {
      status: "success",
      data: { resultType: "matrix", result: values.length ? [{ metric: {}, values }] : [] },
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const name = process.argv[2] ?? "workers-stall";
  const alertStartS = Math.floor(Date.now() / 1000);
  const scenarios: Record<string, Scenario> = {
    "workers-stall": workersStall(alertStartS),
    "payments-slow": paymentsSlow(alertStartS),
    healthy: healthy(),
  };
  const play = scenarios[name];
  if (!play) {
    console.error(`Unknown scenario "${name}". Use one of: ${Object.keys(scenarios).join(", ")}`);
    process.exit(2);
  }
  const port = Number(process.env.FAKE_PROMETHEUS_PORT ?? 9090);
  createFakePrometheus(play).listen(port, () =>
    console.log(`fake Prometheus (${name}) on :${port}; the alert "started" at ${new Date(alertStartS * 1000).toISOString()}`),
  );
}
