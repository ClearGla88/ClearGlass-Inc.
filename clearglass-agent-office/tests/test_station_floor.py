"""The floor plan is the permission surface for station gear (docs/STATION_FLOOR.md).

Placed props supply stations to the agents in their room, an agent with no desk draws on
the whole station, removing a prop revokes on the next action, and with no PC on the floor
nothing runs. The floor only narrows: tools, policy, power and adapters still apply.
"""

import copy

import pytest

from agent_core import station_floor
from agent_core.approvals import ApprovalError, Principal
from agent_core.models import Task
from agent_core.office import OfficeError
from agent_core.station_capabilities import capability_block, configure, grant, inventory
from agent_core.station_console import blocked_reason, set_status
from agent_core.station_floor import NO_COMPUTE, FloorError
from policy_engine.engine import ActionRequest
from tests.test_workflow import draft, mission

ARCHITECT = "eng.software-architect"  # seated in the lab
WRITER = "growth.content-writer"  # seated in the library
FLOATER = "cyber.compliance-monitor"  # no desk: no room on the floor
MEMORY = "memory.write_task"  # needs the core station


@pytest.fixture(autouse=True)
def station_pilot(monkeypatch):
    monkeypatch.setenv("OFFICE_STATIONS_PILOT", "1")


def plan(**overrides):
    """Two rooms joined by a hallway. The lab has a memory core and a PC bay."""
    base = {
        "grid": {"w": 20, "h": 12},
        "rooms": [
            {"id": "lab", "name": "Lab", "x": 0, "y": 0, "w": 8, "h": 6, "surface": "tile"},
            {"id": "library", "name": "Library", "x": 12, "y": 0, "w": 8, "h": 6, "surface": "carpet"},
        ],
        "hallways": [{"id": "hall", "x": 8, "y": 2, "w": 4, "h": 2}],
        "props": [
            {"id": "core-1", "kind": "core", "x": 1, "y": 1},
            {"id": "desk-architect", "kind": "desk", "x": 2, "y": 3, "agent": ARCHITECT},
            {"id": "desk-writer", "kind": "desk", "x": 13, "y": 3, "agent": WRITER},
        ],
        "bays": [{"id": "bay-1", "x": 5, "y": 4, "pc": True}],
    }
    base.update(overrides)
    return base


def without(items, item_id):
    return [i for i in items if i["id"] != item_id]


@pytest.fixture
def powered(office, operator):
    set_status(office, operator, "powered", "Offline pilot compute")
    configure(office, operator, "core", "powered", "Enable existing memory adapter")
    return office


def test_without_a_plan_operator_grants_still_decide(powered, operator):
    assert station_floor.describe(powered)["mode"] == "operator_grants"
    assert "no station grant" in capability_block(powered, ARCHITECT, MEMORY)
    assert blocked_reason(powered) is None  # no floor, so no PC rule: legacy mode unchanged


def test_saving_requires_operator_reason_and_pilot(office, operator, monkeypatch):
    with pytest.raises(ApprovalError):
        station_floor.save(office, Principal("agent.x", "agent", "operator"), plan(), "Agent edits the floor")
    with pytest.raises(ApprovalError):
        station_floor.save(office, operator, plan(), "short")
    monkeypatch.setenv("OFFICE_STATIONS_PILOT", "0")
    with pytest.raises(ApprovalError):
        station_floor.save(office, operator, plan(), "Pilot is switched off")
    assert station_floor.stored(office) is None


def test_save_is_audited_with_digests_and_changes(office, operator):
    first = station_floor.save(office, operator, plan(), "Draw the first floor")
    event = office.audit.events(event_type="station.floor.changed", limit=1)[0]
    assert event["actor"] == operator.id
    assert event["risk_tier"] == "high"
    assert event["payload"]["previous_digest"] is None
    assert event["payload"]["digest"] == first["digest"]
    assert "core-1" in event["payload"]["changes"]["props_added"]
    assert event["payload"]["plan"] == first["plan"]

    station_floor.save(office, operator, plan(props=without(plan()["props"], "core-1")), "Remove the core")
    second = office.audit.events(event_type="station.floor.changed", limit=1)[0]
    assert second["payload"]["previous_digest"] == first["digest"]
    assert second["payload"]["changes"]["props_removed"] == ["core-1"]


def test_gear_is_room_scoped(powered, operator):
    station_floor.save(powered, operator, plan(), "Core in the lab only")
    assert capability_block(powered, ARCHITECT, MEMORY) is None
    denied = capability_block(powered, WRITER, MEMORY)
    assert denied == "core: no core in Library, the room of this agent's desk"


def test_agent_without_a_desk_draws_on_the_whole_station(powered, operator):
    station_floor.save(powered, operator, plan(), "Core in the lab only")
    assert capability_block(powered, FLOATER, MEMORY) is None
    # Taking a desk away removes the room, which widens the agent to every room's gear.
    props = [p for p in plan()["props"] if p["id"] != "desk-writer"]
    station_floor.save(powered, operator, plan(props=props), "Writer has no desk now")
    assert capability_block(powered, WRITER, MEMORY) is None


