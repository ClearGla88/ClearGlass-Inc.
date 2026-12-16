"""Station inventory and additional deny-only gates for existing offline skills.

A station never grants an underlying tool permission or bypasses existing policy.
Unsupported adapters cannot be powered. This is not a process sandbox.

Who may use a powered station: with a saved floor plan, the props in the agent's room
(``station_floor``); without one, per-agent operator grants.
"""

from __future__ import annotations

import os
from typing import TYPE_CHECKING

from agent_core import station_floor
from agent_core.approvals import ApprovalError
from agent_core.station_adapters import workbench_ready
from agent_core.station_console import STATES, enabled, snapshot

if TYPE_CHECKING:
    from agent_core.approvals import Principal
    from agent_core.office import Office

STATIONS = {
    "console": ("COMPUTE", True, "Offline deterministic execution only"),
    "intel_cab": ("FILES", True, "Existing scoped JSON dataset reads only"),
    "core": ("MEMORY", True, "Existing memory-vault actions only"),
    "dish": ("WEB", False, "Exact public URL only; operator approval and robots check"),
    "studio": ("IMAGES", False, "Local procedural PNG only; no listing clearance"),
    "workbench": ("TERMINAL", False, "Fixed command only; reviewed local image required"),
}
ACTION_STATIONS = {
    "leads.research": "intel_cab",
    "memory.write_task": "core",
    "memory.propose_long_term": "core",
    "research.collect": "dish",
    "research.summarize": "dish",
    "osint.public_research": "dish",
    "tests.run_sandbox": "workbench",
    "station.web_read": "dish",
    "station.image_generate": "studio",
    "station.terminal_check": "workbench",
}
KEY = "stations.capabilities.v1"
PROBES = {
    "dish": "station.web_read",
    "studio": "station.image_generate",
    "workbench": "station.terminal_check",
}


def adapter_configured(station: str) -> bool:
    if station == "dish":
        return os.environ.get("OFFICE_DISH_PUBLIC_READ") == "1"
    if station == "studio":
        return os.environ.get("OFFICE_STUDIO_PROCEDURAL") == "1"
    if station == "workbench":
        return os.environ.get("OFFICE_WORKBENCH_LOCAL") == "1" and workbench_ready()
    return STATIONS[station][1]


def _state(office: Office) -> dict:
    state = office.store.get_state(KEY, {})
    return state if isinstance(state, dict) else {}


def inventory(office: Office) -> dict:
    state = _state(office)
    plan = station_floor.active(office)
    agents = office.agents() if plan else []
    stations = []
    outcomes = []
    for event_type in ("action.executed", "action.failed", "verification.failed"):
        outcomes.extend(office.audit.events(event_type=event_type, limit=100))
    outcomes.sort(key=lambda event: event["seq"], reverse=True)
    for name, (cap, _, note) in STATIONS.items():
        item = state.get(name, {})
        status = snapshot(office)["status"] if name == "console" else item.get("status", "not_built")
        probe = PROBES.get(name)
        latest = next(
            (
                event
                for event in outcomes
                if probe
                and event["payload"].get("action_type") == probe
                and event["seq"] > item.get("activation_seq", 0)
            ),
            None,
        )
        verified = bool(
            enabled()
            and status == "powered"
            and adapter_configured(name)
            and latest
            and latest["event_type"] == "action.executed"
            and item.get("activation_seq")
        )
        stations.append(
            {
                "id": name,
                "capability": cap,
                "status": status if status in STATES else "offline",
                "adapter_ready": adapter_configured(name),
                "probe_required": probe is not None,
                "probe_verified": verified,
                "probe_last_event": latest["ts"] if latest else None,
                "note": note,
                "grants": _grants(name, item, plan, agents),
                "grant_source": "floor" if plan else "operator",
                "placed": _placed(name, plan),
                "usage": None,
                "cancellation_verified": False,
            }
        )
    return {
        "enabled": enabled(),
        "mode": "floor" if plan else "operator_grants",
        "compute": station_floor.compute(plan) if plan else None,
        "stations": stations,
    }


def _grants(name: str, item: dict, plan: dict | None, agents: list) -> list[str]:
    if name == "console":
        return ["default"]
    if plan is None:
        return item.get("grants", [])
    return sorted(a.id for a in agents if station_floor.supplying(plan, a.id, name))


def _placed(name: str, plan: dict | None) -> int | None:
    """How many props (or, for the Console, PC bays) supply this station on the floor; None without a floor."""
    if plan is None:
        return None
    if name == "console":
        return sum(1 for b in plan["bays"] if b["pc"])
    return sum(1 for p in plan["props"] if station_floor.PROPS.get(p["kind"]) == name)


def _operator(principal: Principal, reason: str) -> None:
    if principal.kind != "human" or principal.role != "operator":
        raise ApprovalError("human operator required")
    if not enabled() or len(reason.strip()) < 8:
        raise ApprovalError("enable the pilot and supply a reason of at least eight characters")


def configure(office: Office, principal: Principal, station: str, status: str, reason: str) -> dict:
    from agent_core.station_console import set_status

    _operator(principal, reason)
    if station not in STATIONS or status not in STATES:
        raise ApprovalError("unknown station or status")
    if status == "powered" and not adapter_configured(station):
        raise ApprovalError("station adapter is not validated; power-on refused")
    if station == "console":
        set_status(office, principal, status, reason)
        return inventory(office)
    with office.store.lock:
        state = _state(office)
        item = dict(state.get(station, {}))
        event = office.log(
            principal.id,
            "human",
            "station.change_requested",
            station,
            {"previous": item.get("status", "not_built"), "status": status, "reason": reason},
            "high",
        )
        item["status"] = status
        item["activation_seq"] = event["seq"]
        state[station] = item
        office.store.set_state(KEY, state)
    return inventory(office)


def grant(office: Office, principal: Principal, station: str, agent_id: str, allow: bool, reason: str) -> dict:
    _operator(principal, reason)
    if station_floor.active(office) is not None:
        raise ApprovalError("a floor plan is saved: place the prop in the agent's room instead of granting")
    if station not in STATIONS or station == "console" or office.agent(agent_id) is None:
        raise ApprovalError("unknown agent or non-Console station")
    with office.store.lock:
        state = _state(office)
        item = dict(state.get(station, {}))
        grants = set(item.get("grants", []))
        if allow:
            grants.add(agent_id)
        else:
            grants.discard(agent_id)
        office.log(
            principal.id,
            "human",
            "station.grant_changed",
            station,
            {"agent_id": agent_id, "allow": allow, "reason": reason},
            "high",
        )
        item["grants"] = sorted(grants)
        state[station] = item
        office.store.set_state(KEY, state)
    return inventory(office)


def capability_block(office: Office, agent_id: str, action_type: str) -> str | None:
    if not enabled():
        return "station pilot disabled" if action_type.startswith("station.") else None
    if action_type == "tests.run_sandbox":
        return "workbench: legacy subprocess is not an isolated container"
    station = ACTION_STATIONS.get(action_type)
    if station is None:
        return None  # no additional station needed by this existing offline action
    if not adapter_configured(station):
        return f"{station}: adapter is not validated"
    item = _state(office).get(station, {})
    if item.get("status") != "powered":
        return f"{station}: station is not powered"
    plan = station_floor.active(office)
    if plan is not None:  # the floor is the permission surface: operator grants are not consulted
        return station_floor.scope_block(plan, agent_id, station)
    if agent_id not in item.get("grants", []):
        return f"{station}: agent has no station grant"
    return None
