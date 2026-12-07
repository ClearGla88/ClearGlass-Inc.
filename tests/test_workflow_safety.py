"""Fail-closed contracts for the active workflow security gates."""

from __future__ import annotations

from pathlib import Path
import re

import pytest
import yaml

WORKFLOWS = Path(__file__).resolve().parents[1] / ".github" / "workflows"


def _workflow(name: str) -> dict:
    return yaml.safe_load((WORKFLOWS / name).read_text(encoding="utf-8"))


@pytest.mark.parametrize("path", sorted(WORKFLOWS.glob("*.yml")), ids=lambda path: path.name)
def test_service_images_use_immutable_digests(path: Path):
    workflow = yaml.safe_load(path.read_text(encoding="utf-8"))
    for job in workflow["jobs"].values():
        for service in job.get("services", {}).values():
            assert re.fullmatch(r"[^@\s]+@sha256:[0-9a-f]{64}", service["image"])


def test_browser_audit_has_concurrency_and_documented_checkout_version():
    path = WORKFLOWS / "aegis-browser.yml"
    assert _workflow(path.name)["concurrency"]["cancel-in-progress"] is True
    assert re.search(r"uses:\s+actions/checkout@[0-9a-f]{40}\s+#\s+v[0-9.]+", path.read_text())


def test_network_audit_security_checks_cannot_silently_skip():
    steps = _workflow("netaudit-ci.yml")["jobs"]["windows-ps7"]["steps"]
    installer = next(step["run"] for step in steps if step.get("name") == "Install pinned analyzer")
    analyzer = next(step["run"] for step in steps if step.get("name", "").startswith("PSScriptAnalyzer"))
    redaction = next(step["run"] for step in steps if step.get("name", "").startswith("Redacted run"))
    assert re.search(r"'[0-9a-f]{64}'", installer)
    assert installer.index("Get-FileHash") < installer.index("Expand-Archive")
    assert "--max-filesize" in installer
    assert "Import-Module" in analyzer and "-ErrorAction Stop" in analyzer
    assert "skipped" not in analyzer.lower()
    assert re.search(r"if\s*\(-not\s+\$ip\)\s*\{\s*throw\b", redaction)
    assert "-ErrorAction Stop" in redaction
