#!/usr/bin/env bash
# Register the deployed agent in the Gemini Enterprise app. NOT RUN: it changes the app shared
# with Person A, so the user must approve it. Usage:
#   scripts/register.sh projects/689415686498/locations/asia-south1/reasoningEngines/RESOURCE_ID
# Needs roles/discoveryengine.agentspaceAdmin. v1alpha is the only version documented.
# Prints the agent resource name; GE_AGENT_ID is its LAST numeric segment.
set -euo pipefail
ENGINE="${1:?reasoning engine resource name}"
PROJECT=hackathon-510415
APP=earshot_1796487678461
curl -sS -X POST \
  -H "Authorization: Bearer $(gcloud auth print-access-token)" \
  -H "Content-Type: application/json" \
  -H "X-Goog-User-Project: ${PROJECT}" \
  "https://discoveryengine.googleapis.com/v1alpha/projects/${PROJECT}/locations/global/collections/default_collection/engines/${APP}/assistants/default_assistant/agents" \
  -d "{
    \"displayName\": \"Earshot incident briefing\",
    \"description\": \"Briefs on-call engineers from TinkerCart's past incidents, current runbooks and live metrics, with cited sources.\",
    \"adkAgentDefinition\": { \"provisionedReasoningEngine\": { \"reasoningEngine\": \"${ENGINE}\" } }
  }"
