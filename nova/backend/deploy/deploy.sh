#!/usr/bin/env bash
# Deploys Nova to Google Cloud. Run from nova/backend with gcloud signed in.
#
# The cloud resources keep the name "earshot" (the VM, the service account earshot-server, the
# secrets, the data disk, the image registry, the metadata keys): they were created before the
# project was renamed Nova, and renaming them means recreating them.
#
#   deploy/deploy.sh setup     # once: registry, NAT, disk + snapshots, IAM, VM (safe to re-run)
#   deploy/deploy.sh secrets   # copy DISCORD_BOT_TOKEN and GRAFANA_WEBHOOK_SECRET from .env into
#                              # Secret Manager (values are piped, never printed)
#   deploy/deploy.sh release   # build with Cloud Build, push, roll the VM onto the new image
#   deploy/deploy.sh status    # VM, current release, recent logs
#
# Layout: one Compute Engine VM "earshot" (e2-small, Container-Optimized OS, no public IP)
# running as the service account earshot-server, egress through Cloud NAT, SQLite on the
# persistent disk "earshot-data" with daily snapshots, secrets in Secret Manager, logs in
# Cloud Logging. See deploy/README.md.

set -euo pipefail

PROJECT="${PROJECT:-hackathon-510415}"
REGION="${REGION:-asia-south1}"
ZONE="${ZONE:-asia-south1-a}"
VM="${VM:-earshot}"
DISK="${DISK:-earshot-data}"
REPO="${REPO:-earshot}"
SA="earshot-server@${PROJECT}.iam.gserviceaccount.com"
REGISTRY="${REGION}-docker.pkg.dev/${PROJECT}/${REPO}"
SECRETS=(earshot-discord-bot-token earshot-grafana-webhook-secret)

here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/.."
g() { gcloud --project "$PROJECT" --quiet "$@"; }
exists() { "$@" >/dev/null 2>&1; }
say() { printf '\n== %s\n' "$*"; }

image_tag() {
  local tag
  tag="$(git rev-parse --short HEAD 2>/dev/null || echo manual)"
  if [ -n "$(git status --porcelain -- . ../frontend ../../fixtures 2>/dev/null)" ]; then tag="${tag}-dirty-$(date -u +%Y%m%d%H%M%S)"; fi
  echo "$tag"
}

setup() {
  say "APIs"
  g services enable compute.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com \
    cloudbuild.googleapis.com logging.googleapis.com monitoring.googleapis.com

  say "Artifact Registry: ${REGISTRY}"
  exists g artifacts repositories describe "$REPO" --location "$REGION" ||
    g artifacts repositories create "$REPO" --repository-format docker --location "$REGION" \
      --description "Nova container images"
  g artifacts repositories add-iam-policy-binding "$REPO" --location "$REGION" \
    --member "serviceAccount:${SA}" --role roles/artifactregistry.reader --format none

  say "Cloud NAT (outbound only; the VM has no public IP)"
  exists g compute routers describe "${REGION}-router" --region "$REGION" ||
    g compute routers create "${REGION}-router" --network default --region "$REGION"
  exists g compute routers nats describe "${REGION}-nat" --router "${REGION}-router" --region "$REGION" ||
    g compute routers nats create "${REGION}-nat" --router "${REGION}-router" --region "$REGION" \
      --auto-allocate-nat-external-ips --nat-all-subnet-ip-ranges

  say "Secrets (empty shells; fill with: deploy/deploy.sh secrets)"
  for s in "${SECRETS[@]}"; do
    exists g secrets describe "$s" || g secrets create "$s" --replication-policy automatic
    g secrets add-iam-policy-binding "$s" --member "serviceAccount:${SA}" \
      --role roles/secretmanager.secretAccessor --format none
  done
  # Fill them before the VM exists, or Nova would start without its secrets.
  if [ -f .env ]; then secrets; fi

  say "Logs and metrics from the VM"
  for role in roles/logging.logWriter roles/monitoring.metricWriter; do
    g projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:${SA}" --role "$role" \
      --condition None --format none
  done

  say "Data disk ${DISK} + daily snapshots kept 7 days"
  exists g compute disks describe "$DISK" --zone "$ZONE" ||
    g compute disks create "$DISK" --zone "$ZONE" --size 10GB --type pd-balanced
  exists g compute resource-policies describe earshot-daily --region "$REGION" ||
    g compute resource-policies create snapshot-schedule earshot-daily --region "$REGION" \
      --daily-schedule --start-time 21:30 --max-retention-days 7 --on-source-disk-delete keep-auto-snapshots
  g compute disks add-resource-policies "$DISK" --zone "$ZONE" --resource-policies earshot-daily >/dev/null 2>&1 || true

  if ! exists g compute instances describe "$VM" --zone "$ZONE"; then
    say "First image (the VM needs one to start)"
    build
    say "VM ${VM}"
    g compute instances create "$VM" --zone "$ZONE" --machine-type e2-small \
      --image-family cos-stable --image-project cos-cloud --boot-disk-size 10GB --boot-disk-type pd-balanced \
      --service-account "$SA" --scopes cloud-platform \
      --no-address --tags earshot \
      --shielded-secure-boot --shielded-vtpm --shielded-integrity-monitoring \
      --disk "name=${DISK},device-name=${DISK},mode=rw,auto-delete=no" \
      --metadata "earshot-image=${IMAGE},earshot-release=${TAG},google-logging-enabled=true,google-monitoring-enabled=true,enable-oslogin=true" \
      --metadata-from-file "user-data=deploy/cloud-init.yaml,earshot-env=deploy/production.env"
  else
    say "VM ${VM} exists; refreshing its start-up config and settings"
    g compute instances add-metadata "$VM" --zone "$ZONE" \
      --metadata-from-file "user-data=deploy/cloud-init.yaml,earshot-env=deploy/production.env"
  fi
  status
}

