"""Independent checkpoint witness through the real CLI and a real subprocess transport (integration).

Scope of what these tests show, stated plainly:

* Protocol and detection: with an intact witness store, rollback, truncation
  and rewriting of witnessed history are detected, including the full
  rollback that local 'verify' cannot see. The witness here runs as the same
  user, so these tests show the protocol, not independence (MOCK-level).
* Operating-system separation: when the witness store belongs to another
  account, the monitoring user cannot read, change or delete it (root-only
  test below). An end-to-end deployment over SSH or sudo to another account
  or machine is NOT tested here.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from clearshield_core import audit, cli, witness
from clearshield_core.state import load_state, save_state
from cs_testlib import set_config

PKG_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SCRIPT = os.path.join(PKG_ROOT, "clearshield.py")


@pytest.fixture
def witnessed(state_dir, tmp_path, run):
    store = str(tmp_path / "witness-store")
    code, _, err = run("witness", "init", "--store", store)
    assert code == 0, err
    watched = tmp_path / "watched.conf"
    watched.write_text("setting = 1\n")
    code, _, err = run("init", "--watch", str(watched))
    assert code == 0, err
    command = [sys.executable, SCRIPT, "witness", "receive", "--store", store, "--bind-host", "lab-1"]
    set_config(state_dir, listeners={"enabled": False}, auth={"enabled": False},
               checkpoint={"witness": {"enabled": True, "command": command, "host_label": "lab-1"}})
    code, _, err = run("baseline")
    assert code == 0, err
    return SimpleNamespace(state_dir=state_dir, store=store, watched=str(watched),
                           key=os.path.join(store, "keys", "hmac.key"), tmp=tmp_path)


def host_state(ctx) -> dict:
    with open(os.path.join(ctx.state_dir, "state.json")) as fh:
        return json.load(fh)["data"]


def export(run, ctx) -> str:
    out = str(ctx.tmp / "export.json")
    code, _, err = run("witness", "export", "--store", ctx.store, "--stream", host_state(ctx)["witness"]["stream"],
                       "--output", out)
    assert code == 0, err
    return out


def scan(run) -> tuple[int, dict]:
    code, out, _ = run("scan", "--json")
    return code, json.loads(out)


def anchoring_kinds(report) -> list[tuple[str, str]]:
    return [(f["kind"], f["severity"]) for f in report["findings"] if f["layer"] == "anchoring"]


# ------------------------------------------------------------------ normal operation

def test_each_scan_is_witnessed_and_later_records_are_labelled_unanchored(witnessed, run):
    code, report = scan(run)
    assert code == 0 and report["layers"]["anchoring"]["status"] == "witnessed"
    last = host_state(witnessed)["witness"]["last_witnessed"]
    code, out, _ = run("verify", "--witness-export", export(run, witnessed), "--witness-key", witnessed.key)
    assert code == 0
    assert "witness export authentication    ok" in out.replace("  ", "  ")
    assert f"anchored through segment 1 seq {last['seq']}; the 1 newer record(s) are NOT independently anchored" \
        in out


def test_scan_output_says_exactly_what_left_the_host(witnessed, run):
    code, out, _ = run("scan")
    assert "sent one checkpoint statement" in out and "uploaded nothing" not in out


def test_without_a_witness_verify_says_nothing_is_independently_anchored(initialized, run):
    code, out, _ = run("verify")
    assert code == 0 and "independent anchoring" in out and "WARN" in out
    assert "no witness is configured" in out
    code, report = scan(run)
    assert report["layers"]["anchoring"]["status"] == "not_configured" and anchoring_kinds(report) == []


def test_checkpoint_submit_without_a_witness_is_refused(initialized, run):
    code, _, err = run("checkpoint", "--submit")
    assert code == 2 and "no witness is configured" in err


def test_statement_sent_holds_only_chain_metadata(witnessed, run):
    code, out, _ = run("checkpoint", "--submit", "--json")
    body = json.loads(out)
    assert code == 0 and body["receipt"]["status"] == "accepted"
    assert set(body["statement"]) == witness.STATEMENT_FIELDS
    assert witnessed.watched not in out and "setting" not in out


def test_duplicate_submission_is_idempotent(witnessed):
    head = {"segment": 1, "seq": 9, "tag": "ab" * 32, "kid": "cd" * 8}
    raw = audit.canonical(witness.make_statement("0f" * 16, head, "lab-1", "2026-11-30T12:00:00+00:00"))
    first, code1 = witness.receive(witnessed.store, raw)
    size = os.path.getsize(witness.store_log(witnessed.store))
    again, code2 = witness.receive(witnessed.store, raw)
    assert (code1, code2) == (0, 0) and (first["status"], again["status"]) == ("accepted", "duplicate")
    assert again["witness_seq"] == first["witness_seq"] and again["received_at"] == first["received_at"]
    assert os.path.getsize(witness.store_log(witnessed.store)) == size  # nothing new recorded
    key = audit.load_keyring(witnessed.store).active
    assert witness.receipt_authentic(first, key) and witness.receipt_authentic(again, key)


# ------------------------------------------------------------------ attacks the witness exposes

def test_full_rollback_passes_local_verify_but_fails_against_the_witness(witnessed, run):
    scan(run)
    snapshot = str(witnessed.tmp / "snapshot")
    shutil.copytree(witnessed.state_dir, snapshot)
    with open(witnessed.watched, "a") as fh:
        fh.write("backdoor = 1\n")
    code, _ = scan(run)
    assert code == 1  # the change was recorded, and witnessed
    shutil.rmtree(witnessed.state_dir)
    shutil.copytree(snapshot, witnessed.state_dir)  # attacker restores log, state and key together
    assert run("verify", "--all")[0] == 0  # local evidence alone cannot see it
    code, out, _ = run("verify", "--witness-export", export(run, witnessed), "--witness-key", witnessed.key)
    assert code == 3 and "truncated or rolled back" in out
    assert "before the newest witnessed head" in out


def restore(ctx, snapshot):
    shutil.rmtree(ctx.state_dir)
    shutil.copytree(snapshot, ctx.state_dir)


def test_after_a_rollback_the_next_scan_is_refused_by_the_witness(witnessed, run):
    scan(run)
    snapshot = str(witnessed.tmp / "snapshot")
    shutil.copytree(witnessed.state_dir, snapshot)
    for _ in range(3):
        scan(run)
    restore(witnessed, snapshot)
    code, report = scan(run)
    assert code == 1 and ("witness_rejected_checkpoint", "high") in anchoring_kinds(report)
    assert report["layers"]["anchoring"]["status"] == "rejected"
    code, out, _ = run("verify", "--witness-export", export(run, witnessed))
    assert code == 3 and "older_than_latest" in out


def test_a_rollback_to_before_the_first_submission_cannot_start_a_fresh_stream(witnessed, run):
    snapshot = str(witnessed.tmp / "snapshot")
    shutil.copytree(witnessed.state_dir, snapshot)  # no stream id exists yet in this copy
    scan(run)
    restore(witnessed, snapshot)
    code, report = scan(run)  # the host invents a new stream id; the channel is bound to the old one
    assert code == 1 and ("witness_rejected_checkpoint", "high") in anchoring_kinds(report)
    assert host_state(witnessed)["witness"]["last_receipt"]["reason"] == "stream_changed"


def test_without_channel_binding_a_restarted_stream_is_exposed_by_the_export(witnessed, run):
    unbound = [sys.executable, SCRIPT, "witness", "receive", "--store", witnessed.store]
    set_config(witnessed.state_dir, checkpoint={"witness": {"command": unbound}})
    run("baseline", "--replace", "--yes")
    snapshot = str(witnessed.tmp / "snapshot")
    shutil.copytree(witnessed.state_dir, snapshot)
    scan(run)
    old_stream = host_state(witnessed)["witness"]["stream"]
    restore(witnessed, snapshot)
    code, report = scan(run)
    assert report["layers"]["anchoring"]["status"] == "witnessed"  # accepted: nothing binds the channel
    assert host_state(witnessed)["witness"]["stream"] != old_stream
    code, out, _ = run("verify", "--witness-export", export(run, witnessed))
    assert code == 3 and "other stream(s) under the same host label" in out


def test_an_operator_unbind_allows_a_new_stream_and_is_recorded(witnessed, run):
    snapshot = str(witnessed.tmp / "snapshot")
    shutil.copytree(witnessed.state_dir, snapshot)
    scan(run)
    restore(witnessed, snapshot)  # stands in for a legitimate reinstall
    code, out, _ = run("witness", "unbind", "--store", witnessed.store, "--host", "lab-1")
    assert code == 0 and "released" in out
    code, report = scan(run)
    assert code == 0 and report["layers"]["anchoring"]["status"] == "witnessed"
    code, out, _ = run("verify", "--witness-export", export(run, witnessed))
    assert code == 0 and "retired by the witness operator" in out


def test_a_statement_under_another_host_label_is_refused(witnessed, run):
    set_config(witnessed.state_dir, checkpoint={"witness": {"host_label": "someone-else"}})
    run("baseline", "--replace", "--yes")
    code, out, _ = run("checkpoint", "--submit", "--json")
    assert code == 3 and json.loads(out)["receipt"]["reason"] == "host_mismatch"


def test_conflicting_head_is_refused_and_kept_as_evidence(witnessed):
    head = {"segment": 1, "seq": 9, "tag": "ab" * 32, "kid": "cd" * 8}
    first = audit.canonical(witness.make_statement("0f" * 16, head, "lab-1", "2026-11-30T12:00:00+00:00"))
    other = audit.canonical(witness.make_statement("0f" * 16, {**head, "tag": "ef" * 32}, "lab-1",
                                                   "2026-11-30T12:00:00+00:00"))
    assert witness.receive(witnessed.store, first)[0]["status"] == "accepted"
    receipt, code = witness.receive(witnessed.store, other)
    assert code == 3 and receipt["reason"] == "conflicting_head"
    data = witness.export(witnessed.store, "0f" * 16)
    assert [r["reason"] for r in data["rejections"]] == ["conflicting_head"]
    assert [c["tag"] for c in data["checkpoints"]] == ["ab" * 32]  # the first head stands


def rewrite_with_key(state_dir: str, seq: int) -> None:
    """What someone holding the monitoring user's key can do: edit a record, re-chain, re-sign state."""
    keyring = audit.load_keyring(state_dir)
    path = audit.log_path(state_dir)
    with open(path, "rb") as fh:
        records = [json.loads(line) for line in fh.read().splitlines()]
    prev = None
    for rec in records:
        if rec["seq"] >= seq:
            if rec["seq"] == seq:
                rec["data"] = {**rec["data"], "forged": True}
            else:
                rec["prev"] = prev
            body = {k: v for k, v in rec.items() if k != "tag"}
            rec["tag"] = audit.compute_tag(keyring.active, body)
        prev = rec["tag"]
    with open(path, "wb") as fh:
        fh.write(b"".join(audit.canonical(r) + b"\n" for r in records))
    data = load_state(state_dir, keyring)
    data["audit_head"] = audit.head_of(records[-1], data["audit_head"]["segment"])
    save_state(state_dir, keyring, data)


