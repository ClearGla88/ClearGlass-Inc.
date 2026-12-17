"""ClearGlass Agent Office API (FastAPI).

Run: ``python office.py serve`` (or ``uvicorn apps.api.main:app`` with
``packages/`` and the project root on PYTHONPATH). OpenAPI docs at /docs.

Every mutating route depends on ``require_operator``; every read on
``require_viewer``. ``tests/test_api.py::test_every_mutating_route_requires_operator``
fails if a new POST/PATCH route is added without the operator gate.
"""

from __future__ import annotations

import asyncio
import logging
import os
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal

ROOT = Path(__file__).resolve().parents[2]
for _p in (ROOT / "packages", ROOT):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request  # noqa: E402
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402
from pydantic import BaseModel, ConfigDict, Field  # noqa: E402

from agent_core.approvals import ApprovalError, Principal  # noqa: E402
from agent_core.models import Decision, Report, Simulation  # noqa: E402
from agent_core.office import Office, OfficeError  # noqa: E402
from agent_core.production_guard import require_nonproduction  # noqa: E402
from agent_core.providers import OfflineProvider, provider_from_env  # noqa: E402
from agent_core.reports import compute_kpis  # noqa: E402
from agent_core.station_floor import FloorError  # noqa: E402
from apps.api.security import RateLimiter, Settings, require_operator, require_viewer  # noqa: E402
from apps.api.snapshot import build_snapshot  # noqa: E402
from apps.worker.auto_start import INTERVAL_SECONDS, run_auto_start  # noqa: E402
from memory_vault.vault import MemoryError_  # noqa: E402
from policy_engine.engine import ActionRequest  # noqa: E402
from revenue_ops.desk import RevenueConflict, RevenueError, RevenueNotFound  # noqa: E402
from simulation.sandbox import SCENARIOS, SimulationError  # noqa: E402

log = logging.getLogger("office.api")

Viewer = Depends(require_viewer)
Operator = Depends(require_operator)


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ReasonBody(Body):
    reason: str = Field(min_length=1, max_length=2000)


class StationGrantBody(ReasonBody):
    mode: Literal["read_only", "read_write"] = "read_only"


class StationProbeBody(Body):
    agent_id: str = Field(pattern=r"^[a-z]+\.[a-z0-9-]{2,40}$")
    reason: str = Field(min_length=8, max_length=2000)


class FloorBody(Body):
    # Shape, limits and room membership are checked by agent_core.station_floor.normalize.
    plan: dict[str, Any]
    reason: str = Field(min_length=8, max_length=2000)


class DecisionBody(Body):
    decision: Literal["approve", "reject", "modify"]
    reason: str = Field(min_length=1, max_length=2000)
    modifications: dict[str, Any] | None = None


class AgentSpec(Body):
    id: str = Field(pattern=r"^[a-z]+\.[a-z0-9-]{2,40}$")
    callsign: str = Field(pattern=r"^CG-[A-Z]{2}-\d{2,3}$")
    name: str = Field(min_length=2, max_length=80)
    department: str
    reports_to: str
    objective: str = Field(min_length=5, max_length=500)
    success_criteria: list[str] = Field(default_factory=list, max_length=10)
    skills: list[str] = Field(default_factory=list, max_length=20)
    permissions: dict[str, str] = Field(default_factory=dict)
    tools: list[str] = Field(default_factory=list, max_length=20)
    memory_scopes: list[str] = Field(default_factory=lambda: ["company"], max_length=10)
    clearance: Literal["public", "internal", "confidential", "restricted"] = "internal"
    room: str | None = None
    desk: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9-]{0,39}$")  # home desk on the station floor


class AgentPatch(Body):
    name: str | None = Field(default=None, min_length=2, max_length=80)
    objective: str | None = Field(default=None, min_length=5, max_length=500)
    success_criteria: list[str] | None = None
    skills: list[str] | None = None
    room: str | None = None
    memory_scopes: list[str] | None = None
    clearance: Literal["public", "internal", "confidential", "restricted"] | None = None
    reports_to: str | None = None
    tools: list[str] | None = None
    permissions: dict[str, str] | None = None
    boundaries: list[str] | None = None


class CloneBody(Body):
    new_id: str = Field(pattern=r"^[a-z]+\.[a-z0-9-]{2,40}$")
    callsign: str = Field(pattern=r"^CG-[A-Z]{2}-\d{2,3}$")


class LifecycleBody(Body):
    reason: str = Field(default="", max_length=500)


class TaskSpec(Body):
    key: str = Field(pattern=r"^[a-z0-9-]{1,40}$")
    title: str = Field(min_length=1, max_length=200)
    assignee: str
    action: dict[str, Any]
    depends_on: list[str] = Field(default_factory=list)
    max_attempts: int = Field(default=2, ge=1, le=5)


