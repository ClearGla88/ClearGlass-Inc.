"""Recovery and authenticated local-mode checks; never use production data."""

import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from agent_core.office import Office
from agent_core.providers import OfflineProvider
from apps.api.main import create_app
from apps.api.security import Settings
from apps.worker.daily_loop import run_daily_loop
from tests.conftest import DEMO, ROOT, make_office


def test_local_mode_requires_auth_and_keeps_production_blocked():
    office = make_office(provider=OfflineProvider())
    with pytest.raises(RuntimeError, match="refusing to start"):
        create_app(office, Settings(env="local"))
    with pytest.raises(RuntimeError, match="must differ"):
        create_app(office, Settings(env="local", operator_token="a" * 40, viewer_token="a" * 40))
    with pytest.raises(RuntimeError, match="Production release blocked"):
        create_app(office, Settings(env="production", operator_token="a" * 40))
    client = TestClient(create_app(office, Settings(env="local", operator_token="a" * 40)))
    assert client.get("/session").status_code == 401
    headers = {"Authorization": "Bearer " + "a" * 40}
    assert client.get("/session", headers=headers).json()["mode"] == "local"


def test_disposable_sqlite_backup_restore_preserves_audit_and_stop(tmp_path: Path, operator):
    original = tmp_path / "source.db"
    restored = tmp_path / "restore.db"
    office = make_office(db_path=original)
    try:
        run_daily_loop(office, DEMO)
        office.emergency_stop(operator, "Recovery drill: preserve the emergency stop.")
        before = office.audit.verify().to_dict()
        assert before["ok"]
        with sqlite3.connect(restored) as destination:
            office.store.conn.backup(destination)
    finally:
        office.store.close()

    recovered = Office(ROOT, db_path=restored)
    try:
        after = recovered.audit.verify().to_dict()
        assert after["ok"]
        assert after["head"] == before["head"]
        assert after["count"] == before["count"]
        assert recovered.halted
        assert not any(a.status == "pending" for a in recovered.desk.list())
    finally:
        recovered.store.close()
