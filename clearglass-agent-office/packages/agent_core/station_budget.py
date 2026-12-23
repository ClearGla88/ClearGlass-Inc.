"""Single-process offline Console admission and measured thread CPU accounting."""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from datetime import UTC
from time import thread_time_ns
from typing import TYPE_CHECKING

from agent_core.station_console import blocked_reason, enabled

if TYPE_CHECKING:
    from agent_core.office import Office

log = logging.getLogger(__name__)
NS_PER_MINUTE = 60_000_000_000
KEY = "stations.console.budget"


@dataclass(frozen=True)
class Lease:
    day: str
    started_ns: int
    subject: str


def limits() -> tuple[int, int, int]:
    jobs = int(os.environ.get("OFFICE_CONSOLE_DAILY_JOBS", "1000"))
    concurrency = int(os.environ.get("OFFICE_CONSOLE_CONCURRENCY", "1"))
    minutes = int(os.environ.get("OFFICE_CONSOLE_THREAD_CPU_MINUTES", "60"))
    if not (0 <= jobs <= 1_000_000 and 1 <= concurrency <= 32 and 0 <= minutes <= 1440):
        raise ValueError("invalid Console budget limits")
    return jobs, concurrency, minutes


class ConsoleBudget:
    def __init__(self, office: Office) -> None:
        self.office = office
        self.active = 0
        self.fault = False

    def _day(self) -> str:
        return self.office.clock.now().astimezone(UTC).date().isoformat()

    def _state(self, day: str) -> dict:
        value = self.office.store.get_state(f"{KEY}.{day}", {"jobs": 0, "thread_cpu_ns": 0, "alerted": False})
        if not isinstance(value, dict) or any(
            type(value.get(k)) is not int or value[k] < 0 for k in ("jobs", "thread_cpu_ns")
        ):
            raise ValueError("invalid persisted Console accounting")
        return value

    def _reason(self, state: dict, cap: tuple[int, int, int]) -> str | None:
        jobs, concurrency, minutes = cap
        if self.fault:
            return "Console accounting unavailable; owner review required"
        if state["jobs"] >= jobs:
            return "Console daily dispatch allowance exhausted"
        if state["thread_cpu_ns"] >= minutes * NS_PER_MINUTE:
            return "Console daily measured thread CPU allowance exhausted"
        if self.active >= concurrency:
            return "Console concurrency limit reached"
        return None

    def _alert(self, day: str, state: dict, reason: str | None) -> None:
        if not reason or "allowance exhausted" not in reason or state.get("alerted"):
            return
        o = self.office
        o.log("system.office", "system", "station.console.budget_exhausted", "console", {"day": day, "reason": reason})
        o.post_message(
            sender="system.office",
            recipient="operator",
            kind="notification",
            subject="Console budget exhausted",
            body=f"{reason}; new jobs are paused until the UTC day resets or the host owner changes limits.",
            thread_id="station-console",
        )
        state["alerted"] = True
        o.store.set_state(f"{KEY}.{day}", state)

    def status(self, *, alert: bool = False) -> dict:
        if not enabled():
            return {}
        with self.office.store.lock:
            day = self._day()
            try:
                cap = limits()
                state = self._state(day)
            except (TypeError, ValueError):
                return {"blocked_reason": "Console budget configuration or accounting is invalid"}
            reason = self._reason(state, cap)
            if alert:
                self._alert(day, state, reason)
            return {
                "utc_date": day,
                "admitted_jobs": state["jobs"],
                "daily_job_limit": cap[0],
                "active_slots": self.active,
                "concurrency_limit": cap[1],
                "thread_cpu_ns": state["thread_cpu_ns"],
                "thread_cpu_limit_minutes": cap[2],
                "blocked_reason": reason,
            }

    def scheduler_block(self) -> str | None:
        return blocked_reason(self.office) or self.status(alert=True).get("blocked_reason")

    def reserve(self, subject: str) -> tuple[Lease | None, str | None]:
        if not enabled():
            return None, None
        o = self.office
        with o.store.lock:
            power = blocked_reason(o)
            if power:
                return None, power
            day = self._day()
            try:
                cap = limits()
                state = self._state(day)
            except (TypeError, ValueError):
                return None, "Console budget configuration or accounting is invalid"
            reason = self._reason(state, cap)
            if reason:
                self._alert(day, state, reason)
                return None, reason
            # Reserve before approval consumption or dispatch; count failed attempts conservatively.
            state["jobs"] += 1
            o.log("system.office", "system", "station.console.admitted", subject, {"day": day})
            o.store.set_state(f"{KEY}.{day}", state)
            self.active += 1
            return Lease(day, thread_time_ns(), subject), None

    def release(self, lease: Lease | None) -> None:
        if lease is None:
            return
        elapsed = max(0, thread_time_ns() - lease.started_ns)
        o = self.office
        with o.store.lock:
            self.active -= 1
            try:
                state = self._state(lease.day)
                state["thread_cpu_ns"] += elapsed
                o.store.set_state(f"{KEY}.{lease.day}", state)
                o.log(
                    "system.office",
                    "system",
                    "station.console.released",
                    lease.subject,
                    {"day": lease.day, "thread_cpu_ns": elapsed, "provider_cost": None},
                )
                self._alert(lease.day, state, self._reason(state, limits()))
            except Exception:  # noqa: BLE001 - preserve executed result, halt subsequent admissions
                self.fault = True
                log.exception("Console accounting could not be recorded; new admissions blocked")
