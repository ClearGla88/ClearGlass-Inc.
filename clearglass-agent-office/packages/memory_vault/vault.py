"""Two-layer agent memory.

- Short-term task memory: scoped to a mission, written freely by agents working
  on it, expires at the end of the operating day.
- Long-term company memory: what the whole office may rely on. Agents can only
  *propose* records; a human operator approves or rejects each one. This is the
  defense against memory poisoning: an injected instruction in a prospect note
  cannot become company policy without a named person accepting it.

Reads are filtered by the agent's memory scopes (fnmatch patterns such as
``dept:eng`` or ``mission:*``) and by clearance. Writes that contain
credential-shaped strings are rejected outright.
"""

from __future__ import annotations

import fnmatch
import re
from collections.abc import Callable
from datetime import timedelta
from typing import Any

from agent_core.models import CLEARANCE_ORDER, Agent, MemoryRecord
from agent_core.store import Store
from agent_core.util import Clock, IdFactory, parse_iso
from audit_ledger.canonical import digest, find_secrets

AuditFn = Callable[..., Any]
GateFn = Callable[[Agent, str], str | None]
MEMORY_TYPES = {"fact", "lesson", "decision", "preference"}
CONTACT = re.compile(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?<!\d)\+?1?[ .-]?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?!\d)")


class MemoryError_(ValueError):
    """Rejected memory write (named to avoid shadowing the builtin MemoryError)."""


