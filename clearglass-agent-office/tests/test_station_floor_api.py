"""HTTP surface of the station floor: viewers read it, operators change it with a reason, every change is audited."""

import pytest
from fastapi.testclient import TestClient

from apps.api.main import create_app
from apps.api.security import Settings
from tests.conftest import make_office
from tests.test_station_floor import ARCHITECT, WRITER, plan

OP = {"Authorization": "Bearer " + "o" * 40}
VW = {"Authorization": "Bearer " + "v" * 40}
REASON = "Draw the station floor"


@pytest.fixture
def floor_client(monkeypatch):
    monkeypatch.setenv("OFFICE_STATIONS_PILOT", "1")
    office = make_office()
    app = create_app(office, Settings(env="test", operator_token="o" * 40, viewer_token="v" * 40))
    with TestClient(app) as client:
        yield client, office


def test_viewers_read_operators_write(floor_client):
    client, _ = floor_client
    body = {"plan": plan(), "reason": REASON}
    assert client.get("/stations/floor").status_code == 401
    assert client.get("/stations/floor", headers=VW).json()["mode"] == "operator_grants"
    assert client.post("/stations/floor", json=body).status_code == 401
    assert client.post("/stations/floor", headers=VW, json=body).status_code == 403
    assert client.post("/stations/floor/clear", headers=VW, json={"reason": REASON}).status_code == 403
    saved = client.post("/stations/floor", headers=OP, json=body)
    assert saved.status_code == 200, saved.text
    assert saved.json()["mode"] == "floor"
    assert client.get("/stations/floor", headers=VW).json()["digest"] == saved.json()["digest"]


def test_invalid_plans_and_reasons_are_refused(floor_client):
    client, office = floor_client
    bad = plan(props=[{"id": "d", "kind": "dish", "x": 9, "y": 2}])
    refused = client.post("/stations/floor", headers=OP, json={"plan": bad, "reason": REASON})
    assert refused.status_code == 400
    assert "must sit inside a room" in refused.json()["detail"]
    assert client.post("/stations/floor", headers=OP, json={"plan": plan(), "reason": "short"}).status_code == 422
    extra = {"plan": plan(), "reason": REASON, "force": True}
    assert client.post("/stations/floor", headers=OP, json=extra).status_code == 422
    assert office.audit.events(event_type="station.floor.changed", limit=1) == []


def test_floor_mode_refuses_operator_grants_and_clear_restores_them(floor_client):
    client, _ = floor_client
    assert client.post("/stations/floor", headers=OP, json={"plan": plan(), "reason": REASON}).status_code == 200
    granted = client.post(f"/stations/core/grants/{WRITER}/true", headers=OP, json={"reason": "Grant on a floor"})
    assert granted.status_code == 409
    assert "floor plan" in granted.json()["detail"]
    inventory = client.get("/stations", headers=VW).json()
    assert inventory["mode"] == "floor"
    assert inventory["compute"]["parallel_runs"] is False
    cleared = client.post("/stations/floor/clear", headers=OP, json={"reason": "Back to operator grants"})
    assert cleared.json()["mode"] == "operator_grants"
    again = client.post("/stations/floor/clear", headers=OP, json={"reason": "Nothing left to clear"})
    assert again.status_code == 400


def test_snapshot_carries_the_floor(floor_client):
    client, _ = floor_client
    client.post("/stations/floor", headers=OP, json={"plan": plan(), "reason": REASON})
    snap = client.get("/snapshot", headers=VW).json()
    assert snap["station_floor"]["mode"] == "floor"
    assert snap["station_inventory"]["mode"] == "floor"
    desks = {a["id"]: a["desk"] for a in snap["station_floor"]["agents"]}
    assert desks[ARCHITECT] == "desk-architect"


def test_hire_with_a_home_desk(floor_client):
    client, office = floor_client
    free = {"id": "desk-free", "kind": "desk", "x": 4, "y": 3}
    client.post("/stations/floor", headers=OP, json={"plan": plan(props=[*plan()["props"], free]), "reason": REASON})
    spec = {
        "id": "eng.desk-hire",
        "callsign": "CG-EN-92",
        "name": "Desk Hire",
        "department": "eng",
        "reports_to": ARCHITECT,
        "objective": "Sit at a chosen desk",
        "desk": "desk-free",
    }
    hired = client.post("/agents", headers=OP, json=spec)
    assert hired.status_code == 201, hired.text
    floor = client.get("/stations/floor", headers=VW).json()
    assert next(a for a in floor["agents"] if a["id"] == "eng.desk-hire")["room"] == "lab"
    second = client.post("/agents", headers=OP, json={**spec, "id": "eng.desk-second", "callsign": "CG-EN-93"})
    assert second.status_code == 400
    assert office.agent("eng.desk-second") is None
