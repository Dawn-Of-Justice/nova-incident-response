"""The six Prometheus signals Earshot reads. Copied verbatim from
earshot/backend/src/evidence/signals.ts: keep the two in step (tests/test_signals_spec.py
compares them)."""

SIGNALS = [
    {
        "id": "checkout_p95", "label": "Checkout p95 latency", "unit": "seconds",
        "query": 'histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{service="checkout-api"}[1m])))',
    },
    {
        "id": "checkout_failing", "label": "Share of checkout requests failing", "unit": "ratio",
        "query": 'sum(rate(http_requests_total{service="checkout-api",status=~"5.."}[1m])) / sum(rate(http_requests_total{service="checkout-api"}[1m]))',
    },
    {
        "id": "queue_depth", "label": "Order queue depth", "unit": "jobs",
        "query": "sum(queue_depth)",
    },
    {
        "id": "jobs_processed", "label": "Jobs processed by order workers", "unit": "jobs_per_second",
        "query": "sum(rate(worker_jobs_processed_total[1m]))",
    },
    {
        "id": "db_pool", "label": "Database pool in use", "unit": "ratio",
        "query": "sum(db_pool_in_use) / sum(db_pool_size)",
    },
    {
        "id": "payments_p95", "label": "Payments p95 latency", "unit": "seconds",
        "query": "histogram_quantile(0.95, sum by (le) (rate(payments_request_duration_seconds_bucket[1m])))",
    },
]
