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

from pathlib import Path

import pytest

yaml = pytest.importorskip("yaml")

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
