"""Settings, read from the environment at call time (so tests can change them)."""
import os

DEFAULTS = {
    "GCP_PROJECT_ID": "hackathon-510415",
    "GCP_PROJECT_NUMBER": "689415686498",
    "GE_LOCATION": "global",
    "GE_DATA_STORE_ID": "tinkercart-corpus",
    "CORPUS_BUCKET": "hackathon-510415-tinkercart-corpus",
    "PROMETHEUS_URL": "http://10.160.0.2:9090",
    "AGENT_MODEL": "gemini-3.5-flash",
}


def get(name: str) -> str:
    return os.environ.get(name) or DEFAULTS[name]
