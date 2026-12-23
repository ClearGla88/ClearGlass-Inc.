"""Merge-queue contract for the active workflows.

Baseline CI's ``merge-gate`` job is the single check meant to be required by
branch protection or a ruleset. These tests keep that contract from drifting:

* Baseline CI listens for ``merge_group`` (otherwise a merge queue waits
  forever for a check that never reports).
* ``merge-gate`` needs every other Baseline CI job and runs with ``always()``,
  so a job added later cannot slip past the gate.
* No active workflow pairs ``merge_group`` with a ``paths`` filter, which
  GitHub ignores for that event.
* The Pages deploy never runs from a merge-queue ref.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"
BASELINE = WORKFLOWS / "baseline-ci.yml"


def _load(path: Path) -> dict:
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    # PyYAML (YAML 1.1) reads the bare key `on` as boolean True.
    if True in data and "on" not in data:
        data["on"] = data.pop(True)
    return data


def _triggers(data: dict) -> dict:
    on = data["on"]
    if isinstance(on, str):
        return {on: None}
    if isinstance(on, list):
        return {name: None for name in on}
    return on


def test_baseline_ci_listens_for_merge_queue():
    triggers = _triggers(_load(BASELINE))
    assert "merge_group" in triggers
    config = triggers["merge_group"] or {}
    assert config.get("types", ["checks_requested"]) == ["checks_requested"]


def test_merge_gate_needs_every_other_job():
    jobs = _load(BASELINE)["jobs"]
    gate = jobs["merge-gate"]
    others = set(jobs) - {"merge-gate"}
    assert set(gate["needs"]) == others, (
        "merge-gate must list every Baseline CI job in `needs`; "
        f"missing: {sorted(others - set(gate['needs']))}"
    )
    assert gate["if"] == "always()"
    assert gate["name"] == "Merge gate"


def test_merge_gate_reads_results_through_env_not_inline():
    gate = _load(BASELINE)["jobs"]["merge-gate"]
    (step,) = gate["steps"]
    assert step["env"]["NEEDS_JSON"] == "${{ toJSON(needs) }}"
    assert "${{" not in step["run"], "expressions belong in env, not the script"


@pytest.mark.parametrize("path", sorted(WORKFLOWS.glob("*.yml")), ids=lambda p: p.name)
def test_merge_group_never_paired_with_paths_filter(path: Path):
    triggers = _triggers(_load(path))
    if "merge_group" in triggers:
        config = triggers["merge_group"] or {}
        assert "paths" not in config and "paths-ignore" not in config


def test_pages_deploy_does_not_run_from_merge_queue():
    triggers = _triggers(_load(WORKFLOWS / "jekyll-gh-pages.yml"))
    assert "merge_group" not in triggers


EVENTS = ("pull_request", "push", "merge_group", "workflow_dispatch", "unknown")
GATE_JOBS = sorted(_load(BASELINE)["jobs"]["merge-gate"]["needs"])


def _run_merge_gate(event: str, results: dict[str, str]) -> subprocess.CompletedProcess:
    gate = _load(BASELINE)["jobs"]["merge-gate"]
    needs = {name: {"result": result} for name, result in results.items()}
    return subprocess.run(
        ["bash", "-e", "-c", gate["steps"][0]["run"]],
        env={**os.environ, "NEEDS_JSON": json.dumps(needs), "GITHUB_EVENT_NAME": event},
        capture_output=True, text=True, timeout=10,
    )


@pytest.mark.parametrize("event", EVENTS)
def test_merge_gate_all_success(event):
    result = _run_merge_gate(event, dict.fromkeys(GATE_JOBS, "success"))
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.parametrize("event", EVENTS)
@pytest.mark.parametrize("job", GATE_JOBS)
@pytest.mark.parametrize("status", ("skipped", "failure", "cancelled"))
def test_merge_gate_rejects_unexpected_results(event, job, status):
    results = dict.fromkeys(GATE_JOBS, "success")
    results[job] = status
    expected_skip = (
        job == "dependency-review" and status == "skipped"
        and event in ("push", "merge_group", "workflow_dispatch")
    )
    result = _run_merge_gate(event, results)
    assert result.returncode == (0 if expected_skip else 1), result.stdout + result.stderr


def test_merge_gate_rejects_all_skipped():
    result = _run_merge_gate("push", dict.fromkeys(GATE_JOBS, "skipped"))
    assert result.returncode == 1, result.stdout + result.stderr


def test_missing_yaml_fails_collection_instead_of_skipping():
    script = """
import importlib.abc
import sys
import pytest

class MissingYaml(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname == "yaml" or fullname.startswith("yaml."):
            raise ModuleNotFoundError("No module named 'yaml'", name=fullname)
        return None

sys.meta_path.insert(0, MissingYaml())
sys.exit(pytest.main(["-q", "--collect-only", "-p", "no:cacheprovider", "tests/test_merge_gate.py"]))
"""
    result = subprocess.run(
        [sys.executable, "-c", script], cwd=ROOT, capture_output=True, text=True, timeout=30,
        env={**os.environ, "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1", "PYTHONDONTWRITEBYTECODE": "1"},
    )
    assert result.returncode == 2, result.stdout + result.stderr
    assert "No module named 'yaml'" in result.stdout + result.stderr