class MissionSpec(Body):
    key: str = Field(default="", max_length=60)
    title: str = Field(min_length=3, max_length=200)
    objective: str = Field(min_length=5, max_length=1000)
    department: str
    owner: str
    priority: int = Field(default=3, ge=1, le=5)
    deadline: str | None = None
    deadline_days: int | None = Field(default=None, ge=0, le=365)
    deliverables: list[str] = Field(default_factory=list)
    constraints: list[str] = Field(default_factory=list)
    approval_rules: list[str] = Field(default_factory=list)
    goal_ids: list[str] = Field(default_factory=list)
    mode: Literal["production", "simulation", "plan_first"] = "production"
    tasks: list[TaskSpec] = Field(min_length=1, max_length=50)


class GrantBody(Body):
    domain: str = Field(pattern=r"^[a-z]{2,20}$")
    level: Literal["read", "propose", "write", "execute"]
    constraints: dict[str, Any] = Field(default_factory=dict)
    expires_at: str | None = None


class MissionLifecycleBody(Body):
    reason: str = Field(min_length=1, max_length=2000)


class MemoryBody(Body):
    scope: str = Field(default="company", max_length=80)
    title: str = Field(min_length=2, max_length=200)
    content: str = Field(min_length=1, max_length=20000)
    source: str = Field(min_length=2, max_length=300)
    classification: Literal["public", "internal", "confidential", "restricted"] = "internal"
    tags: list[str] = Field(default_factory=list, max_length=10)
    memory_type: Literal["fact", "lesson", "decision", "preference"] = "fact"
    confidence: float | None = Field(default=None, ge=0, le=1)
    expires_at: str | None = Field(default=None, max_length=40)
    allow_personal_data: bool = False


class MemoryRevision(Body):
    title: str = Field(min_length=2, max_length=200)
    content: str = Field(min_length=1, max_length=20000)
    source: str = Field(min_length=2, max_length=300)
    classification: Literal["public", "internal", "confidential", "restricted"] = "internal"
    memory_type: Literal["fact", "lesson", "decision", "preference"] = "fact"
    confidence: float | None = Field(default=None, ge=0, le=1)
    expires_at: str | None = Field(default=None, max_length=40)
    allow_personal_data: bool = False
    reason: str = Field(min_length=12, max_length=2000)


class MemoryDecision(Body):
    approve: bool
    reason: str = Field(min_length=1, max_length=2000)


class SimulationBody(Body):
    agent_id: str = "sim.scenario-designer"
    scenario_type: str
    title: str = Field(default="", max_length=200)
    assumptions: dict[str, Any]
    options: list[dict[str, Any]] = Field(min_length=1, max_length=6)
    seed: int = Field(default=7, ge=0, le=2**31)
    runs: int = Field(default=2000, ge=100, le=20000)


class EvaluateBody(Body):
    agent_id: str
    action_type: str
    params: dict[str, Any] = Field(default_factory=dict)
    sandbox: bool = False


# -- Revenue Floor bodies. The desk validates every field again; these only refuse unknown fields early. --


class OfferTerms(Body):
    exclusions: list[str] = Field(min_length=1, max_length=20)
    delivery_capacity_per_week: int = Field(ge=1, le=50)
    turnaround_business_days: int = Field(ge=1, le=60)
    payment_due_days: int = Field(ge=0, le=60)
    tax_basis_points: int = Field(ge=0, le=2500)
    terms_ref: str = Field(min_length=3, max_length=300)


class OfferDecisionBody(Body):
    decision: Literal["approve", "reject", "retire"]
    reason: str = Field(min_length=1, max_length=2000)
    terms: OfferTerms | None = None


class RevenueSettingsBody(Body):
    business_name: str = Field(max_length=120)
    mailing_address: str = Field(max_length=300)
    email: str = Field(max_length=254)
    website: str | None = Field(default=None, max_length=300)
    booking_url: str | None = Field(default=None, max_length=300)
    email_connector: Literal["gmail", "microsoft_365"]
    own_payer_emails: list[str] = Field(default_factory=list, max_length=10)
    rehearsal_recipients: list[str] = Field(default_factory=list, max_length=10)


class LeadBody(Body):
    contact_name: str = Field(max_length=120)
    contact_email: str = Field(max_length=254)
    contact_role: str | None = Field(default=None, max_length=120)
    organization: str = Field(max_length=160)
    region: str | None = Field(default=None, max_length=60)
    city: str | None = Field(default=None, max_length=60)
    sector: str | None = Field(default=None, max_length=60)
    employees: int | None = Field(default=None, ge=1, le=1_000_000)
    stated_need: str | None = Field(default=None, max_length=2000)
    source: str = Field(max_length=40)
    source_ref: str = Field(max_length=300)
    consent_basis: str = Field(max_length=40)
    consent_evidence: str | None = Field(default=None, max_length=300)
    consent_date: str | None = Field(default=None, max_length=10)
    rehearsal: bool = False


