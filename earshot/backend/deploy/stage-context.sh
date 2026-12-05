#!/usr/bin/env bash
# Assembles the Docker build context for Earshot in the folder given as $1 (created empty):
# the backend's files, plus frontend/ (the dashboard's source) and fixtures/ (the two alerts the
# dashboard replays). The Dockerfile expects exactly this. Run from anywhere; nothing is built here.
set -euo pipefail

dest="${1:?usage: stage-context.sh <empty folder>}"
backend="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(cd "$backend/../.." && pwd)"

mkdir -p "$dest"
# The backend as Cloud Build would have sent it, minus local state (what .gcloudignore lists).
(cd "$backend" && tar --exclude=./node_modules --exclude=./data --exclude=./public --exclude='./.env' --exclude='./.env.*' \
  --exclude='*.sqlite*' --exclude='*.log' --exclude=./.git -cf - .) | (cd "$dest" && tar -xf -)
# .env.example is meant to travel; the exclude above caught it.
cp "$backend/.env.example" "$dest/.env.example"

mkdir -p "$dest/frontend" "$dest/fixtures"
(cd "$repo/earshot/frontend" && tar --exclude=./node_modules --exclude=./dist -cf - .) | (cd "$dest/frontend" && tar -xf -)
cp "$repo/fixtures/alert-firing.json" "$repo/fixtures/alert-resolved.json" "$dest/fixtures/"
echo "context ready in $dest"
