"""Phase-one Console gate. No live model access or cancellation claims."""

from __future__ import annotations

import os
from typing import TYPE_CHECKING

from agent_core.approvals import ApprovalError
from agent_core.providers import OfflineProvider

if TYPE_CHECKING:
    from agent_core.approvals import Principal
    from agent_core.office import Office


STATE_KEY = "stations.console"
STATES = ("not_built", "built", "powered", "degraded", "offline")


def enabled() -> bool:
    return os.environ.get("OFFICE_STATIONS_PILOT") == "1"


def snapshot(office: Office) -> dict:
    state = office.store.get_state(STATE_KEY, {"status": "not_built"})
    status = state.get("status") if isinstance(state, dict) else None
    return {
        "enabled": enabled(),
        "status": status if status in STATES else "offline",
        "provider_metered": False,
        "running_action_cancellation_verified": False,
    }


def blocked_reason(office: Office) -> str | None:
    state = snapshot(office)
    if not state["enabled"]:
        return None  # legacy mode; never represents an enabled station pilot
    if state["status"] != "powered":
        return "idle, no compute: Console is " + state["status"]
    if not isinstance(office.provider, OfflineProvider):
        return "Console blocks unmetered external model calls"
    from agent_core.station_floor import compute_block  # a saved floor also needs a PC in a bay

    return compute_block(office)


def set_status(office: Office, principal: Principal, status: str, reason: str) -> dict:
    if principal.kind != "human" or principal.role != "operator":
        raise ApprovalError("human operator required")
    if not enabled():
        raise ApprovalError("station pilot is not enabled")
    if status not in STATES or len(reason.strip()) < 8:
        raise ApprovalError("valid status and a reason of at least eight characters required")
    with office.store.lock:
        previous = snapshot(office)["status"]
        office.log(
            principal.id,
            "human",
            "station.console.change_requested",
            "console",
            {"previous": previous, "status": status, "reason": reason},
            "high",
        )
        office.store.set_state(STATE_KEY, {"status": status})
    return snapshot(office)
