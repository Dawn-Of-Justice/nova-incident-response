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

`release` builds from a staged context (`deploy/stage-context.sh`): the backend, plus the
dashboard frontend (`earshot/frontend`, built inside the image) and the two alert fixtures the
dashboard replays. Build the image only through `deploy.sh`; a plain `docker build` in this
folder lacks those.

A release takes a few minutes to build; the VM picks it up within about 15 seconds and
restarts Earshot (it polls its metadata, so no SSH is needed). Changing
`deploy/production.env` and running `release` updates settings the same way.

## The dashboard

Incident list, briefings and sources, the measurement numbers, settings at a glance, and a
"replay test alert" button. It is a separate listener (`DASHBOARD_PORT`, default 8080) bound to
`127.0.0.1` on the VM. The webhook listener (`0.0.0.0:3001`) is reachable from the world VM and
never serves it: `/`, `/api/*` are 404 there.

Open it through an SSH tunnel over IAP, then browse to <http://localhost:8080>:

```sh
gcloud compute ssh earshot --zone asia-south1-a --tunnel-through-iap -- -L 8080:localhost:8080
```

There is no password, on purpose: only someone who can SSH into the VM can reach the port, and
that is already controlled by Google Cloud IAM (OS Login is on). Adding a password would not add
a reader. Do not publish the port (no `-p`, no firewall rule, no iptables rule) and do not set
`DASHBOARD_HOST=0.0.0.0`; the container runs with `--network host`, so `127.0.0.1` is the VM's
own loopback. If a local port 8080 is busy, use `-L 8081:localhost:8080` and browse to 8081.

**Firewall.** Checked with `gcloud compute firewall-rules list --project hackathon-510415`
(read-only) on 2026-12-06: there is no dedicated IAP rule, but `default-allow-ssh` (tcp:22 from
`0.0.0.0/0`) already covers IAP's range `35.235.240.0/20`, so the tunnel above works with no
change. If that default rule is ever tightened or deleted, IAP SSH needs this one (not run
by anyone yet):

```sh
gcloud compute firewall-rules create allow-ssh-from-iap --project hackathon-510415   --network default --direction INGRESS --allow tcp:22 --source-ranges 35.235.240.0/20
```

IAP also needs the person to hold `roles/iap.tunnelResourceAccessor` (project owners do) and,
with OS Login on, a role such as `roles/compute.osLogin`. Not verified for anyone but the owner.

**Test alerts.** The replay button posts a real message to the incident channel, marked
`[TEST]`, through the real webhook. Press "Resolve test alert" afterwards, or the test incident
stays open and `/ask` will answer about it. Test alerts are left out of the measurement numbers
unless "count test alerts" is ticked.

**Measurement.** Every duration starts when Earshot received the alert. "First verified check"
has no timestamp of its own: the dashboard uses the first follow-up as a labelled proxy. The
manual-triage baseline is hand-timed and shows as "not measured" until
`MANUAL_TRIAGE_BASELINE_S` (seconds) is set in `production.env` and released.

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
