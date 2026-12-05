"""Deploy the agent to Agent Runtime (reasoningEngines). NOT RUN BY ANYONE YET: it creates a
billable resource in hackathon-510415, so the user must approve it. See README "Deploy".

    pip install -r requirements-dev.txt "google-cloud-aiplatform[agent_engines,adk]>=1.144"
    python scripts/deploy.py --region asia-south1 --staging-bucket gs://BUCKET            # no VPC access
    python scripts/deploy.py ... --network-attachment earshot-psc-attachment              # with PSC interface

Runs as the user's ADC; the deployed agent runs as --service-account (default
earshot-server, which holds aiplatform.user + discoveryengine.user; it also needs
storage.objectViewer on the corpus bucket, which it already has for the backend).
"""
import argparse
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

p = argparse.ArgumentParser()
p.add_argument("--project", default="hackathon-510415")
p.add_argument("--region", default="asia-south1")
p.add_argument("--staging-bucket", required=True, help="gs://... bucket for the packaged agent")
p.add_argument("--service-account", default="earshot-server@hackathon-510415.iam.gserviceaccount.com")
p.add_argument("--network-attachment", help="PSC-I network attachment name; lets the agent reach VPC addresses")
p.add_argument("--prometheus-url", default="http://10.160.0.2:9090")
p.add_argument("--model-location", default="global", help="Vertex location for the Gemini model (gemini-3.5-flash is served from global)")
args = p.parse_args()

import vertexai  # noqa: E402
from vertexai import agent_engines  # noqa: E402

from earshot_agent.agent import root_agent  # noqa: E402

client = vertexai.Client(project=args.project, location=args.region)
config = {
    "display_name": "Earshot incident briefing",
    "description": "Briefs an on-call engineer from past incidents, current runbooks and live metrics, with cited sources.",
    "requirements": ["google-adk==2.16.*", "google-auth>=2.30", "requests>=2.32", "google-cloud-aiplatform[agent_engines,adk]>=1.144"],
    "extra_packages": ["earshot_agent"],
    "staging_bucket": args.staging_bucket,
    "service_account": args.service_account,
    "min_instances": 0,  # cost: no warm instance (first call after idle is slower)
    "max_instances": 2,
    "env_vars": {
        "GOOGLE_GENAI_USE_VERTEXAI": "TRUE",
        "GOOGLE_CLOUD_LOCATION": args.model_location,
        "PROMETHEUS_URL": args.prometheus_url,
    },
}
if args.network_attachment:
    config["psc_interface_config"] = {"network_attachment": args.network_attachment}

app = agent_engines.AdkApp(agent=root_agent)
create = getattr(getattr(client, "agent_engines", None), "create", None) or client.runtimes.create  # docs use both names
remote = create(agent=app, config=config)
print("deployed:", remote.api_resource.name)  # projects/NUM/locations/REGION/reasoningEngines/ID
