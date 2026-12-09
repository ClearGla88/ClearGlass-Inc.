"""Bounded local scheduler for tasks already in the governed mission store."""

from __future__ import annotations

import asyncio
import logging

from agent_core.office import Office

INTERVAL_SECONDS = 3
MAX_TASKS_PER_TICK = 12
MAX_TASKS_PER_MISSION = 3
log = logging.getLogger("office.auto_start")


def advance_ready(office: Office) -> int:
    """Advance persisted eligible work; never seed demo or business missions."""
    if office.halted:
        return 0
    ran = 0
    active = sorted(
        (m for m in office.missions() if m.status == "active"),
        key=lambda m: (m.priority, m.deadline or "9999", m.id),
    )
    for mission in active:
        if office.halted or ran >= MAX_TASKS_PER_TICK:
            break
        result = office.workflows.run(
            mission.workflow_id, auto=True, max_tasks=min(MAX_TASKS_PER_TICK - ran, MAX_TASKS_PER_MISSION)
        )
        ran += result["ran"]
    return ran


async def run_auto_start(office: Office, stop: asyncio.Event) -> None:
    while not stop.is_set():
        try:
            await asyncio.to_thread(advance_ready, office)
        except Exception as exc:  # noqa: BLE001 - stop this tick safely without leaking job parameters
            log.error("Automatic dispatch tick failed (%s); per-action checks remain active", type(exc).__name__)
        try:
            await asyncio.wait_for(stop.wait(), timeout=INTERVAL_SECONDS)
        except TimeoutError:
            pass
