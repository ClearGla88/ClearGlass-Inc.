import pytest

from agent_core.approvals import ApprovalError, Principal
from agent_core.station_capabilities import capability_block, configure, grant, inventory
from agent_core.station_console import set_status
from policy_engine.engine import ActionRequest

AGENT = "eng.software-architect"


@pytest.fixture(autouse=True)
def station_pilot(monkeypatch):
    monkeypatch.setenv("OFFICE_STATIONS_PILOT", "1")


def test_inventory_all_six(office):
    state = inventory(office)
    assert len(state["stations"]) == 6
    assert all(s["status"] == "not_built" for s in state["stations"])
    assert all(s["usage"] is None for s in state["stations"])


def test_grant_requires_operator_and_power(office, operator):
    action = "memory.write_task"
    assert "not powered" in capability_block(office, AGENT, action)
    configure(office, operator, "core", "powered", "Enable existing memory adapter")
    assert "no station grant" in capability_block(office, AGENT, action)
    with pytest.raises(ApprovalError):
        grant(office, Principal("agent", "agent", "operator"), "core", AGENT, True, "Unauthorized grant")
    grant(office, operator, "core", AGENT, True, "Authorize memory station")
    assert capability_block(office, AGENT, action) is None
    grant(office, operator, "core", AGENT, False, "Revoke memory station")
    assert capability_block(office, AGENT, action)


@pytest.mark.parametrize("station", ["dish", "studio", "workbench"])
def test_unsupported_adapters_stay_locked(office, operator, station):
    with pytest.raises(ApprovalError, match="not validated"):
        configure(office, operator, station, "powered", "Attempt unsafe power-on")


def test_executor_blocks_unvalidated_web(office, operator):
    set_status(office, operator, "powered", "Offline pilot only")
    result = office.perform(ActionRequest(agent_id=AGENT, action_type="research.collect", params={}))
    assert result.status == "denied"
    assert "adapter is not validated" in result.error


def test_file_scope_remains_in_existing_adapter(office, operator):
    from agent_core.skills import _safe_dataset

    configure(office, operator, "intel_cab", "powered", "Enable scoped JSON reads")
    grant(office, operator, "intel_cab", AGENT, True, "Permit scoped file reads")
    assert capability_block(office, AGENT, "leads.research") is None
    with pytest.raises(PermissionError):
        _safe_dataset(office, "../../outside.json")
