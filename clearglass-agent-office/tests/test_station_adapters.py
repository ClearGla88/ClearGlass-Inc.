import base64
import hashlib
from types import SimpleNamespace

import pytest

from agent_core import station_adapters as adapters
from agent_core.station_capabilities import capability_block, configure, grant, inventory
from agent_core.station_console import set_status
from policy_engine.engine import ActionRequest


def test_studio_generates_real_png():
    artifact = adapters.studio_generate({"params": {"palette": "blue"}})["artifact"]
    raw = base64.b64decode(artifact["base64"], validate=True)
    assert raw.startswith(b"\x89PNG\r\n\x1a\n")
    assert hashlib.sha256(raw).hexdigest() == artifact["sha256"]
    assert artifact["listing_eligible"] is False
    with pytest.raises(PermissionError):
        adapters.studio_generate({"params": {"palette": "protected brand"}})


def test_dish_denies_unapproved_or_arbitrary_url(monkeypatch):
    def unexpected(_url):
        pytest.fail("network must not be called")

    monkeypatch.setattr(adapters, "_read", unexpected)
    for params, approval in [({"url": adapters.WEB_URL}, None), ({"url": "https://example.org"}, "approved")]:
        with pytest.raises(PermissionError):
            adapters.web_read({"params": params, "approved_digest": approval})


def test_dish_respects_robots_and_marks_content_untrusted(monkeypatch):
    ctx = {"params": {"url": adapters.WEB_URL}, "approved_digest": "approved", "now": "test"}
    monkeypatch.setattr(adapters, "_read", lambda _url: b"User-agent: *\nDisallow: /")
    with pytest.raises(PermissionError, match="robots"):
        adapters.web_read(ctx)
    monkeypatch.setattr(
        adapters,
        "_read",
        lambda url: b"User-agent: *\nAllow: /" if url.endswith("robots.txt") else b"<p>Example</p>",
    )
    item = adapters.web_read(ctx)["artifact"]["items"][0]
    assert item["source"] == adapters.WEB_URL and item["unverified"] is True


def test_workbench_requires_exact_approval(monkeypatch):
    image = "sha256:" + "a" * 64
    monkeypatch.setenv("OFFICE_WORKBENCH_IMAGE", image)
    monkeypatch.setattr(adapters, "workbench_ready", lambda: True)

    def unexpected(*_args, **_kwargs):
        pytest.fail("no command may run")

    monkeypatch.setattr(adapters.subprocess, "run", unexpected)
    with pytest.raises(PermissionError):
        adapters.workbench_check({"params": {"image": image, "command": ["sh"]}, "approved_digest": "approved"})
    with pytest.raises(PermissionError):
        adapters.workbench_check({"params": {"image": image, "command": adapters.COMMAND}})


def test_workbench_uses_fixed_isolation_flags(monkeypatch):
    image = "sha256:" + "a" * 64
    monkeypatch.setenv("OFFICE_WORKBENCH_IMAGE", image)
    monkeypatch.setattr(adapters, "workbench_ready", lambda: True)

    def fake_run(argv, **kwargs):
        assert {"--network=none", "--read-only", "--cap-drop=ALL", "--pull=never"} <= set(argv)
        assert "--privileged" not in argv and "-v" not in argv
        assert kwargs["timeout"] == 15
        return SimpleNamespace(returncode=0, stdout="ClearGlass isolated execution verified\n", stderr="")

    monkeypatch.setattr(adapters.subprocess, "run", fake_run)
    result = adapters.workbench_check(
        {"params": {"image": image, "command": adapters.COMMAND}, "approved_digest": "approved"}
    )
    assert result["artifact"]["passed"] is True
    assert result["artifact"]["cancellation_verified"] is False


def test_studio_governed_probe_turns_healthy_only_after_execution(office, operator, monkeypatch):
    monkeypatch.setenv("OFFICE_STATIONS_PILOT", "1")
    monkeypatch.setenv("OFFICE_STUDIO_PROCEDURAL", "1")
    agent = office.agent("growth.content-writer")
    office.update_agent(agent.id, {"tools": [*agent.tools, "station.studio"]}, operator)
    set_status(office, operator, "powered", "Enable offline compute")
    configure(office, operator, "studio", "powered", "Enable original procedural images")
    assert capability_block(office, agent.id, "station.image_generate")
    grant(office, operator, "studio", agent.id, True, "Authorize original images")
    assert not next(s for s in inventory(office)["stations"] if s["id"] == "studio")["probe_verified"]
    result = office.perform(
        ActionRequest(agent_id=agent.id, action_type="station.image_generate", params={"palette": "blue"})
    )
    assert result.status == "completed"
    assert next(s for s in inventory(office)["stations"] if s["id"] == "studio")["probe_verified"]
    configure(office, operator, "studio", "offline", "Stop new image work")
    assert not next(s for s in inventory(office)["stations"] if s["id"] == "studio")["probe_verified"]


def test_new_actions_deny_when_pilot_disabled(office, monkeypatch):
    monkeypatch.delenv("OFFICE_STATIONS_PILOT", raising=False)
    assert capability_block(office, "growth.content-writer", "station.image_generate")
