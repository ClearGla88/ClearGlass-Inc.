from threading import Barrier, Thread
from time import monotonic, sleep

from fastapi.testclient import TestClient

from agent_core.models import Task, Workflow
from apps.api.main import create_app
from apps.api.security import Settings
from apps.worker.auto_start import advance_ready
from tests.test_workflow import draft, mission


def create(office, items):
    return office.create_mission(mission(items), created_by="operator.founder")


def state(office, m):
    return {t.key: (t.status, t.attempts) for t in office.workflows.tasks(m.workflow_id)}


def test_autostart_dependency_order_and_no_replays(office):
    m = create(office, [draft("first"), draft("second", deps=["first"])])
    assert advance_ready(office) == 2
    assert state(office, m) == {"first": ("completed", 1), "second": ("completed", 1)}
    assert advance_ready(office) == 0
    subjects = [e["subject"] for e in office.audit.events() if e["event_type"] == "workflow.auto_started"]
    assert len(subjects) == len(set(subjects)) == 2
    assert office.audit.verify().ok


def test_auto_start_leaves_external_and_downstream_pending(office):
    external = {
        "key": "publish",
        "assignee": "growth.social-media",
        "action": {"type": "content.publish", "params": {"text": "Fictional fixture. Do not publish."}},
        "depends_on": ["first"],
    }
    m = create(office, [draft("first"), external, draft("downstream", deps=["publish"])])
    assert advance_ready(office) == 1
    assert state(office, m) == {"first": ("completed", 1), "publish": ("pending", 0), "downstream": ("pending", 0)}
    assert advance_ready(office) == 0
    assert office.desk.list() == []


def test_paused_agent_mission_and_emergency_stop(office, operator):
    paused_mission = create(office, [draft("paused-mission")])
    office.set_mission_lifecycle(paused_mission.id, "pause", operator, "Do not dispatch this mission.")
    paused_agent_mission = create(office, [draft("paused-agent", assignee="eng.backend")])
    agent = office.agent("eng.backend")
    agent.status = "paused"
    office.store.put(agent, office.clock.iso())
    active = create(office, [draft("active")])
    office.emergency_stop(operator, "Testing the automatic worker halt.")
    assert advance_ready(office) == 0
    office.release_emergency_stop(operator, "Resume the isolated local test.")
    # Release legitimately resets agent statuses; explicitly pause again.
    agent = office.agent("eng.backend")
    agent.status = "paused"
    office.store.put(agent, office.clock.iso())
    assert advance_ready(office) == 1
    assert state(office, active)["active"] == ("completed", 1)
    assert state(office, paused_mission)["paused-mission"] == ("pending", 0)
    assert state(office, paused_agent_mission)["paused-agent"] == ("pending", 0)


def test_manual_and_automatic_runner_share_execution_guard(office):
    m = create(office, [draft("only-once")])
    go = Barrier(2)
    results = []

    def auto():
        go.wait(time_hint)
        results.append(advance_ready(office))

    def manual():
        go.wait(time_hint)
        results.append(office.workflows.run(m.workflow_id)["ran"])

    time_hint = 3
    threads = [Thread(target=auto), Thread(target=manual)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(5)
    assert not any(thread.is_alive() for thread in threads)
    assert sorted(results) == [0, 1]
    assert office.store.list(Task)[0].attempts == 1


def test_auto_starts_at_api_boot(office, monkeypatch):
    m = create(office, [draft("persisted")])
    monkeypatch.setenv("OFFICE_AUTO_START", "1")
    with TestClient(create_app(office, Settings(env="production", operator_token="x" * 40))) as client:
        snapshot = client.get("/snapshot", headers={"Authorization": "Bearer " + "x" * 40}).json()
        assert snapshot["auto_start"]["enabled"]
        end = monotonic() + 2
        while state(office, m)["persisted"][0] == "pending" and monotonic() < end:
            sleep(0.01)
        while state(office, m)["persisted"][0] == "running" and monotonic() < end:
            sleep(0.01)
        assert state(office, m)["persisted"] == ("completed", 1)


def test_auto_start_caps_work_per_mission_and_keeps_remainder_pending(office):
    m = create(office, [draft(str(i)) for i in range(5)])
    assert advance_ready(office) == 3
    assert sum(status == "pending" for status, _ in state(office, m).values()) == 2
    assert advance_ready(office) == 2


def test_auto_start_refuses_open_api(office, monkeypatch):
    import pytest

    monkeypatch.setenv("OFFICE_AUTO_START", "1")
    with pytest.raises(RuntimeError, match="requires operator authentication"):
        create_app(office, Settings(env="development"))


def test_partial_graph_is_not_dispatched(office):
    m = create(office, [draft("first")])
    graph = office.store.get(Workflow, m.workflow_id)
    graph.task_ids.append("not-persisted-yet")
    office.store.put(graph, office.clock.iso())
    assert advance_ready(office) == 0
    assert state(office, m)["first"] == ("pending", 0)
