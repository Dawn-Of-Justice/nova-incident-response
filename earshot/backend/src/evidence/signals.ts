// The signals Earshot reads for every incident, built from the metric names in contract
// section 4. Only the http_* metrics are filtered by service: every other metric belongs to
// one service anyway, and filtering on a label A might spell differently would only risk an
// empty answer.

export type Unit = "seconds" | "ratio" | "jobs" | "jobs_per_second";

export interface SignalSpec {
  id: string;
  /** Sentence subject, e.g. "Checkout p95 latency" */
  label: string;
  unit: Unit;
  query: string;
  /** A change smaller than this is noise, whatever its relative size. */
  absTolerance: number;
}

export const SIGNALS: SignalSpec[] = [
  {
    id: "checkout_p95",
    label: "Checkout p95 latency",
    unit: "seconds",
    query:
      'histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{service="checkout-api"}[1m])))',
    absTolerance: 0.1,
  },
  {
    id: "checkout_failing",
    label: "Share of checkout requests failing",
    unit: "ratio",
    query:
      'sum(rate(http_requests_total{service="checkout-api",status=~"5.."}[1m])) / sum(rate(http_requests_total{service="checkout-api"}[1m]))',
    absTolerance: 0.01,
  },
  {
    id: "queue_depth",
    label: "Order queue depth",
    unit: "jobs",
    query: "sum(queue_depth)",
    absTolerance: 20,
  },
  {
    id: "jobs_processed",
    label: "Jobs processed by order workers",
    unit: "jobs_per_second",
    query: "sum(rate(worker_jobs_processed_total[1m]))",
    absTolerance: 0.2,
  },
  {
    id: "db_pool",
    label: "Database pool in use",
    unit: "ratio",
    query: "sum(db_pool_in_use) / sum(db_pool_size)",
    absTolerance: 0.05,
  },
  {
    id: "payments_p95",
    label: "Payments p95 latency",
    unit: "seconds",
    query: "histogram_quantile(0.95, sum by (le) (rate(payments_request_duration_seconds_bucket[1m])))",
    absTolerance: 0.1,
  },
];

function tidy(v: number): string {
  return String(Number(v.toPrecision(2)));
}

export function formatValue(v: number, unit: Unit): string {
  switch (unit) {
    case "seconds":
      return `${v >= 10 ? v.toFixed(0) : tidy(v)} s`;
    case "ratio": {
      const pct = v * 100;
      return `${pct < 10 ? Number(pct.toFixed(1)) : Math.round(pct)}%`;
    }
    case "jobs":
      return `${Math.round(v).toLocaleString("en-US")} jobs`;
    case "jobs_per_second":
      return `${Math.abs(v) < 0.005 ? "0" : tidy(v)} jobs/s`;
  }
}
