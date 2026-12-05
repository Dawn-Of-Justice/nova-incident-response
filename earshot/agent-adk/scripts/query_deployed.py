"""Ask the DEPLOYED agent directly (reasoningEngines :streamQuery), bypassing Gemini Enterprise.
The check to run after deploy.py, before registering. Reads only; but it calls the (billable)
agent, so run it after the user approves the deploy.

    python scripts/query_deployed.py projects/689415686498/locations/asia-south1/reasoningEngines/ID "message"
"""
import json
import re
import sys

import google.auth
from google.auth.transport.requests import AuthorizedSession

name, message = sys.argv[1], sys.argv[2]
region = re.search(r"/locations/([^/]+)/", name).group(1)
s = AuthorizedSession(google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])[0])
r = s.post(
    f"https://{region}-aiplatform.googleapis.com/v1/{name}:streamQuery?alt=sse",
    json={"class_method": "async_stream_query", "input": {"user_id": "earshot", "message": message}},
    stream=True, timeout=300,
)
r.raise_for_status()
for line in r.iter_lines():
    if not line:
        continue
    ev = json.loads(line.decode().removeprefix("data: "))
    for part in (ev.get("content") or {}).get("parts", []):
        if "text" in part:
            print(part["text"], end="")
        elif "function_call" in part or "functionCall" in part:
            print("\n[tool call]", part.get("function_call") or part.get("functionCall"), file=sys.stderr)
print()
