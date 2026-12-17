import os

import pytest

from agent_core.station_capabilities import configure, grant
from agent_core.station_console import set_status
from policy_engine.engine import ActionRequest

AGENT = "eng.software-architect"


@pytest.fixture
def workspace(office, operator, monkeypatch, tmp_path):
    monkeypatch.setenv("OFFICE_STATIONS_PILOT", "1")
    root = tmp_path / "workspace"
    root.mkdir(mode=0o700)
    (root / ".clearglass-station-workspace").write_text("clearglass-intel-v1")
    monkeypatch.setenv("OFFICE_INTEL_WORKSPACE", str(root))
    set_status(office, operator, "powered", "Local offline pilot")
    configure(office, operator, "intel_cab", "powered", "Enable workspace station")
    agent = office.agent(AGENT)
    agent.tools.append("station.intel_files")
    office.store.put(agent, office.clock.iso())
    grant(office, operator, "intel_cab", AGENT, True, "Read-only workspace")
    return root


def perform(office, action, **params):
    return office.perform(ActionRequest(agent_id=AGENT, action_type=action, params=params))


def test_mode_and_version_history(office, operator, workspace):
    assert perform(office, "station.file_write", path="report.txt", text="first").status == "denied"
    grant(office, operator, "intel_cab", AGENT, True, "Permit versioned writing", "read_write")
    first = perform(office, "station.file_write", path="report.txt", text="first")
    assert first.status == "completed", first.error
    second = perform(office, "station.file_write", path="report.txt", text="second")
    assert second.status == "completed", second.error
    history = workspace / AGENT / ".versions"
    assert (history / first.output["artifact"]["version"]).read_text() == "first"
    assert (history / second.output["artifact"]["version"]).read_text() == "second"
    result = perform(office, "station.file_read", path="report.txt")
    assert result.output["artifact"]["text"] == "second"
    grant(office, operator, "intel_cab", AGENT, False, "Revoke workspace access")
    assert perform(office, "station.file_read", path="report.txt").status == "denied"


@pytest.mark.parametrize("path", ["../outside.txt", "/outside.txt", "nested/outside.txt", ".env"])
def test_outside_write_blocked_and_audited(office, operator, workspace, path):
    grant(office, operator, "intel_cab", AGENT, True, "Permit versioned writing", "read_write")
    result = perform(office, "station.file_write", path=path, text="blocked")
    assert result.status in {"failed", "denied"}
    assert office.audit.count("action.failed") or office.audit.count("station.capability.denied")
    assert not (workspace / AGENT).exists()


def test_symlink_and_hardlink_refused(office, operator, workspace):
    grant(office, operator, "intel_cab", AGENT, True, "Permit versioned writing", "read_write")
    namespace = workspace / AGENT
    namespace.mkdir(mode=0o700)
    outside = workspace.parent / "outside.txt"
    outside.write_text("preserved")
    (namespace / "symlink.txt").symlink_to(outside)
    os.link(outside, namespace / "hardlink.txt")
    for name in ("symlink.txt", "hardlink.txt"):
        assert perform(office, "station.file_write", path=name, text="attack").status == "failed"
        assert perform(office, "station.file_read", path=name).status == "failed"
    assert outside.read_text() == "preserved"
