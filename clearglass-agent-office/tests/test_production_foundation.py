"""Candidate boundary tests; database tests use a disposable PostgreSQL instance."""

import os
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import jwt
import psycopg
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from psycopg import sql

from agent_core.oidc_boundary import Identity, IdentityError, TokenVerifier
from agent_core.postgres_candidate import BoundaryError, PostgresCandidate
from agent_core.production_guard import require_nonproduction
from apps.api.staging_foundation import create_staging_app


def test_production_remains_blocked():
    require_nonproduction("development")
    require_nonproduction("test")
    with pytest.raises(RuntimeError, match="Production release blocked"):
        require_nonproduction("production")


def test_signed_token_boundary():
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    identity = Identity("operator", "clearglass", "staging", "operator")
    verifier = TokenVerifier(
        "https://issuer.example",
        "office-api",
        {"pinned": key.public_key()},
        {"operator": identity},
        "clearglass",
        "staging",
        "mfa",
    )
    now = datetime.now(UTC)
    claims = {
        "iss": verifier.issuer,
        "aud": verifier.audience,
        "sub": identity.subject,
        "iat": now,
        "exp": now + timedelta(minutes=5),
        "tenant_id": identity.tenant,
        "environment": identity.environment,
        "acr": "mfa",
    }

    def token(**changes):
        return jwt.encode({**claims, **changes}, key, algorithm="RS256", headers={"kid": "pinned", "typ": "at+jwt"})

    assert verifier.authenticate(token()) == identity
    for change in (
        {"aud": "other-api"},
        {"iss": "https://other.example"},
        {"tenant_id": "other"},
        {"environment": "production"},
        {"acr": "password"},
        {"sub": "unassigned"},
        {"exp": now - timedelta(seconds=1)},
    ):
        with pytest.raises(IdentityError):
            verifier.authenticate(token(**change))
    with pytest.raises(IdentityError):
        verifier.authenticate(jwt.encode(claims, "x" * 32, algorithm="HS256", headers={"kid": "pinned"}))


@pytest.fixture
def pg_connect():
    url = os.environ.get("OFFICE_TEST_PG_URL")
    if not url:
        pytest.skip("OFFICE_TEST_PG_URL not set")
    suffix = uuid4().hex
    database = "candidate_" + suffix
    roles = {"clearglass": "candidate_a_" + suffix, "other": "candidate_b_" + suffix}
    admin = psycopg.connect(url, autocommit=True)
    admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(database)))
    for role in roles.values():
        admin.execute(sql.SQL("CREATE ROLE {} NOLOGIN").format(sql.Identifier(role)))
    dsn = url.rsplit("/", 1)[0] + "/" + database
    try:
        with psycopg.connect(dsn) as conn:
            migration = Path(__file__).resolve().parents[1] / "infra/db/hardening/001_runtime.sql"
            conn.execute(migration.read_text(encoding="utf-8"))
            conn.execute(migration.with_name("002_job_events.sql").read_text(encoding="utf-8"))
            for tenant, role in roles.items():
                conn.execute(
                    "INSERT INTO cg_runtime.role_bindings (db_role, tenant, environment) VALUES (%s, %s, 'staging')",
                    (role, tenant),
                )
                conn.execute(sql.SQL("GRANT USAGE ON SCHEMA cg_runtime TO {}").format(sql.Identifier(role)))
                conn.execute(sql.SQL("GRANT SELECT ON cg_runtime.role_bindings TO {}").format(sql.Identifier(role)))
                conn.execute(
                    sql.SQL("GRANT SELECT, INSERT ON cg_runtime.job_events TO {}").format(sql.Identifier(role))
                )
                conn.execute(
                    sql.SQL("GRANT SELECT, INSERT, UPDATE ON cg_runtime.records, cg_runtime.jobs TO {}").format(
                        sql.Identifier(role)
                    )
                )

        def connect_for(tenant):
            def connect():
                conn = psycopg.connect(dsn)
                conn.execute(sql.SQL("SET ROLE {}").format(sql.Identifier(roles[tenant])))
                conn.commit()
                return conn

            return connect

        yield connect_for
    finally:
        admin.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(database)))
        for role in roles.values():
            admin.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(role)))
        admin.close()


