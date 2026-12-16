"""Station floor plan: the layout an operator draws decides which station gear each agent may use.

The floor narrows what may run. It never widens it.

* A placed prop supplies one station: a dish the web station, a cabinet the file station, a
  workbench the terminal station, and so on (``PROPS``). Gear is room-scoped: every agent
  whose home desk is in that room draws on it. An agent with no desk on the floor has no
  room and draws on the whole station; on a one-room station that is everyone.
* Every action re-reads the saved plan (``capability_block`` runs when the action starts
  and again just before the tool executes), so removing a prop revokes on the next action.
* A bay with a PC supplies compute. With no PC on the floor nothing runs, and the reason
  says so: ``NO_COMPUTE``.

What the floor does not do: it grants no tool permission, powers no station, validates no
adapter, and skips no policy step or approval. Bays set capacity, but each process still
runs one action at a time, so extra bays add no parallel runs yet. Surfaces are
presentation only. While a plan is saved, per-agent operator station grants are not used.
"""

from __future__ import annotations

import copy
import re
from typing import TYPE_CHECKING, Any

from agent_core.approvals import ApprovalError
from agent_core.station_console import enabled
from audit_ledger.canonical import digest

if TYPE_CHECKING:
    from agent_core.approvals import Principal
    from agent_core.office import Office

KEY = "stations.floor.v1"
NO_COMPUTE = "NO COMPUTE \u2014 ADD A PC"
# Prop kind -> the station it supplies. A desk supplies nothing: it seats one agent in a room.
PROPS: dict[str, str | None] = {
    "cabinet": "intel_cab",
    "core": "core",
    "dish": "dish",
    "studio": "studio",
    "workbench": "workbench",
    "desk": None,
}
SURFACES = ("concrete", "carpet", "tile", "wood", "metal", "glass")
LIMITS = {"grid_min": 4, "grid_max": 64, "rooms": 24, "hallways": 48, "props": 200, "bays": 32}
PARALLEL_NOTE = "Each process runs one action at a time; bays set capacity but add no parallel runs yet."
_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")


class FloorError(ValueError):
    """The submitted plan is not a valid floor, or the requested change does not apply. Nothing was saved."""


# -- validation ---------------------------------------------------------------------------------------------------


def _fields(obj: Any, name: str, required: set[str], optional: set[str] | None = None) -> dict[str, Any]:
    if not isinstance(obj, dict):
        raise FloorError(f"{name} must be an object")
    missing = required - obj.keys()
    extra = obj.keys() - required - (optional or set())
    if missing:
        raise FloorError(f"{name}: missing {', '.join(sorted(missing))}")
    if extra:
        raise FloorError(f"{name}: unknown field {', '.join(sorted(extra))}")
    return obj


def _int(value: Any, name: str, low: int, high: int) -> int:
    if high < low:
        raise FloorError(f"{name} does not fit inside the grid")
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise FloorError(f"{name} must be a whole number from {low} to {high}")
    return value


def _items(value: Any, name: str, limit: int) -> list[Any]:
    if not isinstance(value, list):
        raise FloorError(f"{name} must be a list")
    if len(value) > limit:
        raise FloorError(f"{name}: at most {limit} allowed")
    return value


def _surface(obj: dict[str, Any], name: str) -> str:
    surface = obj.get("surface", "concrete")
    if surface not in SURFACES:
        raise FloorError(f"{name}: unknown surface {surface!r}")
    return surface


def _overlap(a: dict[str, int], b: dict[str, int]) -> bool:
    across = a["x"] < b["x"] + b["w"] and b["x"] < a["x"] + a["w"]
    return across and a["y"] < b["y"] + b["h"] and b["y"] < a["y"] + a["h"]


def _room_at(rooms: list[dict[str, Any]], x: int, y: int) -> str | None:
    for r in rooms:
        if r["x"] <= x < r["x"] + r["w"] and r["y"] <= y < r["y"] + r["h"]:
            return r["id"]
    return None