def test_history_rewritten_with_the_key_is_caught_by_the_witness(witnessed, run):
    scan(run)
    witnessed_seq = host_state(witnessed)["witness"]["last_witnessed"]["seq"]
    rewrite_with_key(witnessed.state_dir, witnessed_seq - 2)
    assert run("verify", "--all")[0] == 0  # internally consistent forgery
    code, out, _ = run("verify", "--witness-export", export(run, witnessed), "--witness-key", witnessed.key)
    assert code == 3 and "history was rewritten" in out


def test_a_modified_export_fails_authentication(witnessed, run):
    scan(run)
    path = export(run, witnessed)
    data = json.loads(open(path).read())
    data["checkpoints"] = data["checkpoints"][:-1]  # hide the newest witnessed head
    with open(path, "w") as fh:
        json.dump(data, fh)
    code, out, _ = run("verify", "--witness-export", path, "--witness-key", witnessed.key)
    assert code == 3 and "tag mismatch" in out
    code, out, _ = run("verify", "--witness-export", path)
    assert "not checked (no --witness-key)" in out


def test_an_export_for_another_stream_is_refused(witnessed, run):
    scan(run)
    path = export(run, witnessed)
    data = json.loads(open(path).read())
    data["stream"] = "1f" * 16
    with open(path, "w") as fh:
        json.dump(data, fh)
    code, out, _ = run("verify", "--witness-export", path)
    assert code == 3 and "export is for stream" in out