class FactsBody(Body):
    contact_role: str | None = Field(default=None, max_length=120)
    region: str | None = Field(default=None, max_length=60)
    city: str | None = Field(default=None, max_length=60)
    sector: str | None = Field(default=None, max_length=60)
    employees: int | None = Field(default=None, ge=1, le=1_000_000)
    stated_need: str | None = Field(default=None, max_length=2000)


class ResearchFact(Body):
    text: str = Field(max_length=500)
    source: str | None = Field(default=None, max_length=300)


class ResearchBody(Body):
    facts: list[ResearchFact] = Field(min_length=1, max_length=20)


class AdvanceBody(Body):
    offer_sku: str | None = Field(default=None, max_length=40)


class CustomerEventBody(Body):
    kind: Literal["reply_received", "meeting_booked", "quote_requested", "opt_out"]
    external_ref: str = Field(max_length=300)
    occurred_at: str = Field(max_length=40)
    note: str = Field(default="", max_length=500)


class AcceptanceBody(Body):
    evidence_ref: str = Field(max_length=300)
    accepted_at: str = Field(max_length=40)
    quoted_total_cents: int = Field(ge=1)


class ReceiptBody(Body):
    external_ref: str = Field(max_length=200)
    executed_at: str = Field(max_length=40)
    payload_digest: str = Field(pattern=r"^[0-9a-f]{64}$")


class VerifyBody(Body):
    record: dict[str, Any]


class PaymentBody(Body):
    record: dict[str, Any]
    raw_record: dict[str, Any]


class HandoffBody(Body):
    authorization_ref: str = Field(max_length=300)


class AbandonBody(Body):
    reason: str = Field(min_length=1, max_length=2000)
    reconciliation: str = Field(default="", max_length=2000)


class SuppressionBody(Body):
    address: str = Field(max_length=254)
    reason: str = Field(max_length=300)
    source_ref: str = Field(max_length=300)


class CostBody(Body):
    description: str = Field(max_length=200)
    amount_cents: int = Field(ge=1)
    currency: str = Field(max_length=3)
    evidence_ref: str = Field(max_length=300)
    occurred_at: str = Field(max_length=40)


def _office(request: Request) -> Office:
    return request.app.state.office