def test_scoped_records_and_durable_leases(pg_connect):
    a = PostgresCandidate(pg_connect("clearglass"), Identity("a", "clearglass", "staging", "operator"))
    b = PostgresCandidate(pg_connect("other"), Identity("b", "other", "staging", "operator"))
    viewer = PostgresCandidate(pg_connect("clearglass"), Identity("v", "clearglass", "staging", "viewer"))
    a.put("draft", "same", {"tenant": "a"})
    assert b.get("draft", "same") is None
    b.put("draft", "same", {"tenant": "b"})
    assert viewer.get("draft", "same") == {"tenant": "a"}
    with pytest.raises(BoundaryError):
        viewer.put("draft", "same", {})
    with pytest.raises(BoundaryError):
        a.enqueue(uuid4(), "payments.send", {})
    with pytest.raises(BoundaryError):
        PostgresCandidate(pg_connect("clearglass"), Identity("a", "clearglass", "production", "operator"))
    job = uuid4()
    assert a.enqueue(job, "content.draft", {"text": "draft"})
    assert not a.enqueue(job, "content.draft", {"text": "draft"})
    with pytest.raises(BoundaryError):
        a.enqueue(job, "content.draft", {"text": "different"})
    assert b.claim() is None
    claimed = a.claim()
    assert claimed is not None
    job_id, kind, payload, fence = claimed
    assert (job_id, kind, payload) == (job, "content.draft", {"text": "draft"})
    assert a.claim() is None
    assert not b.finish(job, fence, {})
    assert not a.finish(job, uuid4(), {})
    assert a.finish(job, fence, {"draft": "done"})
    assert not a.finish(job, fence, {})
    assert a.claim() is None


def test_api_production_startup_refused(monkeypatch):
    from apps.api.main import create_app

    monkeypatch.setenv("OFFICE_ENV", "production")
    with pytest.raises(RuntimeError, match="Production release blocked"):
        create_app()


def test_db_role_cannot_impersonate_another_tenant(pg_connect):
    a = PostgresCandidate(pg_connect("clearglass"), Identity("a", "clearglass", "staging", "operator"))
    a.put("draft", "private", {"text": "fixture"})
    wrong_role = PostgresCandidate(pg_connect("other"), Identity("a", "clearglass", "staging", "operator"))
    with pytest.raises(BoundaryError, match="database role does not match"):
        wrong_role.get("draft", "private")
    with pg_connect("other")() as conn:
        conn.execute("SELECT set_config('cg.tenant', 'clearglass', true)")
        conn.execute("SELECT set_config('cg.environment', 'staging', true)")
        assert conn.execute("SELECT data FROM cg_runtime.records").fetchall() == []
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute(
                "INSERT INTO cg_runtime.records (tenant, environment, kind, record_id, data) "
                "VALUES ('clearglass', 'staging', 'draft', 'forged', '{}')"
            )


def test_authenticated_enqueue_persists_one_fenced_completion(pg_connect):
    """Prove the staging queue round trip, not scheduler dispatch or release."""
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    identity = Identity("operator", "clearglass", "staging", "operator")
    verifier = TokenVerifier(
        "https://issuer.example",
        "office-api",
        {"pinned": key.public_key()},
        {identity.subject: identity},
        identity.tenant,
        identity.environment,
        "mfa",
    )
    now = datetime.now(UTC)
    token = jwt.encode(
        {
            "iss": verifier.issuer,
            "aud": verifier.audience,
            "sub": identity.subject,
            "iat": now,
            "exp": now + timedelta(minutes=5),
            "tenant_id": identity.tenant,
            "environment": identity.environment,
            "acr": "mfa",
        },
        key,
        algorithm="RS256",
        headers={"kid": "pinned", "typ": "at+jwt"},
    )
    connect = pg_connect(identity.tenant)
    job = uuid4()
    with TestClient(create_staging_app(verifier, connect)) as client:
        path = f"/jobs/{job}"
        body = {"kind": "briefing.compile", "text": "Synthetic staging fixture"}
        headers = {"Authorization": f"Bearer {token}"}
        assert client.post(path, json=body).status_code == 401
        queued = client.post(path, json=body, headers=headers)
        assert queued.json()["status"] == "queued"
        assert client.post(path, json=body, headers=headers).json()["status"] == "existing"
        approval = {"fingerprint": queued.json()["fingerprint"]}
        assert client.post(f"{path}/approval", json=approval).status_code == 401
        assert client.post(f"{path}/approval", json={"fingerprint": "0" * 64}, headers=headers).status_code == 409
        assert client.post(f"{path}/approval", json=approval, headers=headers).json()["status"] == "approved"
        assert client.post(f"{path}/approval", json=approval, headers=headers).status_code == 409

    store = PostgresCandidate(connect, identity)
    claimed = store.claim()
    assert claimed is not None
    job_id, kind, payload, fence = claimed
    assert (job_id, kind, payload) == (job, body["kind"], {"text": body["text"]})
    receipt = {"classification": "staging-fixture"}
    assert store.finish(job, fence, receipt)
    reopened = PostgresCandidate(connect, identity)
    assert not reopened.finish(job, fence, {"classification": "replay"})
    assert reopened.claim() is None
    with connect() as conn:
        conn.execute("SELECT set_config('cg.tenant', %s, true)", (identity.tenant,))
        conn.execute("SELECT set_config('cg.environment', %s, true)", (identity.environment,))
        stored = conn.execute(
            "SELECT state, result FROM cg_runtime.jobs WHERE job_id = %s",
            (job,),
        ).fetchone()
    assert stored == ("done", receipt)