# ------------------------------------------------------------------ outages and freshness

def test_unreachable_witness_is_reported_and_the_next_success_covers_the_gap(witnessed, run, monkeypatch):
    monkeypatch.setattr(cli, "WITNESS_TRANSPORT", lambda *a: (255, b"", "ssh: connect to host: Connection refused"))
    code, report = scan(run)
    assert code == 1 and anchoring_kinds(report) == [("witness_submission_failed", "medium")]
    assert host_state(witnessed)["witness"]["pending"] is not None
    monkeypatch.setattr(cli, "WITNESS_TRANSPORT", witness.run_transport)
    code, report = scan(run)
    assert code == 0 and report["layers"]["anchoring"]["status"] == "witnessed"
    ws = host_state(witnessed)["witness"]
    assert ws["pending"] is None and ws["consecutive_failures"] == 0
    code, out, _ = run("verify", "--witness-export", export(run, witnessed))
    assert code == 0


def test_witness_timeout_is_bounded_and_reported(witnessed, run, monkeypatch):
    def hang(argv, payload, timeout, limit):
        raise subprocess.TimeoutExpired(argv, timeout)

    monkeypatch.setattr(cli, "WITNESS_TRANSPORT", hang)
    code, report = scan(run)
    failed = [f for f in report["findings"] if f["kind"] == "witness_submission_failed"][0]
    assert "timed out" in failed["detail"]["error"]


