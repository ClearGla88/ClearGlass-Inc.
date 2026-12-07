"""The audit runner records failures and keeps source excerpts out of triage output."""

from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess


SCRIPT = Path(__file__).resolve().parents[1] / "audit.sh"


def _fixture(tmp_path: Path, ruff_exit: int) -> tuple[subprocess.CompletedProcess, Path]:
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    (repo / "sample.py").write_text('eval("private-canary")\n')
    (repo / ".github" / "workflows").mkdir(parents=True)
    (repo / ".github" / "workflows" / "check.yml").write_text("name: fixture\n")
    subprocess.run(["git", "add", "sample.py", ".github/workflows/check.yml"], cwd=repo, check=True)

    tools = tmp_path / "bin"
    tools.mkdir()
    for name in ("git", "date", "mkdir", "mktemp", "tee", "sed", "sort", "uniq", "grep", "cat", "timeout"):
        binary = shutil.which(name)
        assert binary is not None, name
        (tools / name).symlink_to(binary)
    for name, result in (("ruff", ruff_exit), ("zizmor", 0)):
        tool = tools / name
        tool.write_text(f"#!/bin/sh\nexit {result}\n")
        tool.chmod(0o755)
    output = tmp_path / "evidence"
    result = subprocess.run(
        ["/usr/bin/bash", str(SCRIPT)], cwd=repo, capture_output=True, text=True, timeout=30,
        env={**os.environ, "PATH": str(tools), "AUDIT_OUT": str(output), "AUDIT_NETWORK": "0"},
    )
    return result, output


def test_missing_tools_are_reported_without_source_excerpts(tmp_path):
    result, output = _fixture(tmp_path, 0)
    summary = (output / "SUMMARY.txt").read_text()
    assert result.returncode == 0, result.stdout + result.stderr
    assert "pytest (pytest missing)" in summary and "ruff-gate" in summary
    assert (output.stat().st_mode & 0o777) == 0o700
    locations = (output / "dangerous-pattern-locations.txt").read_text()
    assert "sample.py:1" in locations and "private-canary" not in locations


def test_nonzero_tool_exit_is_not_reported_as_success(tmp_path):
    result, output = _fixture(tmp_path, 7)
    summary = (output / "SUMMARY.txt").read_text()
    assert result.returncode == 1
    assert "ruff rc=7" in summary and "ruff-gate rc=7" in summary
    assert (output / "ruff.rc").read_text().strip() == "7"
