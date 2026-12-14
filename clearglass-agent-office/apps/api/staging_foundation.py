"""Separate, explicitly constructed staging API. No legacy or external actions."""

from collections.abc import Callable
from typing import Annotated, Literal
from uuid import UUID

from fastapi import Depends, FastAPI, Header, HTTPException
from psycopg import Connection
from pydantic import BaseModel, ConfigDict, Field

from agent_core.oidc_boundary import IdentityError, TokenVerifier
from agent_core.postgres_candidate import BoundaryError, PostgresCandidate


class DraftBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: str = Field(min_length=1, max_length=16000)


class JobBody(DraftBody):
    kind: Literal["content.draft", "briefing.compile"]


def create_staging_app(verifier: TokenVerifier, connect: Callable[[], Connection]) -> FastAPI:
    if verifier.environment != "staging":
        raise RuntimeError("foundation is staging only")
    app = FastAPI(title="ClearGlass Staging Foundation", docs_url=None, redoc_url=None, openapi_url=None)

    def candidate(authorization: Annotated[str | None, Header()] = None) -> PostgresCandidate:
        scheme, _, token = (authorization or "").partition(" ")
        if scheme.lower() != "bearer" or not token:
            raise HTTPException(401, "authentication required", headers={"WWW-Authenticate": "Bearer"})
        try:
            identity = verifier.authenticate(token)
        except IdentityError as exc:
            raise HTTPException(401, "invalid access token") from exc
        return PostgresCandidate(connect, identity)

    def operator(authorization: Annotated[str | None, Header()] = None) -> PostgresCandidate:
        store = candidate(authorization)
        if store.identity.role != "operator":
            raise HTTPException(403, "operator role required")
        return store

    @app.get("/session")
    def session(store: Annotated[PostgresCandidate, Depends(candidate)]) -> dict[str, str]:
        return {
            "subject": store.identity.subject,
            "tenant": store.identity.tenant,
            "environment": store.identity.environment,
            "role": store.identity.role,
        }

    @app.put("/drafts/{record_id}")
    def put_draft(
        record_id: UUID, body: DraftBody, store: Annotated[PostgresCandidate, Depends(operator)]
    ) -> dict[str, str]:
        store.put("draft", str(record_id), {"text": body.text})
        return {"status": "stored", "classification": "staging"}

    @app.get("/drafts/{record_id}")
    def get_draft(record_id: UUID, store: Annotated[PostgresCandidate, Depends(candidate)]) -> dict[str, str]:
        draft = store.get("draft", str(record_id))
        if draft is None:
            raise HTTPException(404, "draft not found")
        return draft

    @app.post("/jobs/{job_id}")
    def enqueue_job(
        job_id: UUID, body: JobBody, store: Annotated[PostgresCandidate, Depends(operator)]
    ) -> dict[str, str]:
        try:
            created = store.enqueue(job_id, body.kind, {"text": body.text})
        except BoundaryError as exc:
            raise HTTPException(409, "job rejected") from exc
        return {"status": "queued" if created else "existing", "classification": "staging"}

    return app
