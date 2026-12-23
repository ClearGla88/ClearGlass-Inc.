"""Restart replay through the real CLI: a scan that dies before saving state (integration).

State (cursors plus remembered failures) is saved in one atomic write, so a
scan that never saved leaves both untouched: the next scan re-reads the same
lines and counts each failure once. The alert itself can be recorded twice,
because the interrupted scan's record already reached the audit log. That is
the documented at-least-once behaviour.
"""

from __future__ import annotations

import errno
import json
import os
from datetime import datetime, timezone

from clearshield_core import cli
from cs_testlib import set_config


def kinds(out):
    return [f["kind"] for f in json.loads(out)["findings"]]


def test_crash_before_state_save_replays_lines_without_double_counting(state_dir, run, tmp_path, monkeypatch):
    auth = tmp_path / "auth.log"
    auth.write_text("")
    run("init", "--watch", str(tmp_path))
    set_config(state_dir, listeners={"enabled": False},
               auth={"sources": [f"file:{auth}"], "failure_threshold": 3})
    run("baseline")
    stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with open(auth, "a") as fh:
        for i in range(4):
            fh.write(f"{stamp} host sshd[1]: Failed password for root from 203.0.113.50 port {4000 + i} ssh2\n")

    real_save = cli.save_state

    def disk_full(*args, **kwargs):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(cli, "save_state", disk_full)
    code, _, err = run("scan", "--json")
    assert code == 2 and "No space left" in err
    monkeypatch.setattr(cli, "save_state", real_save)

    code, out, err = run("scan", "--json")
    assert code == 1 and kinds(out) == ["repeated_auth_failures"]
    assert "accepted one audit record written by an interrupted command" in err
    with open(os.path.join(state_dir, "state.json")) as fh:
        memory = json.load(fh)["data"]["auth"]["recent"]
    assert len(memory["203.0.113.50"]) == 4  # each failure once, not eight

    code, out, _ = run("scan", "--json")
    assert code == 0 and kinds(out) == []
    code, _, _ = run("verify", "--all")
    assert code == 0