def test_one_room_station_is_everyone(powered, operator):
    one_room = plan(
        rooms=[{"id": "hq", "name": "HQ", "x": 0, "y": 0, "w": 10, "h": 10}],
        hallways=[],
        props=[
            {"id": "core-1", "kind": "core", "x": 1, "y": 1},
            {"id": "desk-architect", "kind": "desk", "x": 2, "y": 3, "agent": ARCHITECT},
        ],
        bays=[{"id": "bay-1", "x": 5, "y": 5, "pc": True}],
    )
    station_floor.save(powered, operator, one_room, "Everyone shares one room")
    for agent_id in (ARCHITECT, WRITER, FLOATER):
        assert capability_block(powered, agent_id, MEMORY) is None


def test_removing_a_prop_revokes_on_the_next_action(powered, operator):
    station_floor.save(powered, operator, plan(), "Core in the lab")
    assert capability_block(powered, ARCHITECT, MEMORY) is None
    station_floor.save(powered, operator, plan(props=without(plan()["props"], "core-1")), "Remove the core")
    result = powered.perform(ActionRequest(agent_id=ARCHITECT, action_type=MEMORY, params={"content": "note"}))
    assert result.status == "denied"
    assert result.error == "core: no core in Lab, the room of this agent's desk"
    denial = powered.audit.events(event_type="station.capability.denied", limit=1)[0]
    assert denial["payload"]["reason"] == result.error


def test_operator_grants_do_not_apply_on_a_floor(powered, operator):
    grant(powered, operator, "core", WRITER, True, "Legacy grant before the floor")
    station_floor.save(powered, operator, plan(), "Floor replaces grants")
    assert "no core in Library" in capability_block(powered, WRITER, MEMORY)
    with pytest.raises(ApprovalError, match="floor plan"):
        grant(powered, operator, "core", WRITER, True, "Grant on a floor")


def test_floor_never_powers_a_station_or_validates_an_adapter(office, operator):
    set_status(office, operator, "powered", "Offline pilot compute")
    dish = {"id": "dish-1", "kind": "dish", "x": 3, "y": 1}
    station_floor.save(office, operator, plan(props=[*plan()["props"], dish]), "Place a dish and a core")
    assert capability_block(office, ARCHITECT, MEMORY) == "core: station is not powered"
    assert capability_block(office, ARCHITECT, "research.collect") == "dish: adapter is not validated"


def test_no_pc_means_no_compute_for_any_run(powered, operator):
    station_floor.save(powered, operator, plan(bays=[]), "No bays yet")
    assert blocked_reason(powered) == NO_COMPUTE
    result = powered.perform(ActionRequest(agent_id=ARCHITECT, action_type="docs.draft", params={"title": "T"}))
    assert result.status == "denied"
    assert result.error == NO_COMPUTE

    station_floor.save(powered, operator, plan(bays=[{"id": "bay-1", "x": 5, "y": 4, "pc": False}]), "Bay, no PC")
    assert blocked_reason(powered) == NO_COMPUTE
    assert station_floor.describe(powered)["bays"] == [
        {"id": "bay-1", "room": "lab", "pc": False, "status": NO_COMPUTE}
    ]
    station_floor.save(powered, operator, plan(), "PC added to the bay")
    assert blocked_reason(powered) is None


def test_no_compute_leaves_scheduled_work_waiting(powered, operator):
    station_floor.save(powered, operator, plan(bays=[]), "No PC on the floor")
    m = powered.create_mission(mission([draft("a")]), created_by=operator.id)
    assert powered.run_mission(m.id)["ran"] == 0
    assert powered.store.list(Task)[0].status == "pending"
    assert powered.agent(ARCHITECT).status == "idle"
    station_floor.save(powered, operator, plan(), "Add a PC")
    assert powered.run_mission(m.id)["completed"] == 1


def test_compute_reports_capacity_without_claiming_parallel_runs(powered, operator):
    bays = [{"id": f"bay-{i}", "x": 4 + i, "y": 5, "pc": i != 2} for i in range(3)]
    station_floor.save(powered, operator, plan(bays=bays), "Three bays, two PCs")
    compute = station_floor.describe(powered)["compute"]
    assert compute["bays"] == 3
    assert compute["capacity"] == 2
    assert compute["status"] == "ready"
    assert compute["parallel_runs"] is False


def test_inventory_follows_the_floor(powered, operator):
    station_floor.save(powered, operator, plan(), "Core in the lab")
    state = inventory(powered)
    assert state["mode"] == "floor"
    core = next(s for s in state["stations"] if s["id"] == "core")
    assert core["grant_source"] == "floor"
    assert core["placed"] == 1
    assert ARCHITECT in core["grants"] and FLOATER in core["grants"]
    assert WRITER not in core["grants"]
    console = next(s for s in state["stations"] if s["id"] == "console")
    assert console["placed"] == 1


