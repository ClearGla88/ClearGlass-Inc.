"""Witness protocol: statement validation, receipts, exports, transport bounds (unit)."""

from __future__ import annotations

import json
import subprocess
import sys
import time

import pytest

from clearshield_core import audit, witness

HEAD = {"segment": 2, "seq": 41, "tag": "ab" * 32, "kid": "cd" * 8}
STREAM = "0f" * 16


def statement(**over):
    s = witness.make_statement(STREAM, HEAD, "lab-1", "2026-11-30T12:00:00+00:00")
    s.update(over)
    return s


def test_statement_carries_chain_metadata_only():
    s = statement()
    assert set(s) == witness.STATEMENT_FIELDS
    assert witness.validate_statement(s) is s


@pytest.mark.parametrize("change", [
    {"stream": "0F" * 16}, {"stream": "0f" * 15}, {"tag": "ab" * 31}, {"kid": "zz" * 8},
    {"seq": True}, {"seq": -1}, {"segment": 0}, {"segment": "2"}, {"record_v": 0},
    {"host": "x" * 65}, {"host": "bad label"}, {"issued_at": "yesterday"},
    {"clearshield_statement": 2}, {"extra": 1},
])
def test_malformed_statements_are_rejected(change):
    with pytest.raises(witness.StatementError):
        witness.validate_statement(statement(**change))


def test_missing_field_is_rejected():
    s = statement()
    del s["kid"]
    with pytest.raises(witness.StatementError):
        witness.validate_statement(s)


def test_oversized_and_non_json_statements_are_rejected():
    with pytest.raises(witness.StatementError):
        witness.parse_statement(b" " * (witness.MAX_STATEMENT_BYTES + 1))
    with pytest.raises(witness.StatementError):
        witness.parse_statement(b"{not json")


def receipt_for(s, **over):
    r = {"clearshield_receipt": 1, "witness": "aa" * 8, "witness_kid": "bb" * 8, "status": "accepted",
         "reason": None, "stream": s["stream"], "segment": s["segment"], "seq": s["seq"], "tag": s["tag"],
         "statement_sha256": witness.statement_digest(s), "witness_seq": 7,
         "received_at": "2026-11-30T12:00:01+00:00"}
    r.update(over)
    r["receipt_tag"] = audit.compute_tag(b"k" * 32, {k: v for k, v in r.items() if k != "receipt_tag"})
    return r


def test_receipt_must_answer_the_statement_that_was_sent():
    s = statement()
    good = receipt_for(s)
    assert witness.parse_receipt(json.dumps(good).encode(), s)["status"] == "accepted"
    for field, value in (("seq", 40), ("tag", "ee" * 32), ("stream", "1f" * 16)):
        with pytest.raises(witness.StatementError):
            witness.parse_receipt(json.dumps(receipt_for(s, **{field: value})).encode(), s)
    with pytest.raises(witness.StatementError):
        witness.parse_receipt(json.dumps(receipt_for(s, status="ok")).encode(), s)


def test_receipt_and_export_tags_need_the_witness_key():
    s = statement()
    r = receipt_for(s)
    assert witness.receipt_authentic(r, b"k" * 32)
    assert not witness.receipt_authentic(r, b"j" * 32)
    assert not witness.receipt_authentic({**r, "witness_seq": 8}, b"k" * 32)


def test_transport_enforces_its_deadline():
    started = time.monotonic()
    with pytest.raises(subprocess.TimeoutExpired):
        witness.run_transport([sys.executable, "-c", "import time; time.sleep(30)"], b"{}", 1, 1024)
    assert time.monotonic() - started < 10


def test_transport_passes_the_statement_on_stdin_and_a_minimal_environment(monkeypatch):
    monkeypatch.setenv("CLEARSHIELD_SECRET_PROBE", "should-not-leak")
    code, out, _ = witness.run_transport(
        [sys.executable, "-c", "import os, sys; sys.stdout.write(sys.stdin.read() + '|' + "
                               "','.join(sorted(os.environ)))"], b"hello", 10, 4096)
    payload, names = out.decode().split("|")
    assert code == 0 and payload == "hello"
    assert "CLEARSHIELD_SECRET_PROBE" not in names and set(names.split(",")) <= {"PATH", "LC_ALL", "HOME", "LC_CTYPE"}


def test_submit_reports_transport_failures_as_errors_not_receipts():
    s = statement()
    receipt, error = witness.submit(s, ["/nonexistent/witness"], 5)
    assert receipt is None and "could not run" in error
    receipt, error = witness.submit(s, ["/x"], 5, lambda *a: (1, b"", "connection refused"))
    assert receipt is None and "without a receipt" in error and "connection refused" in error
    receipt, error = witness.submit(s, ["/x"], 5, lambda *a: (0, b"garbage", ""))
    assert receipt is None and "not a valid receipt" in error
