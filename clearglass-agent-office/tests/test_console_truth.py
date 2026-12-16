"""Truth gates for the console: demo data is labelled as sample, and nothing is green without fresh evidence.

Each rule comes from docs/TRUTH_REMEDIATION.md (batch B1). The colour rules are checked on the source
because the console has no browser test in CI; the classifier itself is unit-tested in
apps/web/tests/evidence.test.mts.
"""

from __future__ import annotations

import json
import re

import office as cli
from tests.conftest import ROOT

WEB = ROOT / "apps" / "web"
DEMO_SNAPSHOT = WEB / "src" / "data" / "demo-snapshot.json"
OK_GREEN = re.compile(r"#34d399\b", re.IGNORECASE)


def test_committed_demo_snapshot_never_claims_to_be_live():
    assert json.loads(DEMO_SNAPSHOT.read_text())["source"] == "snapshot"


def test_export_snapshot_labels_the_file_as_a_snapshot(tmp_path):
    out = tmp_path / "snapshot.json"
    assert cli.main(["--db", str(tmp_path / "office.db"), "export-snapshot", "--out", str(out)]) == 0
    assert json.loads(out.read_text())["source"] == "snapshot"


def test_no_component_hard_codes_the_ok_green():
    """Green must come from var(--cg-ok), so the evidence scope in globals.css can withdraw it."""
    offenders = [
        f"{path.relative_to(WEB)}:{n}"
        for path in sorted((WEB / "src").rglob("*"))
        if path.suffix in {".ts", ".tsx", ".css"} and path.name != "globals.css"
        for n, line in enumerate(path.read_text().splitlines(), 1)
        if OK_GREEN.search(line)
    ]
    assert not offenders, f"hard-coded ok green bypasses the evidence scope: {offenders}"


def test_css_withdraws_the_ok_green_without_fresh_evidence():
    css = (WEB / "src" / "app" / "globals.css").read_text()
    rule = re.search(r"([^{}]*)\{\s*--cg-ok:\s*var\(--cg-unknown\);\s*\}", css)
    assert rule, "globals.css must remap --cg-ok to --cg-unknown for non-live evidence"
    selector = rule.group(1)
    assert '[data-evidence="sample"]' in selector
    assert '[data-evidence="stale"]' in selector


def test_layout_scopes_page_content_and_shows_snapshot_age_at_every_width():
    layout = (WEB / "src" / "app" / "layout.tsx").read_text()
    main = re.search(r"<main\b[^>]*>", layout)
    assert main and "data-evidence={" in main.group(0), "page content must carry the evidence state"
    as_of = [line for line in layout.splitlines() if "as of {" in line]
    assert as_of, "the header must show when the snapshot was taken"
    assert all(not re.search(r"\bhidden\b", line) for line in as_of), "snapshot age must not be hidden on phones"
