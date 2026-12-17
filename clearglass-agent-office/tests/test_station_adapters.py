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


def test_dish_respects_robots_and_marks_content_untrusted(monkeypatch, office):
    ctx = {"params": {"url": adapters.WEB_URL}, "approved_digest": "approved", "office": office}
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
    monkeypatch.setattr(adapters.shutil, "which", lambda _: "/usr/bin/docker")

    def unexpected(*_args, **_kwargs):
        pytest.fail("no command may run")

    monkeypatch.setattr(adapters.subprocess, "run", unexpected)
    with pytest.raises(PermissionError):
        adapters.workbench_check({"params": {"image": image, "command": ["sh"]}, "approved_digest": "approved"})
    with pytest.raises(PermissionError):
        adapters.workbench_check({"params": adapters.workbench_parameters()})


def test_workbench_uses_fixed_isolation_flags(monkeypatch):
    image = "sha256:" + "a" * 64
    monkeypatch.setenv("OFFICE_WORKBENCH_IMAGE", image)
    monkeypatch.setattr(adapters, "workbench_ready", lambda: True)
    monkeypatch.setattr(adapters.shutil, "which", lambda _: "/usr/bin/docker")
    names = []

    def fake_run(argv, **kwargs):
        if argv[1] == "create":
            assert {"--network=none", "--read-only", "--cap-drop=ALL", "--pull=never", "--workdir=/"} <= set(argv)
            assert "--privileged" not in argv and "-v" not in argv
            names.append(next(x.split("=", 1)[1] for x in argv if x.startswith("--name=")))
            assert kwargs["timeout"] == 5
        else:
            assert argv == ["/usr/bin/docker", "rm", "-f", names[0]]
            assert kwargs["timeout"] == 2
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    def fake_popen(argv, **_kwargs):
        assert argv == ["/usr/bin/docker", "start", "-a", names[0]]
        return SimpleNamespace(
            returncode=0, communicate=lambda **_: ("ClearGlass isolated execution verified\n", ""), poll=lambda: 0
        )

    monkeypatch.setattr(adapters.subprocess, "run", fake_run)
    monkeypatch.setattr(adapters.subprocess, "Popen", fake_popen)
    result = adapters.workbench_check({"params": adapters.workbench_parameters(), "approved_digest": "approved"})
    assert result["artifact"]["passed"] is True
    assert result["artifact"]["cleanup_confirmed"] is True
    assert result["artifact"]["cancellation_verified"] is False


def test_workbench_stop_requests_container_cleanup(monkeypatch):
    monkeypatch.setenv("OFFICE_WORKBENCH_IMAGE", "sha256:" + "a" * 64)
    monkeypatch.setattr(adapters, "workbench_ready", lambda: True)
    monkeypatch.setattr(adapters.shutil, "which", lambda _: "/usr/bin/docker")
    requests = []
    checks = iter([None, None, None, "workbench: station is not powered"])
    monkeypatch.setattr(adapters, "_workbench_stop_reason", lambda _: next(checks))

    def fake_run(argv, **_kwargs):
        requests.append(argv)
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    class Process:
        returncode = None

        def communicate(self, **_kwargs):
            if self.returncode is None:
                raise adapters.subprocess.TimeoutExpired("docker start", 0.1)
            return "", ""

        def poll(self):
            return self.returncode

        def kill(self):
            self.returncode = -9

    events = []
    office = SimpleNamespace(log=lambda *args: events.append(args))
    monkeypatch.setattr(adapters.subprocess, "run", fake_run)
    monkeypatch.setattr(adapters.subprocess, "Popen", lambda *_args, **_kwargs: Process())
    with pytest.raises(RuntimeError, match="station is not powered"):
        adapters.workbench_check(
            {"params": adapters.workbench_parameters(), "approved_digest": "approved", "office": office}
        )
    container = next(x.split("=", 1)[1] for x in requests[0] if x.startswith("--name="))
    assert requests[-1] == ["/usr/bin/docker", "rm", "-f", container]
    assert events[-1][4]["cleanup_confirmed"] is True
    assert events[-1][4]["stop_reason"] == "workbench: station is not powered"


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


