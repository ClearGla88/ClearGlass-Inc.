"""Scoped PostgreSQL candidate store and durable internal-only job queue.

Not a replacement for the legacy approval/audit store. Never dispatch external effects.
The trusted caller derives its identity from the token verifier, not request data.
"""

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any
from uuid import UUID, uuid4

from psycopg import Connection
from psycopg.types.json import Jsonb

from agent_core.oidc_boundary import Identity

INTERNAL_JOBS = frozenset({"briefing.compile", "content.draft"})


class BoundaryError(ValueError):
    pass


class PostgresCandidate:
    def __init__(self, connect: Callable[[], Connection], identity: Identity) -> None:
        if not identity.tenant or identity.environment != "staging" or identity.role not in ("viewer", "operator"):
            raise BoundaryError("candidate restricted to authorized staging identities")
        self.connect = connect
        self.identity = identity

    @contextmanager
    def _transaction(self, *, write: bool = False) -> Iterator[Connection]:
        if write and self.identity.role != "operator":
            raise BoundaryError("operator role required")
        with self.connect() as conn, conn.transaction():
            row = conn.execute("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user").fetchone()
            if not row or any(row):
                raise BoundaryError("privileged runtime database role forbidden")
            for table in ("cg_runtime.records", "cg_runtime.jobs"):
                row = conn.execute(
                    "SELECT row_security_active(%s::regclass), "
                    "pg_has_role(current_user, relowner, 'MEMBER') "
                    "FROM pg_class WHERE oid = %s::regclass",
                    (table, table),
                ).fetchone()
                if not row or not row[0] or row[1]:
                    raise BoundaryError("runtime requires enforced RLS and non-owner role")
            binding = conn.execute(
                "SELECT tenant, environment FROM cg_runtime.role_bindings WHERE db_role = current_user"
            ).fetchone()
            if binding != (self.identity.tenant, self.identity.environment):
                raise BoundaryError("database role does not match identity boundary")
            writable = conn.execute(
                "SELECT has_table_privilege(current_user, 'cg_runtime.role_bindings', "
                "'INSERT, UPDATE, DELETE, TRUNCATE')"
            ).fetchone()
            if not writable or writable[0]:
                raise BoundaryError("runtime cannot modify role bindings")
            conn.execute("SELECT set_config('cg.tenant', %s, true)", (self.identity.tenant,))
            conn.execute("SELECT set_config('cg.environment', %s, true)", (self.identity.environment,))
            yield conn

    def put(self, kind: str, record_id: str, data: dict[str, Any]) -> None:
        with self._transaction(write=True) as conn:
            conn.execute(
                "INSERT INTO cg_runtime.records (tenant, environment, kind, record_id, data) "
                "VALUES (%s, %s, %s, %s, %s) "
                "ON CONFLICT (tenant, environment, kind, record_id) DO UPDATE "
                "SET data = EXCLUDED.data, updated_at = clock_timestamp()",
                (self.identity.tenant, self.identity.environment, kind, record_id, Jsonb(data)),
            )

    def get(self, kind: str, record_id: str) -> dict[str, Any] | None:
        with self._transaction() as conn:
            row = conn.execute(
                "SELECT data FROM cg_runtime.records "
                "WHERE tenant = %s AND environment = %s AND kind = %s AND record_id = %s",
                (self.identity.tenant, self.identity.environment, kind, record_id),
            ).fetchone()
            return row[0] if row else None

    def enqueue(self, job_id: UUID, kind: str, payload: dict[str, Any]) -> bool:
        if kind not in INTERNAL_JOBS:
            raise BoundaryError("external jobs forbidden")
        with self._transaction(write=True) as conn:
            row = conn.execute(
                "INSERT INTO cg_runtime.jobs (tenant, environment, job_id, kind, payload) "
                "VALUES (%s, %s, %s, %s, %s) ON CONFLICT DO NOTHING RETURNING job_id",
                (self.identity.tenant, self.identity.environment, job_id, kind, Jsonb(payload)),
            ).fetchone()
            if row:
                return True
            existing = conn.execute(
                "SELECT kind, payload FROM cg_runtime.jobs WHERE tenant = %s AND environment = %s AND job_id = %s",
                (self.identity.tenant, self.identity.environment, job_id),
            ).fetchone()
            if not existing or existing != (kind, payload):
                raise BoundaryError("job identifier already bound to another payload")
            return False

    def claim(self, seconds: int = 60) -> tuple[UUID, str, dict[str, Any], UUID] | None:
        if not 1 <= seconds <= 300:
            raise BoundaryError("invalid lease duration")
        fence = uuid4()
        with self._transaction(write=True) as conn:
            # A timed-out lease is quarantined, not automatically replayed.
            conn.execute(
                "UPDATE cg_runtime.jobs SET state = 'failed', lease_token = NULL, lease_until = NULL "
                "WHERE tenant = %s AND environment = %s AND state = 'leased' AND lease_until <= clock_timestamp()",
                (self.identity.tenant, self.identity.environment),
            )
            return conn.execute(
                "WITH next_job AS (SELECT job_id FROM cg_runtime.jobs "
                "WHERE tenant = %s AND environment = %s AND state = 'queued' "
                "ORDER BY created_at, job_id FOR UPDATE SKIP LOCKED LIMIT 1) "
                "UPDATE cg_runtime.jobs AS j SET state = 'leased', lease_token = %s, "
                "lease_until = clock_timestamp() + make_interval(secs => %s) FROM next_job "
                "WHERE j.tenant = %s AND j.environment = %s AND j.job_id = next_job.job_id "
                "RETURNING j.job_id, j.kind, j.payload, j.lease_token",
                (
                    self.identity.tenant,
                    self.identity.environment,
                    fence,
                    seconds,
                    self.identity.tenant,
                    self.identity.environment,
                ),
            ).fetchone()

    def finish(self, job_id: UUID, fence: UUID, result: dict[str, Any], *, failed: bool = False) -> bool:
        with self._transaction(write=True) as conn:
            row = conn.execute(
                "UPDATE cg_runtime.jobs SET state = %s, result = %s, lease_token = NULL, lease_until = NULL "
                "WHERE tenant = %s AND environment = %s AND job_id = %s AND state = 'leased' "
                "AND lease_token = %s AND lease_until > clock_timestamp() RETURNING job_id",
                (
                    "failed" if failed else "done",
                    Jsonb(result),
                    self.identity.tenant,
                    self.identity.environment,
                    job_id,
                    fence,
                ),
            ).fetchone()
            return row is not None
