"""The command line, driven in-process and once as a real module run."""

import io
import json
import os
import subprocess
import sys

from nexus_graph import __version__
from nexus_graph import ontology as o
from nexus_graph.cli import main

PKG_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def run(*argv):
    out, err = io.StringIO(), io.StringIO()
    code = main(list(argv), out=out, err=err)
    return code, out.getvalue(), err.getvalue()


def test_validate_the_sample(sample_path):
    code, out, _ = run("validate", sample_path)
    assert code == 0
    assert "21 objects, 0 errors, 0 warnings" in out


def test_validate_reports_errors_with_exit_1(tmp_path, make):
    bad = make.bundle(make.sdo("infrastructure", confidence=-5))
    path = tmp_path / "bad.json"
    path.write_text(json.dumps(bad), encoding="utf-8")
    code, out, _ = run("validate", str(path), "--json")
    assert code == 1
    report = json.loads(out)
    assert report["ok"] is False
    assert [f["rule"] for f in report["files"][0]["findings"]] == ["STIX-CONFIDENCE"]


def test_blast_radius_json(sample_path, sample, named):
    parser = named(sample, "Example telemetry parser")["id"]
    code, out, _ = run("blast-radius", "--bundle", sample_path, parser, "--json")
    assert code == 0
    data = json.loads(out)
    assert data["start"]["label"] == "Example telemetry parser"
    assert [(i["label"], i["depth"]) for i in data["impacted"]][-1] == ("Example client portal", 3)


def test_trace_text_shows_each_hop_and_the_weakest_link(sample_path):
    code, out, _ = run("trace", "--bundle", sample_path, o.sco_id("ipv4-addr", "203.0.113.50"))
    assert code == 0
    assert "EXAMPLE-SET-1" in out
    assert "weakest confidence 70" in out
    assert out.count("sources: ") == 4


def test_unknown_node_exits_1(sample_path):
    code, _, err = run("trace", "--bundle", sample_path, o.sco_id("ipv4-addr", "192.0.2.99"))
    assert code == 1
    assert "not a current object" in err


def test_refused_bundle_exits_1(tmp_path, make):
    edge = make.rel(make.sdo("intrusion-set"), "uses", make.sdo("infrastructure"))
    path = tmp_path / "dangling.json"
    path.write_text(json.dumps(make.bundle(edge)), encoding="utf-8")
    code, _, err = run("blast-radius", "--bundle", str(path), edge["source_ref"])
    assert code == 1
    assert "CG-UNRESOLVED-REF" in err


def test_sco_id():
    code, out, _ = run("sco-id", "autonomous-system", "64496")
    assert code == 0
    assert out.strip() == o.sco_id("autonomous-system", 64496)


def test_a_db_file_carries_the_graph_between_runs(tmp_path, sample_path, sample, named):
    db = str(tmp_path / "nexus.db")
    parser = named(sample, "Example telemetry parser")["id"]
    first = run("blast-radius", "--db", db, "--bundle", sample_path, parser, "--json")
    second = run("blast-radius", "--db", db, parser, "--json")
    assert first[0] == second[0] == 0
    assert json.loads(first[1]) == json.loads(second[1])


def test_module_entry_point():
    completed = subprocess.run([sys.executable, "-m", "nexus_graph", "--version"],
                               cwd=PKG_ROOT, capture_output=True, text=True, timeout=60,
                               check=False)
    assert completed.returncode == 0
    assert __version__ in completed.stdout