def normalize(plan: Any, agent_ids: set[str]) -> dict[str, Any]:
    """Validate a submitted plan and return its canonical form (lists sorted by id, rooms derived)."""
    plan = _fields(plan, "plan", {"grid", "rooms"}, {"version", "hallways", "props", "bays"})
    if plan.get("version", 1) != 1:
        raise FloorError("plan.version must be 1")
    g = _fields(plan["grid"], "grid", {"w", "h"})
    grid = {
        "w": _int(g["w"], "grid.w", LIMITS["grid_min"], LIMITS["grid_max"]),
        "h": _int(g["h"], "grid.h", LIMITS["grid_min"], LIMITS["grid_max"]),
    }
    seen: set[str] = set()

    def ident(obj: dict[str, Any], name: str) -> str:
        value = obj["id"]
        if not isinstance(value, str) or not _ID.match(value):
            raise FloorError(f"{name}.id must be 1-40 lowercase letters, digits or hyphens")
        if value in seen:
            raise FloorError(f"duplicate id {value!r}")
        seen.add(value)
        return value

    def rect(obj: dict[str, Any], name: str, min_side: int) -> dict[str, int]:
        x = _int(obj["x"], f"{name} x", 0, grid["w"] - 1)
        y = _int(obj["y"], f"{name} y", 0, grid["h"] - 1)
        return {
            "x": x,
            "y": y,
            "w": _int(obj["w"], f"{name} width", min_side, grid["w"] - x),
            "h": _int(obj["h"], f"{name} height", min_side, grid["h"] - y),
        }

    rooms: list[dict[str, Any]] = []
    for i, raw in enumerate(_items(plan["rooms"], "rooms", LIMITS["rooms"])):
        r = _fields(raw, f"rooms[{i}]", {"id", "name", "x", "y", "w", "h"}, {"surface"})
        rid = ident(r, f"rooms[{i}]")
        name = r["name"]
        if not isinstance(name, str) or not name.isprintable() or not 1 <= len(name.strip()) <= 40:
            raise FloorError(f"room {rid}: name must be 1-40 printable characters")
        box = rect(r, f"room {rid}", 2)
        for other in rooms:
            if _overlap(box, other):
                raise FloorError(f"room {rid} overlaps room {other['id']}")
        rooms.append({"id": rid, "name": name.strip(), **box, "surface": _surface(r, f"room {rid}")})

    hallways: list[dict[str, Any]] = []
    for i, raw in enumerate(_items(plan.get("hallways", []), "hallways", LIMITS["hallways"])):
        h = _fields(raw, f"hallways[{i}]", {"id", "x", "y", "w", "h"}, {"surface"})
        hid = ident(h, f"hallways[{i}]")
        box = rect(h, f"hallway {hid}", 1)
        for room in rooms:
            if _overlap(box, room):
                raise FloorError(f"hallway {hid} overlaps room {room['id']}")
        hallways.append({"id": hid, **box, "surface": _surface(h, f"hallway {hid}")})

    occupied: dict[tuple[int, int], str] = {}

    def cell(obj: dict[str, Any], what: str, oid: str) -> dict[str, Any]:
        x = _int(obj["x"], f"{what} {oid} x", 0, grid["w"] - 1)
        y = _int(obj["y"], f"{what} {oid} y", 0, grid["h"] - 1)
        room = _room_at(rooms, x, y)
        if room is None:
            raise FloorError(f"{what} {oid} must sit inside a room")
        if obj.get("room", room) != room:
            raise FloorError(f"{what} {oid} is in room {room}, not {obj['room']!r}")
        if (x, y) in occupied:
            raise FloorError(f"{what} {oid} shares a cell with {occupied[(x, y)]}")
        occupied[(x, y)] = oid
        return {"x": x, "y": y, "room": room}

    props: list[dict[str, Any]] = []
    desks: dict[str, str] = {}
    for i, raw in enumerate(_items(plan.get("props", []), "props", LIMITS["props"])):
        p = _fields(raw, f"props[{i}]", {"id", "kind", "x", "y"}, {"room", "agent"})
        pid = ident(p, f"props[{i}]")
        kind = p["kind"]
        if kind not in PROPS:
            raise FloorError(f"prop {pid}: unknown kind {kind!r}")
        agent = p.get("agent")
        if agent is not None:
            if kind != "desk":
                raise FloorError(f"prop {pid}: only a desk has an agent")
            if agent not in agent_ids:
                raise FloorError(f"desk {pid}: unknown agent {agent!r}")
            if agent in desks:
                raise FloorError(f"agent {agent} already has home desk {desks[agent]}")
            desks[agent] = pid
        props.append({"id": pid, "kind": kind, **cell(p, "prop", pid), "agent": agent})

    bays: list[dict[str, Any]] = []
    for i, raw in enumerate(_items(plan.get("bays", []), "bays", LIMITS["bays"])):
        b = _fields(raw, f"bays[{i}]", {"id", "x", "y", "pc"}, {"room"})
        bid = ident(b, f"bays[{i}]")
        if not isinstance(b["pc"], bool):
            raise FloorError(f"bay {bid}: pc must be true or false")
        bays.append({"id": bid, **cell(b, "bay", bid), "pc": b["pc"]})

    def by_id(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return sorted(items, key=lambda item: item["id"])

    return {
        "version": 1,
        "grid": grid,
        "rooms": by_id(rooms),
        "hallways": by_id(hallways),
        "props": by_id(props),
        "bays": by_id(bays),
    }


# -- reading the floor --------------------------------------------------------------------------------------------


def stored(office: Office) -> dict[str, Any] | None:
    plan = office.store.get_state(KEY, None)
    return plan if isinstance(plan, dict) else None


def active(office: Office) -> dict[str, Any] | None:
    """The saved plan while the station pilot is on. ``None`` means operator grants decide (no floor)."""
    return stored(office) if enabled() else None


def home_desk(plan: dict[str, Any], agent_id: str) -> dict[str, Any] | None:
    return next((p for p in plan["props"] if p["kind"] == "desk" and p.get("agent") == agent_id), None)


def agent_room(plan: dict[str, Any], agent_id: str) -> str | None:
    desk = home_desk(plan, agent_id)
    return desk["room"] if desk else None


def supplying(plan: dict[str, Any], agent_id: str, station: str) -> list[dict[str, Any]]:
    """Props that supply ``station`` to this agent: its desk's room, or every room when it has no desk."""
    room = agent_room(plan, agent_id)
    return [p for p in plan["props"] if PROPS.get(p["kind"]) == station and room in (None, p["room"])]


def scope_block(plan: dict[str, Any], agent_id: str, station: str) -> str | None:
    if supplying(plan, agent_id, station):
        return None
    kind = next((k for k, s in PROPS.items() if s == station), station)
    room = agent_room(plan, agent_id)
    if room is None:
        return f"{station}: no {kind} anywhere on the station floor"
    name = next((r["name"] for r in plan["rooms"] if r["id"] == room), room)
    return f"{station}: no {kind} in {name}, the room of this agent's desk"


def compute(plan: dict[str, Any]) -> dict[str, Any]:
    ready = sum(1 for b in plan["bays"] if b["pc"])
    return {
        "bays": len(plan["bays"]),
        "with_pc": ready,
        "capacity": ready,
        "status": "ready" if ready else NO_COMPUTE,
        "parallel_runs": False,
        "note": PARALLEL_NOTE,
    }


def compute_block(office: Office) -> str | None:
    plan = active(office)
    if plan is None or any(b["pc"] for b in plan["bays"]):
        return None
    return NO_COMPUTE


def describe(office: Office) -> dict[str, Any]:
    plan = stored(office)
    mode = "disabled" if not enabled() else "floor" if plan else "operator_grants"
    out: dict[str, Any] = {
        "enabled": enabled(),
        "mode": mode,
        "plan": plan,
        "digest": digest(plan) if plan else None,
        "catalog": dict(PROPS),
        "surfaces": list(SURFACES),
        "limits": dict(LIMITS),
        "compute": compute(plan) if plan else None,
        "bays": [],
        "agents": [],
    }
    if plan:
        out["bays"] = [
            {"id": b["id"], "room": b["room"], "pc": b["pc"], "status": "ready" if b["pc"] else NO_COMPUTE}
            for b in plan["bays"]
        ]
        stations = sorted({s for s in PROPS.values() if s})
        for agent in office.agents():
            desk = home_desk(plan, agent.id)
            out["agents"].append(
                {
                    "id": agent.id,
                    "desk": desk["id"] if desk else None,
                    "room": desk["room"] if desk else None,
                    "draws_on": [s for s in stations if supplying(plan, agent.id, s)],
                }
            )
    return out


# -- operator changes ---------------------------------------------------------------------------------------------


def require_operator(principal: Principal, reason: str) -> None:
    if principal.kind != "human" or principal.role != "operator":
        raise ApprovalError("human operator required")
    if not enabled():
        raise ApprovalError("station pilot is not enabled")
    if len(reason.strip()) < 8:
        raise ApprovalError("a reason of at least eight characters is required")


def _changes(old: dict[str, Any] | None, new: dict[str, Any]) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    for part in ("props", "bays"):
        before = {o["id"]: o for o in (old or {}).get(part, [])}
        after = {o["id"]: o for o in new[part]}
        out[f"{part}_added"] = sorted(i for i, o in after.items() if before.get(i) != o)
        out[f"{part}_removed"] = sorted(i for i, o in before.items() if after.get(i) != o)
    return out


def save(office: Office, principal: Principal, plan: Any, reason: str) -> dict[str, Any]:
    """Validate and store a floor plan. The audit event carries the whole plan, so every past floor is on record."""
    require_operator(principal, reason)
    with office.store.lock:
        normalized = normalize(plan, {a.id for a in office.agents()})
        previous = stored(office)
        office.log(
            principal.id,
            "human",
            "station.floor.changed",
            "station.floor",
            {
                "reason": reason,
                "previous_digest": digest(previous) if previous else None,
                "digest": digest(normalized),
                "changes": _changes(previous, normalized),
                "plan": normalized,
            },
            "high",
        )
        office.store.set_state(KEY, normalized)
    return describe(office)


def clear(office: Office, principal: Principal, reason: str) -> dict[str, Any]:
    """Remove the plan; per-agent operator station grants decide again."""
    require_operator(principal, reason)
    with office.store.lock:
        previous = stored(office)
        if previous is None:
            raise FloorError("no floor plan is saved")
        office.log(
            principal.id,
            "human",
            "station.floor.cleared",
            "station.floor",
            {"reason": reason, "previous_digest": digest(previous)},
            "high",
        )
        office.store.set_state(KEY, None)
    return describe(office)


def check_free_desk(office: Office, desk_id: str) -> None:
    plan = active(office)
    if plan is None:
        raise FloorError("a home desk needs a saved floor plan with the station pilot on")
    desk = next((p for p in plan["props"] if p["id"] == desk_id), None)
    if desk is None or desk["kind"] != "desk":
        raise FloorError(f"no desk {desk_id!r} on the floor")
    if desk.get("agent"):
        raise FloorError(f"desk {desk_id} is taken by {desk['agent']}")


def assign_desk(office: Office, principal: Principal, desk_id: str, agent_id: str, reason: str) -> dict[str, Any]:
    with office.store.lock:
        check_free_desk(office, desk_id)
        plan = copy.deepcopy(stored(office))
        assert plan is not None  # check_free_desk proved a plan exists
        for p in plan["props"]:
            if p["id"] == desk_id:
                p["agent"] = agent_id
        return save(office, principal, plan, reason)
