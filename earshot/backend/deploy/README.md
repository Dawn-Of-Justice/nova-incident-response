# Deploying Earshot

Earshot runs in project `hackathon-510415`, next to the world VM, as one small VM.

```
                      Discord (gateway, voice)   Google APIs (Gemini Live, Gemini Enterprise,
                                 ▲                Speech, Secret Manager, Logging)
                                 │ outbound only              ▲
                         ┌───────┴──────────── Cloud NAT ──────┘
  tinkercart-world ──────┼──► earshot (e2-small, Container-Optimized OS, no public IP)
  Grafana webhook :3001  │      runs as earshot-server · image from Artifact Registry
  Prometheus :9090 ◄─────┘      SQLite on disk earshot-data (daily snapshots, 7 days)
```

| Piece | Name |
|---|---|
| VM | `earshot`, `asia-south1-a`, e2-small, COS, no public IP, shielded VM |
| Identity | service account `earshot-server` (no key files) |
| Image | `asia-south1-docker.pkg.dev/hackathon-510415/earshot/earshot:<git sha>` |
| Secrets | Secret Manager `earshot-discord-bot-token`, `earshot-grafana-webhook-secret` |
| Settings | `deploy/production.env` (no secrets), stored in VM metadata `earshot-env` |
| Data | disk `earshot-data`, mounted at `/data` in the container, snapshot policy `earshot-daily` |
| Egress | Cloud NAT `asia-south1-nat` on router `asia-south1-router` |
| Logs | Cloud Logging, one JSON object per line with `severity` and `message` |

## Commands

From `earshot/backend`, with `gcloud` signed in to the project:

```sh
deploy/deploy.sh setup     # once: everything above (safe to re-run)
deploy/deploy.sh secrets   # after changing the bot token or webhook secret in .env
deploy/deploy.sh release   # ship the current code: Cloud Build, then the VM restarts on it
deploy/deploy.sh status    # VM, release, last 30 minutes of logs
```

A release takes a few minutes to build; the VM picks it up within about 15 seconds and
restarts Earshot (it polls its metadata, so no SSH is needed). Changing
`deploy/production.env` and running `release` updates settings the same way.

## Only one Earshot at a time

Earshot connects to Discord with the bot token. Two copies online at once (say, the VM and a
laptop) would both answer and both join voice. When developing locally against the real
server, stop the VM first:

```sh
gcloud compute instances stop earshot --zone asia-south1-a
gcloud compute instances start earshot --zone asia-south1-a   # afterwards
```

## Debugging

```sh
gcloud compute ssh earshot --zone asia-south1-a --tunnel-through-iap
sudo journalctl -u earshot -f          # the service
docker logs -f earshot                  # the app
```

Logs are also in the console: Logging → resource "VM Instance" → `earshot`.

## What the world must provide

Grafana posts to `http://<earshot internal IP>:3001/hooks/grafana`, and Earshot reads
Prometheus at `PROMETHEUS_URL` (`http://10.160.0.2:9090`). Both stay on the internal network;
the default network's `default-allow-internal` firewall rule already permits it. See
`docs/handoff.md`.
