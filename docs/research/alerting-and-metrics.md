# Research: alerts and metrics

Looked up 2026-12-05 from the Grafana and Prometheus documentation.

## Decision: Prometheus for metrics, Grafana alerting for the webhook

Grafana's webhook body and its signature option are documented field by field. The
Alertmanager webhook body (version "4") we could only confirm by field names, not by a
verbatim example. Grafana also gives us the dashboard for the demo video.

## Grafana webhook contact point

Default body:

| Field | Type | Notes |
|---|---|---|
| `receiver` | string | contact point name |
| `status` | string | `firing` or `resolved` |
| `orgId` | number | |
| `alerts` | array | see below |
| `groupLabels`, `commonLabels`, `commonAnnotations` | object | string → string |
| `externalURL` | string | Grafana URL |
| `version` | string | `"1"` |
| `groupKey` | string | key of the notification group |
| `truncatedAlerts` | number | |
| `state` | string | `alerting` or `ok` |
| `title`, `message` | string | only when those templates are set |

Each alert: `status`, `labels`, `annotations`, `startsAt`, `endsAt`
(`0001-01-01T00:00:00Z` while firing), `values` (refId → number), `generatorURL`,
`fingerprint` (hash of the labels: same labels, same fingerprint), `silenceURL`,
`dashboardURL`, `panelURL`, `imageURL`.

Security settings on the contact point:

- **HMAC Signature:** `Secret`; `Header` (default `X-Grafana-Alerting-Signature`);
  `Timestamp Header` (optional; when set, Grafana sends a Unix timestamp there and includes
  it in the signature). HMAC-SHA256, hex. Documented as `HMAC(timestamp + ":" + body)`, or
  the body alone without a timestamp header. The wording is ambiguous — verify on one real
  request (Q5). Always compute over the **raw bytes** of the body.
- Also available: basic auth, an Authorization header, OAuth2 client credentials, extra
  headers, TLS client certificates. The URL is stored in plain text, so no secrets in it.
- `Max Alerts` (0 = no limit), `Disable resolved message`, custom payload templates.

## Grouping and repeats (what makes one incident)

- `group_by`: labels that put alerts in one notification group. We use `alertname, service`.
- `group_wait` (default 30 s): wait before the first notification of a new group.
- `group_interval` (default 5 m): a new notification only if alerts were added or resolved.
- `repeat_interval` (default 4 h): re-send if nothing changed.

So Earshot will see the same incident again: on change, and every repeat interval. Key the
incident on `groupKey`, each alert on `fingerprint`, and treat repeats as updates.

## Alertmanager webhook (if we ever switch)

Top-level field names: `version` ("4"), `groupKey`, `truncatedAlerts`, `status`, `receiver`,
`groupLabels`, `commonLabels`, `commonAnnotations`, `externalURL`, `notification_reason`,
`alerts[]` (`status`, `labels`, `annotations`, `startsAt`, `endsAt`, `generatorURL`,
`fingerprint`). No built-in HMAC; it offers basic auth or an Authorization header. Not
verified against a verbatim example.

## Prometheus HTTP API (for "recent signals")

Base `/api/v1`. Input times: RFC 3339 or Unix seconds.

- `GET /api/v1/query?query=...&time=...`
- `GET /api/v1/query_range?query=...&start=...&end=...&step=15s` (`start`, `end`, `step` required)
- Envelope: `{"status":"success"|"error","data":{...},"errorType":"...","error":"..."}`
- Range result: `data.resultType = "matrix"`, each series
  `{"metric":{...},"values":[[unixSeconds,"value"],...]}`. **Values are strings.**
- Errors: 400 bad parameters, 422 cannot run, 503 timeout.
- `GET /api/v1/alerts` — currently pending and firing alerts.
- `ALERTS{alertstate="firing"}` is itself a queryable series.

Useful queries for Earshot:

```
histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{service="checkout-api"}[1m])))
sum(rate(http_requests_total{service="checkout-api",status=~"5.."}[1m])) / sum(rate(http_requests_total{service="checkout-api"}[1m]))
queue_depth{service="order-queue"}
rate(worker_jobs_processed_total[1m])
db_pool_in_use / db_pool_size
```

## Alert rule shape (Prometheus syntax, for reference)

```yaml
groups:
- name: shop
  rules:
  - alert: OrderQueueBacklog
    expr: queue_depth{service="order-queue"} > 500
    for: 3m
    labels:
      severity: page
      service: order-queue
    annotations:
      summary: Order queue above 500 jobs for 3m
      runbook_id: rb-order-queue-backlog
```

`for` = how long the condition must hold before firing (until then the alert is "pending").
In Grafana the same rule is provisioned through `grafana/provisioning/alerting/*.yaml`.

## Sources

- https://grafana.com/docs/grafana/latest/alerting/configure-notifications/manage-contact-points/integrations/webhook-notifier/
- https://prometheus.io/docs/alerting/latest/configuration/
- https://prometheus.io/docs/alerting/latest/notifications/
- https://prometheus.io/docs/prometheus/latest/querying/api/
- https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/