def test_queue_cap_and_attributed_receipts(pg_connect, monkeypatch):
    from agent_core import postgres_candidate

    monkeypatch.setattr(postgres_candidate, "MAX_ACTIVE_JOBS", 1)
    connect = pg_connect("clearglass")
    operator = PostgresCandidate(connect, Identity("submitter", "clearglass", "staging", "operator"))
    worker = PostgresCandidate(connect, Identity("worker", "clearglass", "staging", "operator"))
    job, next_job = uuid4(), uuid4()
    assert operator.enqueue(job, "briefing.compile", {})
    assert not operator.enqueue(job, "briefing.compile", {})
    with pytest.raises(postgres_candidate.QueueCapacityError):
        operator.enqueue(next_job, "briefing.compile", {})
    claim = worker.claim()
    assert claim is not None
    with pytest.raises(postgres_candidate.QueueCapacityError):
        operator.enqueue(next_job, "briefing.compile", {})
    assert not worker.finish(job, uuid4(), {})
    assert worker.finish(job, claim[3], {})
    assert operator.enqueue(next_job, "briefing.compile", {})
    with connect() as conn:
        conn.execute("SELECT set_config('cg.tenant', 'clearglass', true)")
        conn.execute("SELECT set_config('cg.environment', 'staging', true)")
        assert conn.execute(
            "SELECT event, actor FROM cg_runtime.job_events WHERE job_id = %s ORDER BY recorded_at", (job,)
        ).fetchall() == [("queued", "submitter"), ("leased", "worker"), ("done", "worker")]


def test_queue_cap_serializes_concurrent_submissions(pg_connect, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    from agent_core import postgres_candidate

    monkeypatch.setattr(postgres_candidate, "MAX_ACTIVE_JOBS", 1)
    connect = pg_connect("clearglass")
    barrier = Barrier(2)

    def submit(index):
        identity = Identity(f"operator-{index}", "clearglass", "staging", "operator")
        store = PostgresCandidate(connect, identity)
        barrier.wait(timeout=5)
        try:
            return store.enqueue(uuid4(), "briefing.compile", {})
        except postgres_candidate.QueueCapacityError:
            return False

    with ThreadPoolExecutor(max_workers=2) as executor:
        assert sorted(executor.map(submit, range(2))) == [False, True]


def test_job_completion_rolls_back_if_receipt_cannot_write(pg_connect, monkeypatch):
    store = PostgresCandidate(pg_connect("clearglass"), Identity("operator", "clearglass", "staging", "operator"))
    job = uuid4()
    assert store.enqueue(job, "briefing.compile", {})
    claim = store.claim()
    assert claim is not None

    def storage_failure(*_):
        raise RuntimeError("simulated audit write failure")

    with monkeypatch.context() as patch:
        patch.setattr(store, "_record_event", storage_failure)
        with pytest.raises(RuntimeError, match="simulated audit write failure"):
            store.finish(job, claim[3], {})
    assert store.finish(job, claim[3], {})
    assert not store.finish(job, claim[3], {})


def test_staging_worker_only_completes_approved_briefing_once(pg_connect):
    from agent_core.postgres_candidate import staging_job_fingerprint
    from agent_core.staging_worker import run_once

    connect = pg_connect("clearglass")
    operator = PostgresCandidate(connect, Identity("owner", "clearglass", "staging", "operator"))
    worker = PostgresCandidate(connect, Identity("worker", "clearglass", "staging", "operator"))
    payload = {"text": "Synthetic staging briefing"}
    eligible, blocked = uuid4(), uuid4()
    operator.enqueue(blocked, "briefing.compile", payload)
    operator.enqueue(eligible, "briefing.compile", payload)
    assert run_once(worker) is None
    assert not operator.approve(eligible, "0" * 64)
    assert operator.approve(eligible, staging_job_fingerprint("briefing.compile", payload))
    assert not operator.approve(eligible, staging_job_fingerprint("briefing.compile", payload))
    assert run_once(worker) == eligible
    assert run_once(worker) is None
    with connect() as conn:
        conn.execute("SELECT set_config('cg.tenant', 'clearglass', true)")
        conn.execute("SELECT set_config('cg.environment', 'staging', true)")
        assert conn.execute(
            "SELECT event, actor FROM cg_runtime.job_events WHERE job_id = %s ORDER BY recorded_at", (eligible,)
        ).fetchall() == [("queued", "owner"), ("approved", "owner"), ("leased", "worker"), ("done", "worker")]
        assert conn.execute("SELECT state, result FROM cg_runtime.jobs WHERE job_id = %s", (eligible,)).fetchone() == (
            "done",
            {"classification": "staging-offline", "briefing": payload["text"]},
        )
