# nova/links

Nova's public, read-only link service on Cloud Run. Links in briefings, PagerDuty pages and
Nova's chat posts point here instead of at addresses that only work inside the network.

| Path | What |
|---|---|
| `/docs/<id>` | A TinkerCart record (past incident, runbook, ownership) from the corpus bucket, by its id |
| `/public-dashboards/<token>` | Grafana's read-only public dashboard, proxied over the VPC (when `GRAFANA_URL` is set) |

Nothing else is reachable: no Grafana login or admin, no other dashboards, no writes. Records are
served with a strict content security policy (no scripts, no outside requests).

Deploy (runs as `earshot-server`, reaches Grafana over Direct VPC egress):

```sh
gcloud run deploy nova-links --source nova/links --region asia-south1 --project hackathon-510415 \
  --service-account earshot-server@hackathon-510415.iam.gserviceaccount.com \
  --network default --subnet default --vpc-egress private-ranges-only \
  --allow-unauthenticated --max-instances 2 --memory 256Mi \
  --set-env-vars GRAFANA_URL=http://10.160.0.2:3000
```

Then set `LINKS_BASE_URL` (the service URL) and, once the dashboard is shared publicly in
Grafana, `GRAFANA_PUBLIC_DASHBOARD` (its access token) in `nova/backend/deploy/production.env`.