def test_dish_reviewed_domains_cache_and_url_audit(monkeypatch, office):
    monkeypatch.setenv("OFFICE_DISH_ALLOWED_DOMAINS", "example.org")
    monkeypatch.setenv("OFFICE_DISH_TERMS_DOMAINS", "example.org")
    urls = []

    def read(url):
        urls.append(url)
        return b"User-agent: *\nAllow: /" if url.endswith("robots.txt") else b"<p>Example</p>"

    monkeypatch.setattr(adapters, "_read", read)
    ctx = {
        "params": {"url": "https://example.org/about", "allow_cache": True},
        "approved_digest": "approved",
        "office": office,
    }
    assert adapters.web_read(ctx)["artifact"]["items"][0]["source"] == "https://example.org/about"
    assert urls == ["https://example.org/robots.txt", "https://example.org/about"]
    assert office.audit.count("station.dish.fetch_succeeded") == 2
    assert adapters.web_read(ctx)["artifact"]["items"][0]["cached"] is True
    assert urls == ["https://example.org/robots.txt", "https://example.org/about"]
    assert office.audit.count("station.dish.cache_hit") == 1
    monkeypatch.setenv("OFFICE_DISH_DENIED_DOMAINS", "example.org")
    with pytest.raises(PermissionError, match="denied"):
        adapters.web_read(ctx)


def test_dish_dns_rejects_nonpublic_addresses(monkeypatch):
    from agent_core import station_web

    monkeypatch.setattr(
        station_web.socket, "getaddrinfo", lambda *_args, **_kwargs: [(2, 1, 6, "", ("127.0.0.1", 443))]
    )
    with pytest.raises(PermissionError, match="non-public"):
        station_web.public_addresses("example.org")


def test_dish_denies_fetch_without_station_grant(office, operator, monkeypatch):
    monkeypatch.setenv("OFFICE_STATIONS_PILOT", "1")
    monkeypatch.setenv("OFFICE_DISH_PUBLIC_READ", "1")
    set_status(office, operator, "powered", "Enable offline compute")
    configure(office, operator, "dish", "powered", "Enable reviewed web reading")
    monkeypatch.setattr(adapters, "_read", lambda _url: pytest.fail("network before station grant"))
    result = office.perform(
        ActionRequest(
            agent_id="revenue.lead-research", action_type="station.web_read", params={"url": adapters.WEB_URL}
        )
    )
    assert result.status == "denied"
    assert "no station grant" in result.error


def test_studio_blocks_flagged_prompt_and_audits_image_provenance(office, operator, monkeypatch):
    monkeypatch.setenv("OFFICE_STATIONS_PILOT", "1")
    monkeypatch.setenv("OFFICE_STUDIO_PROCEDURAL", "1")
    monkeypatch.setenv("OFFICE_STUDIO_BANNED_TERMS", "brand-x")
    agent = office.agent("growth.content-writer")
    office.update_agent(agent.id, {"tools": [*agent.tools, "station.studio"]}, operator)
    set_status(office, operator, "powered", "Enable offline compute")
    configure(office, operator, "studio", "powered", "Enable original images")
    grant(office, operator, "studio", agent.id, True, "Authorize Studio tools")
    flagged = office.perform(
        ActionRequest(
            agent_id=agent.id, action_type="station.image_generate", params={"palette": "blue", "prompt": "Brand-X"}
        )
    )
    assert flagged.status == "failed"
    assert office.audit.count("station.studio.ip_denied") == 1
    assert office.audit.count("station.studio.generated") == 0
    safe = office.perform(
        ActionRequest(agent_id=agent.id, action_type="station.image_generate", params={"palette": "blue"})
    )
    assert safe.status == "completed", safe.error
    artifact = safe.output["artifact"]
    assert artifact["prompt"] and artifact["model"] and artifact["license"]
    assert artifact["listing_eligible"] is False and artifact["reverse_image_check"] == "not performed"
    assert office.audit.count("station.studio.generated") == 1


def test_studio_png_structure_analysis_and_corruption_rejection():
    artifact = adapters.studio_generate({"params": {"palette": "blue"}})["artifact"]
    output = adapters.studio_analyze({"params": {"image_base64": artifact["base64"]}})["artifact"]
    assert output["width"] == 128 and output["height"] == 128
    assert output["sha256"] == artifact["sha256"] and output["listing_eligible"] is False
    corrupt = bytearray(base64.b64decode(artifact["base64"]))
    corrupt[20] ^= 1
    with pytest.raises(PermissionError, match="checksum"):
        adapters.studio_analyze({"params": {"image_base64": base64.b64encode(corrupt).decode("ascii")}})
