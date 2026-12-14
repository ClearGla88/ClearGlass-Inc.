"""Private staging smoke worker: one offline, explicitly approved job per call."""

from uuid import UUID

from agent_core.postgres_candidate import PostgresCandidate


def run_once(store: PostgresCandidate) -> UUID | None:
    job = store.claim(approved_briefing_only=True)
    if job is None:
        return None
    job_id, kind, payload, fence = job
    text = payload.get("text")
    valid = kind == "briefing.compile" and isinstance(text, str) and 0 < len(text.strip()) <= 16000
    if valid:
        receipt = {"classification": "staging-offline", "briefing": text.strip()}
    else:
        receipt = {"classification": "staging-offline", "reason": "invalid_offline_briefing"}
    if not store.finish(job_id, fence, receipt, failed=not valid):
        return None
    return job_id
