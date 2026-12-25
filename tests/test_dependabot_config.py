"""Dependabot watches directories that exist, and every one that has a lockfile.

The December 2026 reset and restore left .github/dependabot.yml listing the
old tree's directories (apps/, clearglass-commerce/, infra/ and others). The
update jobs for them failed, and the requirements files and package-lock.json
files that are in this tree, which security-drift.yml audits, were not watched.
"""

from __future__ import annotations

from pathlib import Path, PurePosixPath
import subprocess

import yaml

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / ".github" / "dependabot.yml"

# Files that make a directory a valid target for each ecosystem used here.
MANIFESTS = {
    "github-actions": (".github/workflows/*.yml", ".github/workflows/*.yaml"),
    "pip": ("requirements*.txt", "pyproject.toml"),
    "npm": ("package.json",),
    "terraform": ("*.tf",),
}


def _updates() -> list[dict]:
    return yaml.safe_load(CONFIG.read_text(encoding="utf-8"))["updates"]


def _directories(update: dict) -> list[str]:
    return update.get("directories") or [update["directory"]]


def _normalise(directory: str) -> str:
    directory = directory.strip("/")
    return "/" if directory in ("", ".") else f"/{directory}"


def _tracked_dirs(pattern: str) -> set[str]:
    out = subprocess.run(["git", "ls-files", "-z", pattern], cwd=ROOT, capture_output=True, check=True).stdout
    return {_normalise(str(PurePosixPath(path).parent)) for path in out.decode().split("\0") if path}


def test_every_listed_directory_exists_and_holds_a_manifest():
    missing = []
    for update in _updates():
        ecosystem = update["package-ecosystem"]
        for directory in _directories(update):
            folder = ROOT / directory.strip("/")
            if not any(any(folder.glob(pattern)) for pattern in MANIFESTS[ecosystem]):
                missing.append(f"{ecosystem} {directory}")
    assert not missing, f"Dependabot directories with nothing to update: {missing}"


def test_every_requirements_file_and_npm_lockfile_is_watched():
    watched = {
        (update["package-ecosystem"], _normalise(directory))
        for update in _updates()
        for directory in _directories(update)
    }
    expected = {("pip", d) for d in _tracked_dirs("*requirements*.txt")}
    expected |= {("npm", d) for d in _tracked_dirs("*package-lock.json")}
    assert expected <= watched, f"not watched by Dependabot: {sorted(expected - watched)}"
