"""Live-audio safety with a simulated stream: overflow, malformed buffers, Ctrl-C, no audio on disk (integration).

Every test here uses a simulated input stream. None has touched microphone
hardware; that remains untested, so live audio stays experimental and outside
the release scope (RELEASE_CHECKLIST.md).
"""

from __future__ import annotations

import json
import os
import struct
import tempfile

from clearshield_core import audio_live, cli, config
from cs_testlib import set_config

MARKER = 0.123456789  # a distinctive sample value to look for in anything written


class Stream:
    def __init__(self, overflow_every=None, payload=None, interrupt_at=None):
        self.n, self.closed = 0, False
        self.overflow_every, self.payload, self.interrupt_at = overflow_every, payload, interrupt_at

    def read(self, frames):
        if self.interrupt_at is not None and self.n == self.interrupt_at:
            raise KeyboardInterrupt
        self.n += 1
        if self.payload is not None:
            return self.payload, False
        overflowed = bool(self.overflow_every) and self.n % self.overflow_every == 0
        return struct.pack(f"<{frames}f", *([MARKER] * frames)), overflowed

    def stop(self):
        pass

    def close(self):
        self.closed = True


def live_cfg():
    c = config.default_config()["audio"]
    c["live"]["sample_rate"] = 8000
    return c


def files_under(root):
    out = {}
    for base, _, names in os.walk(root):
        for name in names:
            path = os.path.join(base, name)
            out[path] = os.path.getsize(path)
    return out


def test_input_overflow_is_reported_not_hidden():
    summary, findings = audio_live.run_live(4, live_cfg(), None, lambda *a: Stream(overflow_every=2))
    assert summary["input_overflows"] == 2
    found = [f for f in findings if f["kind"] == "microphone_input_overflow"]
    assert found and found[0]["severity"] == "low" and found[0]["detail"]["blocks"] == 2


def test_a_malformed_buffer_ends_the_session_as_lost_and_closes_the_device():
    stream = Stream(payload=b"\x00\x01\x02")  # not a whole float32 sample
    summary, findings = audio_live.run_live(2, live_cfg(), None, lambda *a: stream)
    assert [f["kind"] for f in findings] == ["microphone_lost"] and stream.closed


def enable_live(initialized):
    set_config(initialized.state_dir, audio={"live": {"enabled": True, "sample_rate": 8000}})


def test_ctrl_c_during_capture_closes_the_device_and_keeps_the_session_start(initialized, run, monkeypatch):
    enable_live(initialized)
    stream = Stream(interrupt_at=2)
    monkeypatch.setattr(cli, "STREAM_FACTORY", lambda *a: stream)
    code, _, err = run("audio-live", "--seconds", "5", "--allow-microphone")
    assert code == 130 and stream.closed
    with open(initialized.log) as fh:
        last = json.loads(fh.read().splitlines()[-1])
    assert last["type"] == "microphone_session_started"  # that the microphone was opened is never lost
    assert run("verify")[0] == 0


def test_a_live_session_puts_no_audio_on_disk_in_temp_files_or_in_the_log(initialized, run, monkeypatch, tmp_path):
    enable_live(initialized)
    spool = tmp_path / "tempdir"
    spool.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(spool))  # catch any temporary file
    monkeypatch.setattr(cli, "STREAM_FACTORY", lambda *a: Stream())
    before = files_under(str(tmp_path))
    code, out, _ = run("audio-live", "--seconds", "3", "--allow-microphone", "--json")
    assert code in (0, 1)
    after = files_under(str(tmp_path))
    assert set(after) == set(before)  # nothing new, anywhere under the test tree
    assert os.listdir(spool) == []
    with open(initialized.log, "rb") as fh:
        log = fh.read()
    packed = struct.pack("<f", MARKER)
    assert packed not in log and b"0.1234567" not in log
    assert b"0.1234567" not in out.encode()


def test_wav_analysis_reads_without_copying(initialized, run, monkeypatch, tmp_path, wav):
    spool = tmp_path / "tempdir"
    spool.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(spool))
    path = wav([MARKER] * 8000)
    before = files_under(str(tmp_path))
    code, _, _ = run("audio-wav", "--wav", path)
    assert set(files_under(str(tmp_path))) == set(before) and os.listdir(spool) == []
    with open(initialized.log, "rb") as fh:
        assert b"0.1234567" not in fh.read()
