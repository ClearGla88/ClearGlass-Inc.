import pytest

from agent_core.approvals import ApprovalError, Principal
from agent_core.models import Task
from agent_core.station_console import blocked_reason, set_status, snapshot
from policy_engine.engine import ActionRequest
from tests.test_workflow import draft, mission


@pytest.fixture(autouse=True)
def station_pilot(monkeypatch):
    monkeypatch.setenv("OFFICE_STATIONS_PILOT", "1")


def test_missing_console_denies_execution(office):
    result = office.perform(
        ActionRequest(agent_id="eng.software-architect", action_type="docs.draft", params={"title": "Test"})
    )
    assert result.status == "denied"
    assert "no compute" in result.error
    assert snapshot(office)["status"] == "not_built"


def test_scheduler_pauses_and_resumes(office, operator):
    m = office.create_mission(mission([draft("a")]), created_by=operator.id)
    assert office.run_mission(m.id)["ran"] == 0
    assert office.store.list(Task)[0].status == "pending"
    set_status(office, operator, "powered", "Local offline pilot")
    assert office.run_mission(m.id)["completed"] == 1


def test_power_off_and_non_operator(office, operator):
    set_status(office, operator, "powered", "Local offline pilot")
    assert blocked_reason(office) is None
    with pytest.raises(ApprovalError):
        set_status(office, Principal("agent", "agent", "operator"), "offline", "Agent tries mutation")
    set_status(office, operator, "offline", "Owner stops Console")
    assert blocked_reason(office)
    assert snapshot(office)["running_action_cancellation_verified"] is False


def test_unmetered_provider_denied(office, operator):
    set_status(office, operator, "powered", "Local offline pilot")
    office.provider = object()
    assert "unmetered" in blocked_reason(office)


def test_console_telemetry_counts_active_tasks_and_today_events(office, operator):
    from datetime import timedelta

    from agent_core.station_capabilities import inventory

    m = office.create_mission(mission([draft("a")]), created_by=operator.id)
    console = next(s for s in inventory(office)["stations"] if s["id"] == "console")
    assert console["telemetry"]["pending_tasks"] == 1
    assert console["telemetry"]["completed_actions_today"] == 0
    set_status(office, operator, "powered", "Local offline pilot")
    assert office.run_mission(m.id)["completed"] == 1
    console = next(s for s in inventory(office)["stations"] if s["id"] == "console")
    assert console["telemetry"]["pending_tasks"] == 0
    assert console["telemetry"]["running_tasks"] == 0
    assert console["telemetry"]["completed_actions_today"] == 1
    office.clock.advance(timedelta(days=1))
    console = next(s for s in inventory(office)["stations"] if s["id"] == "console")
    assert console["telemetry"]["completed_actions_today"] == 0


def test_console_telemetry_unavailable_with_pilot_disabled(office, monkeypatch):
    from agent_core.station_capabilities import inventory

    monkeypatch.delenv("OFFICE_STATIONS_PILOT")
    console = next(s for s in inventory(office)["stations"] if s["id"] == "console")
    assert console["telemetry"] is None
