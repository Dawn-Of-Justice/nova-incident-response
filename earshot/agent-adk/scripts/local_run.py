"""Run the agent locally: stubbed Prometheus signals, REAL corpus search and corpus reads, real
Gemini through Vertex AI. Uses your Application Default Credentials (impersonating
earshot-server). Creates nothing in Google Cloud; it only reads and calls the model.

    python scripts/local_run.py                 # the workers-stall briefing question
    python scripts/local_run.py --novel         # a symptom with no precedent (disk full)
    python scripts/local_run.py "who owns order-workers?"
"""
import asyncio
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

os.environ.setdefault("EARSHOT_SIGNALS_STUB", "1")
os.environ.setdefault("GOOGLE_GENAI_USE_VERTEXAI", "TRUE")
os.environ.setdefault("GOOGLE_CLOUD_PROJECT", "hackathon-510415")
os.environ.setdefault("GOOGLE_CLOUD_LOCATION", "global")

from google.adk.runners import InMemoryRunner  # noqa: E402
from google.genai import types  # noqa: E402

from earshot_agent import tools  # noqa: E402
from earshot_agent.agent import root_agent  # noqa: E402

# The text the backend's buildQuery() would send for the workers-stall alert (path 1 wording).
WORKERS_STALL = """\
You are Earshot, briefing TinkerCart's on-call engineer about a live alert. Search TinkerCart's incident records and runbooks.

What is happening now (verified live facts; they are not documents, do not cite them):
- Checkout p95 latency above 2s for 3m on checkout-api
- Checkout p95 latency went from 0.2 s to 9.8 s
- Order queue depth went from 40 jobs to 2,300 jobs
- Jobs processed by order workers went from 8.5 jobs/s to 0 jobs/s
- Payments p95 latency steady at about 0.2 s

The alert's runbook is rb-checkout-timeouts. Use its version marked current; a superseded version may only be mentioned as outdated.

Reply with exactly these five lines and nothing else.
SEEN_BEFORE, WHAT_HELPED, FIRST_CHECK, CONFLICT, STILL_OPEN. End every line with the ids of the documents it comes from, in square brackets."""

NOVEL = WORKERS_STALL.split("What is happening now")[0] + """What is happening now (verified live facts; they are not documents, do not cite them):
- Disk usage on orders-db host above 95% for 5m, writes failing with "no space left on device"
- Share of checkout requests failing went from 0% to 41%

The alert has no runbook id. Use only runbook versions marked current.

Reply with exactly these five lines (SEEN_BEFORE, WHAT_HELPED, FIRST_CHECK, CONFLICT, STILL_OPEN). End every line with the ids of the documents it comes from, in square brackets."""


async def main(message: str) -> None:
    # Show what the tools see, then let the agent run.
    runner = InMemoryRunner(agent=root_agent, app_name="earshot_local")
    session = await runner.session_service.create_session(app_name="earshot_local", user_id="local")
    content = types.Content(role="user", parts=[types.Part(text=message)])
    async for event in runner.run_async(user_id="local", session_id=session.id, new_message=content):
        for call in event.get_function_calls():
            print(f"[tool call] {call.name}({dict(call.args or {})})", file=sys.stderr)
        for resp in event.get_function_responses():
            print(f"[tool result] {resp.name}: {str(resp.response)[:160]}", file=sys.stderr)
        if event.is_final_response() and event.content and event.content.parts:
            print("".join(p.text or "" for p in event.content.parts))


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    msg = args[0] if args else (NOVEL if "--novel" in sys.argv else WORKERS_STALL)
    asyncio.run(main(msg))