def create_app(office: Office | None = None, settings: Settings | None = None) -> FastAPI:
    holder: dict[str, Any] = {}

    if office is None:
        require_nonproduction(settings.env if settings else os.environ.get("OFFICE_ENV", "development"))

    @asynccontextmanager
    async def lifespan(app: FastAPI):  # noqa: ANN202
        stop = asyncio.Event()
        worker = asyncio.create_task(run_auto_start(app.state.office, stop)) if app.state.auto_start else None
        try:
            yield
        finally:
            if worker is not None:
                stop.set()
                await worker  # wait before closing the shared SQLite connection
            if holder.get("owned"):
                app.state.office.store.close()

    if office is None:
        office = Office(
            ROOT, db_path=os.environ.get("OFFICE_DB", str(ROOT / "var" / "office.db")), provider=provider_from_env()
        )
        holder["owned"] = True
    settings = settings or Settings.from_env(office.company().operator["id"])
    settings.validate()
    require_nonproduction(settings.env)
    if settings.env == "local" and not isinstance(office.provider, OfflineProvider):
        raise RuntimeError("Local mode requires the offline provider")
    auto_start = os.environ.get("OFFICE_AUTO_START") == "1"
    if auto_start and (not settings.operator_token or not isinstance(office.provider, OfflineProvider)):
        raise RuntimeError("Automatic startup requires operator authentication and the offline template provider")

    app = FastAPI(
        title="ClearGlass Agent Office API",
        version="0.1.0",
        lifespan=lifespan,
        description="Governed operations API. Every agent action passes the nine-step policy pipeline.",
    )
    app.state.office = office
    app.state.settings = settings
    app.state.auto_start = auto_start
    app.state.limiter = RateLimiter(settings.mutations_per_minute)
    if settings.cors_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=list(settings.cors_origins),
            allow_credentials=False,
            allow_methods=["GET", "POST", "PATCH"],
            allow_headers=["Authorization", "Content-Type"],
        )

    @app.middleware("http")
    async def headers(request: Request, call_next):  # noqa: ANN001, ANN202
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Cache-Control"] = "no-store"
        response.headers["Referrer-Policy"] = "no-referrer"
        if settings.open_mode:
            response.headers["X-Office-Auth"] = "development-open"
        return response

    @app.exception_handler(OfficeError)
    async def office_error(_: Request, exc: OfficeError) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, status_code=400)

    @app.exception_handler(ApprovalError)
    async def approval_error(_: Request, exc: ApprovalError) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, status_code=409)

    @app.exception_handler(FloorError)
    async def floor_error(_: Request, exc: FloorError) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, status_code=400)

    @app.exception_handler(MemoryError_)
    async def memory_error(_: Request, exc: MemoryError_) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, status_code=400)

    @app.exception_handler(SimulationError)
    async def sim_error(_: Request, exc: SimulationError) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, status_code=400)

    @app.exception_handler(RevenueError)
    async def revenue_error(_: Request, exc: RevenueError) -> JSONResponse:
        status = 404 if isinstance(exc, RevenueNotFound) else 409 if isinstance(exc, RevenueConflict) else 400
        return JSONResponse({"detail": str(exc)}, status_code=status)

    @app.exception_handler(Exception)
    async def unhandled(_: Request, exc: Exception) -> JSONResponse:
        log.exception("unhandled error")
        return JSONResponse({"detail": "internal error"}, status_code=500)

    # -- health ------------------------------------------------------------------
    @app.get("/health", tags=["health"])
    def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/ready", tags=["health"])
    def ready(request: Request) -> JSONResponse:
        result = _office(request).readiness()
        return JSONResponse(result, status_code=200 if result["ready"] else 503)

    @app.get("/session", tags=["health"])
    def session(p: Principal = Viewer) -> dict[str, Any]:
        return {"principal": p.to_dict(), "mode": "development-open" if settings.open_mode else settings.env}

    # -- headquarters ---------------------------------------------------------------
    @app.get("/snapshot", tags=["headquarters"])
    def snapshot(request: Request, _: Principal = Viewer) -> dict[str, Any]:
        return {
            **build_snapshot(_office(request)),
            "auto_start": {"enabled": request.app.state.auto_start, "interval_seconds": INTERVAL_SECONDS},
        }

    @app.get("/kpis", tags=["headquarters"])
    def kpis(request: Request, _: Principal = Viewer) -> dict[str, Any]:
        return compute_kpis(_office(request))

    @app.get("/departments", tags=["headquarters"])
    def departments(request: Request, _: Principal = Viewer) -> list[dict[str, Any]]:
        return [d.to_dict() for d in _office(request).departments()]

    # -- agents -------------------------------------------------------------------------
    @app.get("/agents", tags=["agents"])
    def agents(request: Request, _: Principal = Viewer) -> list[dict[str, Any]]:
        return [a.to_dict() for a in _office(request).agents()]

    @app.get("/agents/{agent_id}", tags=["agents"])
    def agent(agent_id: str, request: Request, _: Principal = Viewer) -> dict[str, Any]:
        o = _office(request)
        a = o.agent(agent_id)
        if a is None:
            raise HTTPException(404, "unknown agent")
        return {"agent": a.to_dict(), "audit": o.audit.events(subject=agent_id, limit=50)}

    @app.post("/agents", tags=["agents"], status_code=201)
    def hire(body: AgentSpec, request: Request, p: Principal = Operator) -> dict[str, Any]:
        spec = body.model_dump(exclude_none=True)
        return _office(request).hire_agent(spec, p).to_dict()

    @app.post("/agents/{agent_id}/clone", tags=["agents"], status_code=201)
    def clone(agent_id: str, body: CloneBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _office(request).clone_agent(agent_id, body.new_id, body.callsign, p).to_dict()

    @app.patch("/agents/{agent_id}", tags=["agents"])
    def edit(agent_id: str, body: AgentPatch, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _office(request).update_agent(agent_id, body.model_dump(exclude_none=True), p).to_dict()

    @app.get("/agents/{agent_id}/grants", tags=["agents"])
    def grants(agent_id: str, request: Request, _: Principal = Viewer) -> list[dict[str, Any]]:
        return [g.to_dict() for g in _office(request).grants(agent_id)]

    @app.post("/agents/{agent_id}/grants", tags=["agents"], status_code=201)
    def grant(agent_id: str, body: GrantBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return (
            _office(request)
            .grant(agent_id, body.domain, body.level, p, constraints=body.constraints, expires_at=body.expires_at)
            .to_dict()
        )

    @app.post("/agents/{agent_id}/grants/{domain}/revoke", tags=["agents"])
    def revoke(
        agent_id: str, domain: str, body: ReasonBody, request: Request, p: Principal = Operator
    ) -> dict[str, Any]:
        return _office(request).revoke_grant(agent_id, domain, p, body.reason).to_dict()

    @app.post("/agents/{agent_id}/{action}", tags=["agents"])
    def lifecycle(
        agent_id: str,
        action: Literal["pause", "resume", "retire"],
        body: LifecycleBody,
        request: Request,
        p: Principal = Operator,
    ) -> dict[str, Any]:
        return _office(request).set_agent_lifecycle(agent_id, action, p, body.reason).to_dict()

    # -- missions -----------------------------------------------------------------------
    @app.get("/missions", tags=["missions"])
    def missions(request: Request, _: Principal = Viewer) -> list[dict[str, Any]]:
        return [m.to_dict() for m in _office(request).missions()]

    @app.post("/missions", tags=["missions"], status_code=201)
    def create_mission(body: MissionSpec, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _office(request).create_mission(body.model_dump(), created_by=p.id).to_dict()

    @app.get("/missions/{mission_id}", tags=["missions"])
    def mission(mission_id: str, request: Request, _: Principal = Viewer) -> dict[str, Any]:
        try:
            return _office(request).mission_detail(mission_id)
        except OfficeError as exc:
            raise HTTPException(404, str(exc)) from exc

    @app.post("/missions/{mission_id}/run", tags=["missions"])
    def run_mission(mission_id: str, request: Request, _: Principal = Operator) -> dict[str, Any]:
        return _office(request).run_mission(mission_id)

    @app.post("/missions/{mission_id}/{action}", tags=["missions"])
    def mission_lifecycle(
        mission_id: str,
        action: Literal["pause", "resume", "cancel"],
        body: MissionLifecycleBody,
        request: Request,
        p: Principal = Operator,
    ) -> dict[str, Any]:
        return _office(request).set_mission_lifecycle(mission_id, action, p, body.reason).to_dict()

    @app.post("/daily-loop/run", tags=["missions"])
    def daily_loop(request: Request, _: Principal = Operator) -> dict[str, Any]:
        from apps.worker.daily_loop import run_daily_loop

        return run_daily_loop(_office(request), ROOT / "demo" / "missions.json")

    # -- collaboration ------------------------------------------------------------------
    @app.get("/messages", tags=["collaboration"])
    def messages(
        request: Request,
        thread_id: str | None = None,
        kind: str | None = None,
        limit: int = Query(200, ge=1, le=1000),
        _: Principal = Viewer,
    ) -> list[dict[str, Any]]:
        return [m.to_dict() for m in _office(request).messages(thread_id=thread_id, kind=kind, limit=limit)]

    @app.get("/decisions", tags=["collaboration"])
    def decisions(request: Request, _: Principal = Viewer) -> list[dict[str, Any]]:
        return [d.to_dict() for d in _office(request).store.list(Decision, newest_first=True)]

    # -- approvals ------------------------------------------------------------------------
    @app.get("/approvals", tags=["approvals"])
    def approvals(
        request: Request, status_: str | None = Query(None, alias="status"), _: Principal = Viewer
    ) -> list[dict[str, Any]]:
        return [a.to_dict() for a in _office(request).desk.list(status_)]

    @app.get("/approvals/{approval_id}", tags=["approvals"])
    def approval(approval_id: str, request: Request, _: Principal = Viewer) -> dict[str, Any]:
        a = _office(request).desk.get(approval_id)
        if a is None:
            raise HTTPException(404, "unknown approval")
        return a.to_dict()

    @app.post("/approvals/{approval_id}/decision", tags=["approvals"])
    def decide(approval_id: str, body: DecisionBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return (
            _office(request).decide_approval(approval_id, p, body.decision, body.reason, body.modifications).to_dict()
        )

    # -- knowledge vault ----------------------------------------------------------------------
    @app.get("/memory", tags=["knowledge"])
    def memory(request: Request, layer: str | None = None, _: Principal = Viewer) -> list[dict[str, Any]]:
        return [r.to_dict() for r in _office(request).memory.all(layer)]

    @app.post("/memory", tags=["knowledge"], status_code=201)
    def add_memory(body: MemoryBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        b = body.model_dump()
        return (
            _office(request)
            .memory.add_approved(
                p.id,
                b["scope"],
                b["title"],
                b["content"],
                b["source"],
                b["classification"],
                b["tags"],
                memory_type=b["memory_type"],
                confidence=b["confidence"],
                expires_at=b["expires_at"],
                allow_personal_data=b["allow_personal_data"],
            )
            .to_dict()
        )

    @app.post("/memory/{record_id}/decision", tags=["knowledge"])
    def decide_memory(
        record_id: str, body: MemoryDecision, request: Request, p: Principal = Operator
    ) -> dict[str, Any]:
        return _office(request).memory.decide(record_id, p.id, body.approve, body.reason).to_dict()

    @app.post("/memory/{record_id}/revise", tags=["knowledge"])
    def revise_memory(
        record_id: str, body: MemoryRevision, request: Request, p: Principal = Operator
    ) -> dict[str, Any]:
        return _office(request).memory.revise(record_id, p.id, **body.model_dump()).to_dict()

    @app.post("/memory/{record_id}/retire", tags=["knowledge"])
    def retire_memory(record_id: str, body: ReasonBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _office(request).memory.retire(record_id, p.id, body.reason).to_dict()

    # -- simulation chamber ----------------------------------------------------------------------
    @app.get("/simulations/scenarios", tags=["simulation"])
    def scenarios(_: Principal = Viewer) -> dict[str, Any]:
        return {
            k: {
                "description": s.description,
                "objective": s.objective,
                "direction": s.direction,
                "metrics": list(s.metrics),
                "example": s.example,
            }
            for k, s in SCENARIOS.items()
        }

    @app.get("/simulations", tags=["simulation"])
    def simulations(request: Request, _: Principal = Viewer) -> list[dict[str, Any]]:
        return [s.to_dict() for s in _office(request).simulations()]

    @app.get("/simulations/{sim_id}", tags=["simulation"])
    def simulation(sim_id: str, request: Request, _: Principal = Viewer) -> dict[str, Any]:
        s = _office(request).store.get(Simulation, sim_id)
        if s is None:
            raise HTTPException(404, "unknown simulation")
        return s.to_dict()

    @app.post("/simulations", tags=["simulation"], status_code=201)
    def run_simulation(
        body: SimulationBody,
        request: Request,
        _: Principal = Operator,
        idempotency_key: str | None = Header(default=None, max_length=200),
    ) -> dict[str, Any]:
        spec = body.model_dump()
        result = _office(request).run_simulation(spec.pop("agent_id"), spec, idempotency_key=idempotency_key)
        if result.status != "completed":
            raise HTTPException(400, result.error or result.status)
        return {
            "status": result.status,
            "replayed": result.replayed,
            "trace": result.trace(),
            "result": result.output["artifact"],  # type: ignore[index]
        }

    # -- briefing room ---------------------------------------------------------------------------
    @app.get("/reports", tags=["reports"])
    def reports(request: Request, kind: str | None = None, _: Principal = Viewer) -> list[dict[str, Any]]:
        items = _office(request).store.list(Report, lambda r: kind is None or r.kind == kind, newest_first=True)
        return [
            {"id": r.id, "kind": r.kind, "title": r.title, "period": r.period, "generated_at": r.generated_at}
            for r in items
        ]

    @app.get("/reports/latest/{kind}", tags=["reports"])
    def latest_report(kind: str, request: Request, _: Principal = Viewer) -> dict[str, Any]:
        r = _office(request).latest_report(kind)
        if r is None:
            raise HTTPException(404, "no report of that kind yet")
        return r.to_dict()

    @app.get("/reports/{report_id}", tags=["reports"])
    def report(report_id: str, request: Request, _: Principal = Viewer) -> dict[str, Any]:
        r = _office(request).store.get(Report, report_id)
        if r is None:
            raise HTTPException(404, "unknown report")
        return r.to_dict()

    # -- audit and policy -----------------------------------------------------------------------
    @app.get("/audit", tags=["audit"])
    def audit(
        request: Request,
        limit: int = Query(100, ge=1, le=1000),
        offset: int = Query(0, ge=0),
        subject: str | None = None,
        event_type: str | None = None,
        _: Principal = Viewer,
    ) -> list[dict[str, Any]]:
        return _office(request).audit.events(limit=limit, offset=offset, subject=subject, event_type=event_type)

    @app.get("/audit/verify", tags=["audit"])
    def audit_verify(request: Request, _: Principal = Viewer) -> dict[str, Any]:
        return _office(request).audit.verify().to_dict()

    @app.get("/policy", tags=["policy"])
    def policy(request: Request, _: Principal = Viewer) -> dict[str, Any]:
        return _office(request).policy.raw

    @app.get("/policy/shadow-report", tags=["policy"])
    def shadow_report(request: Request, _: Principal = Viewer) -> dict[str, Any]:
        """Where candidate rules would have decided differently. Never enforced."""
        return _office(request).shadow_report()

    @app.post("/policy/evaluate", tags=["policy"])
    def evaluate(body: EvaluateBody, request: Request, _: Principal = Operator) -> dict[str, Any]:
        """Dry run: steps 1-6 only. Nothing executes and nothing is written."""
        gate = _office(request).evaluate(
            ActionRequest(
                agent_id=body.agent_id, action_type=body.action_type, params=body.params, sandbox=body.sandbox
            )
        )
        return gate.to_dict()

    @app.get("/tools", tags=["policy"])
    def tools(request: Request, _: Principal = Viewer) -> list[dict[str, Any]]:
        return [t.to_dict() for t in _office(request).tool_list()]

    @app.get("/vault", tags=["policy"])
    def vault(request: Request, _: Principal = Viewer) -> list[dict[str, Any]]:
        o = _office(request)
        return o.vault.describe(o.tool_list())

    # -- emergency stop ---------------------------------------------------------------------------
    @app.get("/stations", tags=["stations"])
    def station_inventory(request: Request, _: Principal = Viewer) -> dict[str, Any]:
        from agent_core.station_capabilities import inventory

        return inventory(_office(request))

    @app.post("/stations/{station}/state/{status}", tags=["stations"])
    def station_state(
        station: str, status: str, body: ReasonBody, request: Request, p: Principal = Operator
    ) -> dict[str, Any]:
        from agent_core.station_capabilities import configure

        return configure(_office(request), p, station, status, body.reason)

    @app.post("/stations/{station}/grants/{agent_id}/{allow}", tags=["stations"])
    def station_grant(
        station: str, agent_id: str, allow: bool, body: StationGrantBody, request: Request, p: Principal = Operator
    ) -> dict[str, Any]:
        from agent_core.station_capabilities import grant

        return grant(_office(request), p, station, agent_id, allow, body.reason, body.mode)

    @app.post("/stations/{station}/probe", tags=["stations"], status_code=201)
    def station_probe(
        station: Literal["dish", "studio", "workbench"],
        body: StationProbeBody,
        request: Request,
        p: Principal = Operator,
    ) -> dict[str, Any]:
        from agent_core.station_adapters import WEB_URL, workbench_parameters
        from agent_core.station_capabilities import capability_block
        from agent_core.station_console import blocked_reason

        office = _office(request)
        actions = {
            "dish": ("station.web_read", "station.dish", {"url": WEB_URL}),
            "studio": ("station.image_generate", "station.studio", {"palette": "blue"}),
            "workbench": (
                "station.terminal_check",
                "station.workbench",
                workbench_parameters(),
            ),
        }
        action, tool, params = actions[station]
        agent = office.agent(body.agent_id)
        if agent is None or tool not in agent.tools:
            raise HTTPException(403, "agent must already hold the matching tool")
        if office.halted:
            raise HTTPException(409, "emergency stop engaged")
        denied = blocked_reason(office) or capability_block(office, agent.id, action)
        if denied:
            raise HTTPException(409, denied)
        if agent.status not in ("idle", "completed", "failed"):
            raise HTTPException(409, "agent unavailable for a new probe")
        mission = office.create_mission(
            {
                "title": f"Station probe: {station}",
                "objective": "Execute the bounded station verification through existing governance.",
                "department": agent.department,
                "owner": agent.id,
                "mode": "production",
                "constraints": ["Station probe only; no commercial action", body.reason],
                "tasks": [
                    {
                        "key": "probe",
                        "title": f"Verify {station}",
                        "assignee": agent.id,
                        "action": {"type": action, "params": params},
                        "max_attempts": 1,
                    }
                ],
            },
            created_by=p.id,
        )
        office.log(p.id, "human", "station.probe_requested", mission.id, {"station": station, "reason": body.reason})
        office.run_mission(mission.id)
        return office.mission_detail(mission.id)

    @app.get("/stations/floor", tags=["stations"])
    def floor_state(request: Request, _: Principal = Viewer) -> dict[str, Any]:
        from agent_core.station_floor import describe

        return describe(_office(request))

    @app.post("/stations/floor", tags=["stations"])
    def floor_save(body: FloorBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        from agent_core.station_floor import save

        return save(_office(request), p, body.plan, body.reason)

    @app.post("/stations/floor/clear", tags=["stations"])
    def floor_clear(body: ReasonBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        from agent_core.station_floor import clear

        return clear(_office(request), p, body.reason)

    @app.get("/stations/console", tags=["stations"])
    def console_state(request: Request, _: Principal = Viewer) -> dict[str, Any]:
        from agent_core.station_console import snapshot

        return snapshot(_office(request))

    @app.post("/stations/console/{status}", tags=["stations"])
    def console_status(status: str, body: ReasonBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        from agent_core.station_console import set_status

        return set_status(_office(request), p, status, body.reason)

    @app.get("/emergency-stop", tags=["emergency"])
    def emergency_state(request: Request, _: Principal = Viewer) -> dict[str, Any]:
        return _office(request).halt_state()

    @app.post("/emergency-stop", tags=["emergency"])
    def emergency_stop(body: ReasonBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _office(request).emergency_stop(p, body.reason)

    @app.post("/emergency-stop/release", tags=["emergency"])
    def emergency_release(body: ReasonBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _office(request).release_emergency_stop(p, body.reason)

    # -- revenue floor ------------------------------------------------------------------------------
    # Every write is an operator act. The office never contacts a provider: external steps are
    # released as tickets a person executes through the connector, then recorded and verified here.

    def _desk(request: Request):  # noqa: ANN202 - RevenueDesk
        return _office(request).revenue

    @app.get("/revenue", tags=["revenue"])
    def revenue(request: Request, _: Principal = Viewer) -> dict[str, Any]:
        return _desk(request).snapshot()

    @app.get("/revenue/opportunities/{opp_id}", tags=["revenue"])
    def revenue_opportunity(opp_id: str, request: Request, _: Principal = Viewer) -> dict[str, Any]:
        return _desk(request).detail(opp_id)

    @app.post("/revenue/offers/{sku}/decision", tags=["revenue"])
    def revenue_offer_decision(
        sku: str, body: OfferDecisionBody, request: Request, p: Principal = Operator
    ) -> dict[str, Any]:
        terms = body.terms.model_dump() if body.terms else None
        return _desk(request).decide_offer(p, sku, body.decision, body.reason, terms)

    @app.post("/revenue/settings", tags=["revenue"])
    def revenue_settings(body: RevenueSettingsBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).set_settings(p, body.model_dump(exclude_none=True)) or {}

    @app.post("/revenue/opportunities", tags=["revenue"], status_code=201)
    def revenue_intake(body: LeadBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).intake(p, body.model_dump(exclude_none=True)).to_dict()

    @app.post("/revenue/opportunities/{opp_id}/facts", tags=["revenue"])
    def revenue_facts(opp_id: str, body: FactsBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).update_facts(p, opp_id, body.model_dump(exclude_none=True)).to_dict()

    @app.post("/revenue/opportunities/{opp_id}/research", tags=["revenue"])
    def revenue_research(opp_id: str, body: ResearchBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        facts = [f.model_dump(exclude_none=True) for f in body.facts]
        return _desk(request).add_research(p, opp_id, facts).to_dict()

    @app.post("/revenue/opportunities/{opp_id}/advance", tags=["revenue"])
    def revenue_advance(opp_id: str, body: AdvanceBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).advance(p, opp_id, body.offer_sku)

    @app.post("/revenue/opportunities/{opp_id}/events", tags=["revenue"])
    def revenue_event(
        opp_id: str, body: CustomerEventBody, request: Request, p: Principal = Operator
    ) -> dict[str, Any]:
        return (
            _desk(request).record_event(p, opp_id, body.kind, body.external_ref, body.occurred_at, body.note).to_dict()
        )

    @app.post("/revenue/opportunities/{opp_id}/acceptance", tags=["revenue"])
    def revenue_acceptance(
        opp_id: str, body: AcceptanceBody, request: Request, p: Principal = Operator
    ) -> dict[str, Any]:
        desk = _desk(request)
        return desk.record_acceptance(p, opp_id, body.evidence_ref, body.accepted_at, body.quoted_total_cents).to_dict()

    @app.post("/revenue/opportunities/{opp_id}/payments", tags=["revenue"])
    def revenue_payment(opp_id: str, body: PaymentBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).import_payment(p, opp_id, body.record, body.raw_record)

    @app.post("/revenue/opportunities/{opp_id}/handoff", tags=["revenue"])
    def revenue_handoff(opp_id: str, body: HandoffBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).handoff(p, opp_id, body.authorization_ref).to_dict()

    @app.post("/revenue/opportunities/{opp_id}/close", tags=["revenue"])
    def revenue_close(opp_id: str, body: ReasonBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).close(p, opp_id, body.reason).to_dict()

    @app.post("/revenue/actions/{action_id}/release", tags=["revenue"])
    def revenue_release(action_id: str, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).release(p, action_id).to_dict()

    @app.post("/revenue/actions/{action_id}/receipt", tags=["revenue"])
    def revenue_receipt(action_id: str, body: ReceiptBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        desk = _desk(request)
        return desk.record_receipt(p, action_id, body.external_ref, body.executed_at, body.payload_digest).to_dict()

    @app.post("/revenue/actions/{action_id}/verify", tags=["revenue"])
    def revenue_verify(action_id: str, body: VerifyBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).verify(p, action_id, body.record).to_dict()

    @app.post("/revenue/actions/{action_id}/abandon", tags=["revenue"])
    def revenue_abandon(action_id: str, body: AbandonBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).abandon(p, action_id, body.reason, body.reconciliation).to_dict()

    @app.post("/revenue/suppressions", tags=["revenue"], status_code=201)
    def revenue_suppression(body: SuppressionBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).add_suppression(p, body.address, body.reason, body.source_ref)

    @app.post("/revenue/costs", tags=["revenue"], status_code=201)
    def revenue_cost(body: CostBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).record_cost(
            p, body.description, body.amount_cents, body.currency, body.evidence_ref, body.occurred_at
        )

    @app.post("/revenue/cycle", tags=["revenue"])
    def revenue_cycle(request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).cycle(p)

    @app.post("/revenue/pause", tags=["revenue"])
    def revenue_pause(body: ReasonBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).pause(p, body.reason)

    @app.post("/revenue/resume", tags=["revenue"])
    def revenue_resume(body: ReasonBody, request: Request, p: Principal = Operator) -> dict[str, Any]:
        return _desk(request).resume(p, body.reason)

    return app


def __getattr__(name: str) -> Any:
    # ``uvicorn apps.api.main:app`` builds the app on first access, not at import,
    # so importing this module in tests never opens the default database.
    if name == "app":
        globals()["app"] = create_app()
        return globals()["app"]
    raise AttributeError(name)