def test_stale_anchoring_is_reported_by_host_clock(witnessed, run, monkeypatch):
    scan(run)
    monkeypatch.setattr(cli, "WITNESS_TRANSPORT", lambda *a: (1, b"", "unreachable"))
    later = datetime.now(timezone.utc) + timedelta(days=2)
    monkeypatch.setattr(cli, "_now", lambda: later)
    code, report = scan(run)
    assert ("witness_stale", "medium") in anchoring_kinds(report)


def test_interrupted_append_on_the_witness_fails_closed(witnessed, run):
    scan(run)
    with open(witness.store_log(witnessed.store), "ab") as fh:
        fh.write(b'{"v":1,"seq":')
    code, report = scan(run)
    failed = [f for f in report["findings"] if f["kind"] == "witness_submission_failed"]
    assert failed and "without a receipt" in failed[0]["detail"]["error"]
    assert run("witness", "verify", "--store", witnessed.store)[0] == 3


def test_tampering_inside_the_witness_log_is_found_by_witness_verify_and_export(witnessed, run):
    scan(run)
    scan(run)
    path = witness.store_log(witnessed.store)
    with open(path, "rb") as fh:
        lines = fh.read().splitlines()
    lines[2] = lines[2].replace(b'"lab-1"', b'"lab-2"')
    with open(path, "wb") as fh:
        fh.write(b"\n".join(lines) + b"\n")
    assert run("witness", "verify", "--store", witnessed.store)[0] == 3
    code, _, err = run("witness", "export", "--store", witnessed.store,
                       "--stream", host_state(witnessed)["witness"]["stream"])
    assert code == 3 and "witness log failed verification" in err


def test_malformed_statement_is_refused_and_recorded(witnessed):
    receipt, code = witness.receive(witnessed.store, b"\x00garbage")
    assert code == 3 and receipt["status"] == "rejected" and receipt["reason"].startswith("malformed")
    store = witness.WitnessStore(witnessed.store)
    with store as w:
        kinds = [r["type"] for r in w.records()]
    assert kinds[-1] == "statement_rejected"


# ------------------------------------------------------------------ operating-system separation

@pytest.mark.skipif(os.geteuid() != 0 or not shutil.which("setpriv"),
                    reason="needs root and setpriv to create two unprivileged accounts")
def test_the_monitoring_user_cannot_touch_a_witness_store_owned_by_another_account():
    base = tempfile.mkdtemp(prefix="cs-witness-sep-")
    try:
        os.chmod(base, 0o711)
        home = os.path.join(base, "witness-home")
        os.mkdir(home, 0o700)
        os.chown(home, 65533, 65533)
        store = os.path.join(home, "store")
        as_witness = ["setpriv", "--reuid=65533", "--regid=65533", "--clear-groups"]
        as_monitor = ["setpriv", "--reuid=65534", "--regid=65534", "--clear-groups"]
        env = {"PATH": "/usr/bin:/bin", "HOME": base}
        made = subprocess.run(as_witness + [sys.executable, SCRIPT, "witness", "init", "--store", store],
                              capture_output=True, text=True, env=env)
        assert made.returncode == 0, made.stderr
        probe = ("import os, sys\n"
                 "store = sys.argv[1]\n"
                 "results = []\n"
                 "for action in ('append', 'delete', 'list'):\n"
                 "    try:\n"
                 "        if action == 'append':\n"
                 "            open(os.path.join(store, 'audit.jsonl'), 'ab').write(b'x')\n"
                 "        elif action == 'delete':\n"
                 "            os.unlink(os.path.join(store, 'audit.jsonl'))\n"
                 "        else:\n"
                 "            os.listdir(store)\n"
                 "        results.append(action + ':allowed')\n"
                 "    except PermissionError:\n"
                 "        results.append(action + ':denied')\n"
                 "print(' '.join(results))\n")
        tried = subprocess.run(as_monitor + [sys.executable, "-c", probe, store], capture_output=True, text=True,
                               env=env)
        assert tried.stdout.split() == ["append:denied", "delete:denied", "list:denied"], tried.stderr
        direct = subprocess.run(as_monitor + [sys.executable, SCRIPT, "witness", "receive", "--store", store],
                                input="{}", capture_output=True, text=True, env=env)
        assert direct.returncode != 0 and not direct.stdout  # the store is not this user's to write
        verified = subprocess.run(as_witness + [sys.executable, SCRIPT, "witness", "verify", "--store", store],
                                  capture_output=True, text=True, env=env)
        assert verified.returncode == 0, verified.stdout + verified.stderr
    finally:
        shutil.rmtree(base, ignore_errors=True)