# The PagerDuty Events API v2 integration key, into Secret Manager. Asks for the key without
# showing it, so it never lands in a file, the shell history or a chat. Run it yourself.
pagerduty() {
  local secret=earshot-pagerduty-routing-key key
  if ! g secrets describe "$secret" >/dev/null 2>&1; then
    g secrets create "$secret" --replication-policy automatic --format none
    say "created secret $secret"
  fi
  g secrets add-iam-policy-binding "$secret" --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor --format none
  read -r -s -p "PagerDuty integration key (Events API v2, input hidden): " key; echo
  [ -n "$key" ] || { echo "No key given; nothing stored."; exit 1; }
  printf '%s' "$key" | g secrets versions add "$secret" --data-file=- --format none
  unset key
  say "stored a new version of $secret; earshot-server can read it"
  echo "Next: set PAGERDUTY_ROUTING_KEY=sm://$secret in deploy/production.env and run: deploy/deploy.sh release"
}

secrets() {
  [ -f .env ] || { echo "No .env here"; exit 1; }
  copy() {
    local key="$1" secret="$2" value
    value="$(grep -E "^${key}=" .env | head -1 | cut -d= -f2-)"
    if [ -z "$value" ] || [[ "$value" == sm://* ]]; then echo "skip ${key}: not set in .env"; return; fi
    printf '%s' "$value" | g secrets versions add "$secret" --data-file=- --format none
    echo "${secret}: new version added from .env ${key}"
  }
  copy DISCORD_BOT_TOKEN earshot-discord-bot-token
  copy GRAFANA_WEBHOOK_SECRET earshot-grafana-webhook-secret
}

build() {
  TAG="$(image_tag)"
  IMAGE="${REGISTRY}/earshot:${TAG}"
  say "Building ${IMAGE} with Cloud Build"
  # The image also needs the dashboard frontend and the alert fixtures, which live outside this
  # folder: assemble a build context that has them (deploy/stage-context.sh).
  local ctx arg
  ctx="$(mktemp -d)"
  bash deploy/stage-context.sh "$ctx"
  arg="$ctx"
  if command -v cygpath >/dev/null 2>&1; then arg="$(cygpath -m "$ctx")"; fi # gcloud on Windows wants a Windows path
  g builds submit --region "$REGION" --tag "$IMAGE" "$arg" || { rm -rf "$ctx"; return 1; }
  rm -rf "$ctx"
}

release() {
  build
  say "Rolling ${VM} onto ${TAG}"
  g compute instances add-metadata "$VM" --zone "$ZONE" \
    --metadata "earshot-image=${IMAGE},earshot-release=${TAG}" \
    --metadata-from-file "earshot-env=deploy/production.env"
  echo "The VM restarts Nova within ~15 s. Follow with: deploy/deploy.sh status"
}

status() {
  say "VM"
  g compute instances describe "$VM" --zone "$ZONE" \
    --format "table(name,status,networkInterfaces[0].networkIP:label=INTERNAL_IP,metadata.items.filter(key:earshot-release).extract(value).flatten():label=RELEASE)"
  say "Recent logs"
  g logging read "resource.type=gce_instance AND resource.labels.instance_id=$(g compute instances describe "$VM" --zone "$ZONE" --format 'value(id)') AND jsonPayload.message:*" \
    --limit 15 --freshness 30m --format "value(timestamp,jsonPayload.severity,jsonPayload.message)" 2>/dev/null || true
}

case "${1:-}" in
  setup) setup ;;
  secrets) secrets ;;
  pagerduty) pagerduty ;;
  release) release ;;
  status) status ;;
  *) sed -n '2,12p' "$0"; exit 1 ;;
esac