class MemoryVault:
    def __init__(
        self, store: Store, clock: Clock, ids: IdFactory, audit: AuditFn, gate: GateFn | None = None
    ) -> None:
        self.store = store
        self.clock = clock
        self.ids = ids
        self.audit = audit
        self.gate = gate

    # -- writes ---------------------------------------------------------------

    def _agent_gate(self, agent: Agent, action: str) -> None:
        reason = self.gate(agent, action) if self.gate else None
        if reason:
            self.audit(
                actor=agent.id,
                actor_type="agent",
                event_type="station.capability.denied",
                subject="core",
                payload={"action_type": action, "reason": reason},
            )
            raise MemoryError_(reason)

    def _guard(
        self, title: str, content: str, classification: str, source: str, *, allow_personal_data: bool = False
    ) -> None:
        if classification not in CLEARANCE_ORDER:
            raise MemoryError_(f"unknown classification {classification!r}")
        hits = find_secrets(f"{title}\n{content}\n{source}")
        if hits:
            raise MemoryError_(f"memory write rejected: credential-shaped content ({', '.join(hits)})")
        if not content.strip() or not source.strip():
            raise MemoryError_("memory content and source are required")
        if not allow_personal_data and CONTACT.search(f"{title}\n{content}\n{source}"):
            raise MemoryError_("memory contains contact-like data; explicit owner permission required")

    @staticmethod
    def _metadata(memory_type: str, confidence: float | None, expires_at: str | None) -> None:
        if not isinstance(memory_type, str) or memory_type not in MEMORY_TYPES:
            raise MemoryError_("invalid memory type")
        if confidence is not None and (
            isinstance(confidence, bool) or not isinstance(confidence, (int, float)) or not 0 <= confidence <= 1
        ):
            raise MemoryError_("confidence must be between zero and one, or unknown")
        if expires_at is not None:
            if not isinstance(expires_at, str):
                raise MemoryError_("invalid memory expiry")
            try:
                parse_iso(expires_at)
            except (ValueError, TypeError) as exc:
                raise MemoryError_("invalid memory expiry") from exc

    def write_task(self, agent: Agent, mission_id: str, title: str, content: str, source: str) -> MemoryRecord:
        self._agent_gate(agent, "memory.write_task")
        self._guard(title, content, "internal", source)
        now = self.clock.now()
        record = MemoryRecord(
            id=self.ids("mem"),
            layer="short_term",
            memory_type="lesson",
            scope=f"mission:{mission_id}",
            title=title,
            content=content,
            source=source,
            classification="internal",
            status="active",
            created_by=agent.id,
            expires_at=(now + timedelta(hours=24)).isoformat(timespec="seconds"),
            created_at=now.isoformat(timespec="seconds"),
            updated_at=now.isoformat(timespec="seconds"),
        )
        self.store.put(record, record.created_at)
        return record

    def propose(
        self,
        agent: Agent,
        scope: str,
        title: str,
        content: str,
        source: str,
        classification: str = "internal",
        tags: list[str] | None = None,
        *,
        memory_type: str = "fact",
        confidence: float | None = None,
        expires_at: str | None = None,
    ) -> MemoryRecord:
        self._agent_gate(agent, "memory.propose_long_term")
        self._guard(title, content, classification, source)
        self._metadata(memory_type, confidence, expires_at)
        if not any(fnmatch.fnmatchcase(scope, pat) for pat in agent.memory_scopes):
            raise MemoryError_("memory proposal outside agent scope")
        now = self.clock.iso()
        record = MemoryRecord(
            id=self.ids("mem"),
            layer="long_term",
            memory_type=memory_type,
            confidence=confidence,
            expires_at=expires_at,
            scope=scope,
            title=title,
            content=content,
            source=source,
            classification=classification,
            status="proposed",
            created_by=agent.id,
            tags=list(tags or []),
            created_at=now,
            updated_at=now,
        )
        self.store.put(record, now)
        self.audit(
            actor=agent.id,
            actor_type="agent",
            event_type="memory.proposed",
            subject=record.id,
            payload={"scope": scope, "title": title, "source": source},
        )
        return record

    def add_approved(
        self,
        operator_id: str,
        scope: str,
        title: str,
        content: str,
        source: str,
        classification: str = "internal",
        tags: list[str] | None = None,
        *,
        memory_type: str = "fact",
        confidence: float | None = None,
        expires_at: str | None = None,
        allow_personal_data: bool = False,
    ) -> MemoryRecord:
        self._guard(title, content, classification, source, allow_personal_data=allow_personal_data)
        self._metadata(memory_type, confidence, expires_at)
        now = self.clock.iso()
        record = MemoryRecord(
            id=self.ids("mem"),
            layer="long_term",
            memory_type=memory_type,
            confidence=confidence,
            expires_at=expires_at,
            scope=scope,
            title=title,
            content=content,
            source=source,
            classification=classification,
            status="approved",
            created_by=operator_id,
            approved_by=operator_id,
            tags=list(tags or []),
            created_at=now,
            updated_at=now,
        )
        self.store.put(record, now)
        self.audit(
            actor=operator_id,
            actor_type="human",
            event_type="memory.added",
            subject=record.id,
            payload={"scope": scope, "title": title, "source": source, "personal_data_allowed": allow_personal_data},
        )
        return record

    def decide(self, record_id: str, operator_id: str, approve: bool, reason: str) -> MemoryRecord:
        with self.store.lock:
            record = self.store.get(MemoryRecord, record_id)
            if record is None:
                raise MemoryError_("unknown memory record")
            if record.status != "proposed":
                raise MemoryError_(f"record is {record.status}, not proposed")
            if len(reason.strip()) < 12:
                raise MemoryError_("a reason of at least 12 characters is required")
            record.status = "approved" if approve else "rejected"
            record.approved_by = operator_id if approve else None
            record.updated_at = self.clock.iso()
            self.store.put(record, record.updated_at)
            self.audit(
                actor=operator_id,
                actor_type="human",
                event_type=f"memory.{record.status}",
                subject=record.id,
                payload={"reason": reason},
            )
            return record

    def revise(
        self,
        record_id: str,
        operator_id: str,
        reason: str,
        *,
        title: str,
        content: str,
        source: str,
        classification: str,
        memory_type: str,
        confidence: float | None,
        expires_at: str | None,
        allow_personal_data: bool = False,
    ) -> MemoryRecord:
        if len(reason.strip()) < 12:
            raise MemoryError_("a reason of at least 12 characters is required")
        self._guard(title, content, classification, source, allow_personal_data=allow_personal_data)
        self._metadata(memory_type, confidence, expires_at)
        with self.store.lock:
            record = self.store.get(MemoryRecord, record_id)
            if record is None or record.title == "[retired]":
                raise MemoryError_("unknown or retired memory")
            before = digest(record.to_dict())
            record.title = title
            record.content = content
            record.source = source
            record.classification = classification
            record.memory_type = memory_type
            record.confidence = confidence
            record.expires_at = expires_at
            record.updated_at = self.clock.iso()
            self.audit(
                actor=operator_id,
                actor_type="human",
                event_type="memory.revised",
                subject=record.id,
                payload={"reason": reason, "previous_digest": before, "personal_data_allowed": allow_personal_data},
            )
            self.store.put(record, record.updated_at)
            return record

    def retire(self, record_id: str, operator_id: str, reason: str) -> MemoryRecord:
        """Remove live content and visibility; not guaranteed media-level erasure."""
        if len(reason.strip()) < 12:
            raise MemoryError_("a reason of at least 12 characters is required")
        with self.store.lock:
            record = self.store.get(MemoryRecord, record_id)
            if record is None:
                raise MemoryError_("unknown memory record")
            before = digest(record.to_dict())
            record.status = "expired" if record.layer == "short_term" else "rejected"
            record.title = "[retired]"
            record.content = ""
            record.source = ""
            record.tags = []
            record.confidence = None
            record.updated_at = self.clock.iso()
            self.audit(
                actor=operator_id,
                actor_type="human",
                event_type="memory.retired",
                subject=record.id,
                payload={"reason": reason, "previous_digest": before},
            )
            self.store.put(record, record.updated_at)
            return record

    # -- reads ----------------------------------------------------------------

    def visible_to(self, agent: Agent, record: MemoryRecord) -> bool:
        if (self.gate and self.gate(agent, "memory.read")) or self._expired(record):
            return False
        if CLEARANCE_ORDER[record.classification] > CLEARANCE_ORDER.get(agent.clearance, 0):
            return False
        if not any(fnmatch.fnmatchcase(record.scope, pat) for pat in agent.memory_scopes):
            return False
        if record.layer == "long_term":
            return record.status == "approved"
        return record.status == "active"

    def read(self, agent: Agent, scope_prefix: str | None = None) -> list[MemoryRecord]:
        self._agent_gate(agent, "memory.read")
        return self.store.list(
            MemoryRecord,
            lambda r: self.visible_to(agent, r) and (scope_prefix is None or r.scope.startswith(scope_prefix)),
        )

    def all(self, layer: str | None = None) -> list[MemoryRecord]:
        return self.store.list(MemoryRecord, lambda r: layer is None or r.layer == layer, newest_first=True)

    def expire(self) -> int:
        n = 0
        for record in self.store.list(MemoryRecord, lambda r: r.layer == "short_term" and r.status == "active"):
            if self._expired(record):
                record.status = "expired"
                record.updated_at = self.clock.iso()
                self.store.put(record, record.updated_at)
                n += 1
        return n

    def _expired(self, record: MemoryRecord) -> bool:
        if not record.expires_at:
            return False
        try:
            return parse_iso(record.expires_at) <= self.clock.now()
        except (ValueError, TypeError):
            return True  # malformed stored expiry fails closed
