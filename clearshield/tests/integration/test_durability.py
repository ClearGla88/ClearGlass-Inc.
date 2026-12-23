"""Interrupted writes, authenticated repair, storage bounds and permission loss (integration).

Crash recovery (automatic) and repair (a person runs 'recover') are kept
apart: the first accepts only a log one complete record ahead of state; the
second removes an incomplete tail only after every complete record verifies,
copies the original segment to quarantine/ first, and records the removal in
the chain.
"""

from __future__ import annotations

import errno
import hashlib
import json
import os
from types import SimpleNamespace

from clearshield_core import audit, cli, fsutil
from cs_testlib import set_config


def records(path):
    with open(path, "rb") as fh:
        return [json.loads(line) for line in fh.read().splitlines() if line.endswith(b"}")]


def interrupt_next_append(monkeypatch):
    """Simulate a full disk: half of the next audit record reaches the file, then ENOSPC."""
    real = fsutil.append_line

    def half_then_full(path, line):
        if path.endswith("audit.jsonl"):
            with open(path, "ab") as fh:
                fh.write(line[: len(line) // 2])
            raise OSError(errno.ENOSPC, "No space left on device")
        return real(path, line)

    monkeypatch.setattr(fsutil, "append_line", half_then_full)
    return lambda: monkeypatch.setattr(fsutil, "append_line", real)


def test_disk_full_mid_append_then_recover_keeps_the_evidence(initialized, run, monkeypatch):
    restore = interrupt_next_append(monkeypatch)
    code, _, err = run("scan")
    assert code == 2 and "No space left" in err
    restore()
    code, _, err = run("scan")
    assert code == 3 and "incomplete line" in err  # never silently accepted
    with open(initialized.log, "rb") as fh:
        damaged = fh.read()
    tail = damaged[damaged.rfind(b"\n") + 1:]
    code, out, _ = run("recover", "--yes", "--json")
    assert code == 0
    report = json.loads(out)
    with open(report["quarantine"], "rb") as fh:
        assert fh.read() == damaged  # the original bytes are preserved, not rewritten
    assert oct(os.stat(report["quarantine"]).st_mode & 0o777) == "0o600"
    last = records(initialized.log)[-1]
    assert last["type"] == "partial_write_recovered"
    assert last["data"]["removed_sha256"] == hashlib.sha256(tail).hexdigest()
    assert last["data"]["removed_bytes"] == len(tail)
    assert run("verify", "--all")[0] == 0
    assert run("scan")[0] == 0


def test_recover_refuses_when_complete_records_do_not_verify(initialized, run):
    with open(initialized.log, "rb") as fh:
        lines = fh.read().splitlines()
    lines[1] = lines[1].replace(b'"initialized"', b'"initialised"')
    damaged = b"\n".join(lines) + b'\n{"v":1,"se'
    with open(initialized.log, "wb") as fh:
        fh.write(damaged)
    code, _, err = run("recover", "--yes")
    assert code == 3 and "do not verify" in err and "Nothing was changed" in err
    with open(initialized.log, "rb") as fh:
        assert fh.read() == damaged
    assert not os.path.exists(os.path.join(initialized.state_dir, "quarantine"))


def test_recover_refuses_when_the_log_ends_before_the_state_head(initialized, run):
    with open(initialized.log, "rb") as fh:
        lines = fh.read().splitlines()
    damaged = b"\n".join(lines[:-1]) + b'\n{"v":1,"se'  # newest complete record removed, then a partial line
    with open(initialized.log, "wb") as fh:
        fh.write(damaged)
    code, _, err = run("recover", "--yes")
    assert code == 3 and "does not match the state head" in err
    with open(initialized.log, "rb") as fh:
        assert fh.read() == damaged


def test_recover_needs_confirmation_and_has_nothing_to_do_on_a_clean_log(initialized, run, monkeypatch):
    code, out, _ = run("recover")
    assert code == 0 and "Nothing to recover" in out
    with open(initialized.log, "ab") as fh:
        fh.write(b'{"v":1')
    monkeypatch.setattr(cli.sys.stdin, "isatty", lambda: False)
    code, _, err = run("recover")
    assert code == 2 and "without confirmation" in err
    assert not os.path.exists(os.path.join(initialized.state_dir, "quarantine"))


def test_an_interrupted_witness_submission_leaves_no_false_integrity_failure(initialized, run, monkeypatch):
    set_config(initialized.state_dir, checkpoint={"witness": {"enabled": True, "command": ["/bin/true"]}})
    run("baseline", "--replace", "--yes")

    def operator_presses_ctrl_c(*args):
        raise KeyboardInterrupt

    monkeypatch.setattr(cli, "WITNESS_TRANSPORT", operator_presses_ctrl_c)
    code, _, _ = run("scan")
    assert code == 130
    assert run("verify")[0] == 0  # at most one record ahead of state at every point
    monkeypatch.setattr(cli, "WITNESS_TRANSPORT", lambda *a: (1, b"", "unreachable"))
    code, out, _ = run("scan", "--json")
    assert code == 1 and "witness_submission_failed" in out


def test_storage_limit_is_reported_and_nothing_is_deleted(initialized, run):
    set_config(initialized.state_dir, audit={"max_total_bytes": 4096, "min_free_bytes": 0})
    run("baseline", "--replace", "--yes")
    run("rotate")

    def stored():
        adir = audit.archive_dir(initialized.state_dir)
        return os.path.getsize(initialized.log) + sum(os.path.getsize(os.path.join(adir, n)) for n in os.listdir(adir))

    while stored() <= 4096:
        run("scan")
    archived = sorted(os.listdir(audit.archive_dir(initialized.state_dir)))
    code, out, _ = run("scan", "--json")
    found = [f for f in json.loads(out)["findings"] if f["kind"] == "audit_storage_limit_reached"]
    assert code == 1 and found and found[0]["severity"] == "medium"
    assert sorted(os.listdir(audit.archive_dir(initialized.state_dir))) == archived
    assert run("verify", "--all")[0] == 0


def test_low_disk_space_is_reported(initialized, run, monkeypatch):
    monkeypatch.setattr(cli.os, "statvfs", lambda path: SimpleNamespace(f_bavail=1, f_frsize=4096))
    code, out, _ = run("scan", "--json")
    found = [f for f in json.loads(out)["findings"] if f["kind"] == "audit_low_disk_space"]
    assert code == 1 and found and found[0]["detail"]["free_bytes"] == 4096


def test_permission_loss_on_the_state_directory_fails_closed(initialized, run):
    os.chmod(initialized.state_dir, 0o755)
    try:
        code, _, err = run("scan")
        assert code == 2 and "group/other access is not allowed" in err
    finally:
        os.chmod(initialized.state_dir, 0o700)
    assert run("scan")[0] == 0
