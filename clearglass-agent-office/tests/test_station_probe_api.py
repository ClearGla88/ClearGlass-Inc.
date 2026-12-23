import base64
import hashlib

import pytest
from fastapi.testclient import TestClient

from agent_core import station_adapters, station_capabilities
from apps.api.main import create_app
from apps.api.security import Settings
from tests.conftest import make_office

OP = {"Authorization": "Bearer " + "o" * 40}
VW = {"Authorization": "Bearer " + "v" * 40}


@pytest.fixture
def station_client(monkeypatch):
    monkeypatch.setenv("OFFICE_STATIONS_PILOT", "1")
    monkeypatch.setenv("OFFICE_STUDIO_PROCEDURAL", "1")
    monkeypatch.setenv("OFFICE_DISH_PUBLIC_READ", "1")
    office = make_office()
    app = create_app(office, Settings(env="test", operator_token="o" * 40, viewer_token="v" * 40))
    with TestClient(app) as client:
        yield client, office


def power_and_grant(client, office, station, agent_id, tool):
    agent = office.agent(agent_id)
    response = client.patch(f"/agents/{agent_id}", headers=OP, json={"tools": [*agent.tools, tool]})
    assert response.status_code == 200
    for path in ["/stations/console/state/powered", f"/stations/{station}/state/powered"]:
        assert client.post(path, headers=OP, json={"reason": "Test station power"}).status_code == 200
    response = client.post(
        f"/stations/{station}/grants/{agent_id}/true", headers=OP, json={"reason": "Test scoped grant"}
    )
    assert response.status_code == 200


def test_probe_auth_and_no_automatic_grants(station_client):
    client, _ = station_client
    body = {"agent_id": "growth.content-writer", "reason": "Verify station permissions"}
    assert client.post("/stations/studio/probe", json=body).status_code == 401
    assert client.post("/stations/studio/probe", headers=VW, json=body).status_code == 403
    assert client.post("/stations/studio/probe", headers=OP, json=body).status_code == 403
    assert client.post("/stations/studio/probe", headers=OP, json={**body, "command": "anything"}).status_code == 422


def test_studio_http_probe_returns_real_artifact(station_client):
    client, office = station_client
    agent_id = "growth.content-writer"
    power_and_grant(client, office, "studio", agent_id, "station.studio")
    response = client.post(
        "/stations/studio/probe", headers=OP, json={"agent_id": agent_id, "reason": "Generate original test PNG"}
    )
    assert response.status_code == 201, response.text
    receipt = response.json()
    task = receipt["tasks"][0]
    assert task["status"] == "completed", task
    artifact = task["output"]["artifact"]
    png = base64.b64decode(artifact["base64"], validate=True)
    assert png.startswith(b"\x89PNG\r\n\x1a\n")
    assert artifact["sha256"] == hashlib.sha256(png).hexdigest()
    assert artifact["listing_eligible"] is False
    assert client.get(f"/missions/{receipt['mission']['id']}", headers=VW).json()["tasks"][0]["id"] == task["id"]
    state = client.get("/stations", headers=VW).json()
    assert next(s for s in state["stations"] if s["id"] == "studio")["probe_verified"]
    snapshot = client.get("/snapshot", headers=VW).json()
    assert snapshot["station_inventory"]["enabled"]
    assert snapshot["station_action_map"]["station.image_generate"] == "studio"
    assert next(s for s in snapshot["station_inventory"]["stations"] if s["id"] == "studio")["probe_verified"]
    assert any(
        event["actor"] == agent_id
        and event["event_type"] == "action.executed"
        and event["payload"].get("action_type") == "station.image_generate"
        for event in snapshot["audit"]["events"]
    )
    assert client.get("/audit/verify", headers=VW).json()["ok"]


def test_dish_http_probe_queues_approval_without_network(station_client, monkeypatch):
    client, office = station_client
    agent_id = "revenue.lead-research"
    power_and_grant(client, office, "dish", agent_id, "station.dish")

    def unexpected(_url):
        pytest.fail("network must not run before approval")

    monkeypatch.setattr(station_adapters, "_read", unexpected)
    response = client.post(
        "/stations/dish/probe", headers=OP, json={"agent_id": agent_id, "reason": "Verify approval enforcement"}
    )
    assert response.status_code == 201, response.text
    task = response.json()["tasks"][0]
    assert task["status"] == "waiting_approval", task
    approval = client.get(f"/approvals/{task['approval_id']}", headers=VW).json()
    assert approval["status"] == "pending"
    assert approval["action_type"] == "station.web_read"


def test_offline_station_refuses_http_probe(station_client):
    client, office = station_client
    agent_id = "growth.content-writer"
    power_and_grant(client, office, "studio", agent_id, "station.studio")
    response = client.post("/stations/studio/state/offline", headers=OP, json={"reason": "Stop station execution"})
    assert response.status_code == 200
    response = client.post(
        "/stations/studio/probe", headers=OP, json={"agent_id": agent_id, "reason": "Verify station stop"}
    )
    assert response.status_code == 409


def test_workbench_http_probe_queues_exact_approval(station_client, monkeypatch):
    client, office = station_client
    monkeypatch.setenv("OFFICE_WORKBENCH_LOCAL", "1")
    monkeypatch.setenv("OFFICE_WORKBENCH_IMAGE", "sha256:" + "a" * 64)
    monkeypatch.setattr(station_capabilities, "workbench_ready", lambda: True)
    agent_id = "eng.devops"
    power_and_grant(client, office, "workbench", agent_id, "station.workbench")

    def unexpected(*_args, **_kwargs):
        pytest.fail("terminal must not run before approval")

    monkeypatch.setattr(station_adapters.subprocess, "run", unexpected)
    response = client.post(
        "/stations/workbench/probe", headers=OP, json={"agent_id": agent_id, "reason": "Verify terminal approval"}
    )
    assert response.status_code == 201, response.text
    task = response.json()["tasks"][0]
    assert task["status"] == "waiting_approval", task
    approval = client.get(f"/approvals/{task['approval_id']}", headers=VW).json()
    assert approval["status"] == "pending"
    assert approval["action_type"] == "station.terminal_check"
    assert approval["action"]["params"] == station_adapters.workbench_parameters()