def test_clear_returns_to_operator_grants(powered, operator):
    station_floor.save(powered, operator, plan(), "Core in the lab")
    station_floor.clear(powered, operator, "Back to operator grants")
    assert station_floor.describe(powered)["mode"] == "operator_grants"
    assert office_event(powered, "station.floor.cleared")["payload"]["reason"] == "Back to operator grants"
    assert "no station grant" in capability_block(powered, ARCHITECT, MEMORY)
    with pytest.raises(FloorError):
        station_floor.clear(powered, operator, "Nothing to clear")


def office_event(office, event_type):
    return office.audit.events(event_type=event_type, limit=1)[0]


def test_surfaces_are_presentation_only(powered, operator):
    station_floor.save(powered, operator, plan(), "Tile lab")
    before = station_floor.describe(powered)["agents"]
    rooms = copy.deepcopy(plan()["rooms"])
    for room in rooms:
        room["surface"] = "wood"
    station_floor.save(powered, operator, plan(rooms=rooms), "Wood everywhere")
    assert station_floor.describe(powered)["agents"] == before


def test_plan_is_canonical(office, operator):
    shuffled = plan()
    shuffled["props"] = list(reversed(shuffled["props"]))
    a = station_floor.save(office, operator, plan(), "Canonical order one")["digest"]
    b = station_floor.save(office, operator, shuffled, "Canonical order two")["digest"]
    assert a == b
    saved = station_floor.stored(office)
    assert [p["id"] for p in saved["props"]] == sorted(p["id"] for p in plan()["props"])
    assert next(p for p in saved["props"] if p["id"] == "core-1")["room"] == "lab"


def _bad(mutate):
    p = plan()
    mutate(p)
    return p


BAD_PLANS = {
    "overlapping rooms": lambda p: p["rooms"].append({"id": "x", "name": "X", "x": 6, "y": 4, "w": 4, "h": 4}),
    "room outside grid": lambda p: p["rooms"].append({"id": "x", "name": "X", "x": 18, "y": 8, "w": 4, "h": 2}),
    "hallway in a room": lambda p: p["hallways"].append({"id": "h2", "x": 1, "y": 1, "w": 2, "h": 1}),
    "prop outside a room": lambda p: p["props"].append({"id": "d", "kind": "dish", "x": 9, "y": 2}),
    "unknown prop kind": lambda p: p["props"].append({"id": "d", "kind": "laser", "x": 3, "y": 1}),
    "two things in one cell": lambda p: p["props"].append({"id": "d", "kind": "dish", "x": 1, "y": 1}),
    "bay on a prop": lambda p: p["bays"].append({"id": "b2", "x": 1, "y": 1, "pc": True}),
    "desk for unknown agent": lambda p: p["props"].append({"id": "d", "kind": "desk", "x": 3, "y": 3, "agent": "x.y"}),
    "agent with two desks": lambda p: p["props"].append(
        {"id": "d", "kind": "desk", "x": 3, "y": 3, "agent": ARCHITECT}
    ),
    "agent on a non-desk": lambda p: p["props"].append({"id": "d", "kind": "dish", "x": 3, "y": 1, "agent": WRITER}),
    "unknown field": lambda p: p["props"][0].update(power="max"),
    "unknown surface": lambda p: p["rooms"][0].update(surface="lava"),
    "duplicate id": lambda p: p["props"].append({"id": "lab", "kind": "dish", "x": 3, "y": 1}),
    "bad id": lambda p: p["props"].append({"id": "Bad Id", "kind": "dish", "x": 3, "y": 1}),
    "pc not boolean": lambda p: p["bays"][0].update(pc="yes"),
    "wrong room claimed": lambda p: p["props"][0].update(room="library"),
    "grid too large": lambda p: p.update(grid={"w": 65, "h": 12}),
    "too many props": lambda p: p.update(
        props=[{"id": f"p{i}", "kind": "dish", "x": i % 8, "y": i // 8} for i in range(201)]
    ),
}


@pytest.mark.parametrize("case", sorted(BAD_PLANS))
def test_invalid_plans_are_refused_and_nothing_is_saved(office, operator, case):
    with pytest.raises(FloorError):
        station_floor.save(office, operator, _bad(BAD_PLANS[case]), "Invalid plan attempt")
    assert station_floor.stored(office) is None
    assert office.audit.events(event_type="station.floor.changed", limit=1) == []


def test_home_desk_chosen_when_the_agent_is_created(office, operator):
    free = {"id": "desk-free", "kind": "desk", "x": 4, "y": 3}
    station_floor.save(office, operator, plan(props=[*plan()["props"], free]), "Free desk in the lab")
    spec = {
        "id": "eng.floor-tester",
        "callsign": "CG-EN-90",
        "name": "Floor Tester",
        "department": "eng",
        "reports_to": ARCHITECT,
        "objective": "Exercise home desks",
        "desk": "desk-free",
    }
    agent = office.hire_agent(spec, operator)
    assert station_floor.home_desk(station_floor.stored(office), agent.id)["id"] == "desk-free"
    assert station_floor.agent_room(station_floor.stored(office), agent.id) == "lab"

    taken = {**spec, "id": "eng.floor-second", "callsign": "CG-EN-91"}
    with pytest.raises(OfficeError, match="taken"):
        office.hire_agent(taken, operator)
    assert office.agent("eng.floor-second") is None
