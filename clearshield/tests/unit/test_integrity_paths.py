"""Directory walk, parent symlink substitution, races and special files (unit).

Added for 1.0.0.dev2. Reproduced first against 1.0.0.dev1: replacing the
directory above a watched file with a symlink to a decoy holding the same
content gave only 'replaced' (info), so the scan exited 0. The races here are
injected deterministically at named calls; passing them shows these specific
interleavings are caught, not that every race is eliminated.
"""

from __future__ import annotations

import errno
import mmap
import os
import signal
from types import SimpleNamespace

import pytest

from clearshield_core import integrity

MAX = 1 << 20


def kinds(findings):
    return [(f["kind"], f["severity"]) for f in findings]


def snap(path):
    return integrity.snapshot(str(path), MAX)


def hide_timestamp_changes(monkeypatch, path):
    original = path.stat()
    real_fstat = os.fstat

    def unchanged_timestamps(fd):
        st = real_fstat(fd)
        if (st.st_dev, st.st_ino) != (original.st_dev, original.st_ino):
            return st
        return SimpleNamespace(
            st_dev=st.st_dev, st_ino=st.st_ino, st_mode=st.st_mode,
            st_uid=st.st_uid, st_gid=st.st_gid, st_size=st.st_size,
            st_mtime_ns=original.st_mtime_ns, st_ctime_ns=original.st_ctime_ns,
        )

    monkeypatch.setattr(integrity.os, "fstat", unchanged_timestamps)


@pytest.fixture
def tree(tmp_path):
    etc = tmp_path / "etc"
    etc.mkdir()
    (etc / "app.conf").write_text("secure = 1\n")
    return tmp_path


def test_parent_directory_replaced_by_a_symlink_to_a_decoy_is_high(tree):
    target = tree / "etc" / "app.conf"
    base = snap(target)
    assert base["parent"] == str(tree / "etc") and base["parent_links"] == []
    decoy = tree / "decoy"
    decoy.mkdir()
    (decoy / "app.conf").write_text("secure = 1\n")  # same content as approved
    os.rename(tree / "etc", tree / "etc.orig")
    os.symlink(decoy, tree / "etc")
    cur = snap(target)
    found = kinds(integrity.compare_one(str(target), base, cur))
    assert ("parent_path_changed", "high") in found
    assert cur["parent"] == str(decoy) and cur["parent_links"] == [{"link": str(tree / "etc"), "target": str(decoy)}]


def test_a_symlinked_parent_is_recorded_stable_and_checked_when_retargeted(tree):
    real = tree / "usr" / "bin"
    real.mkdir(parents=True)
    (real / "tool").write_text("v1\n")
    os.symlink("usr/bin", tree / "bin")  # merged-/usr style relative link
    target = tree / "bin" / "tool"
    base = snap(target)
    assert base["sha256"] and base["parent"] == str(real)
    assert base["parent_links"] == [{"link": str(tree / "bin"), "target": "usr/bin"}]
    assert integrity.compare_one(str(target), base, snap(target)) == []
    other = tree / "opt" / "bin"
    other.mkdir(parents=True)
    (other / "tool").write_text("v1\n")
    os.unlink(tree / "bin")
    os.symlink("opt/bin", tree / "bin")
    assert ("parent_path_changed", "high") in kinds(integrity.compare_one(str(target), base, snap(target)))


def test_dotdot_inside_a_link_target_resolves_physically(tree):
    (tree / "a" / "b").mkdir(parents=True)
    (tree / "real").mkdir()
    (tree / "real" / "f").write_text("x")
    os.symlink("../../real", tree / "a" / "b" / "up")
    s = snap(tree / "a" / "b" / "up" / "f")
    assert s["status"] == "ok" and s["parent"] == str(tree / "real")


def test_a_symlink_loop_above_the_file_is_an_error_not_a_hang(tree):
    os.symlink("loop2", tree / "loop1")
    os.symlink("loop1", tree / "loop2")
    signal.alarm(10)
    try:
        s = snap(tree / "loop1" / "f")
    finally:
        signal.alarm(0)
    assert s["status"] == "error" and "too many symbolic links" in s["error"]


def test_a_missing_or_non_directory_parent_reads_as_missing(tree):
    target = tree / "etc" / "app.conf"
    base = snap(target)
    os.rename(tree / "etc", tree / "gone")
    assert kinds(integrity.compare_one(str(target), base, snap(target))) == [("missing", "high")]
    (tree / "etc").write_text("now a file")
    cur = snap(target)
    assert cur["status"] == "missing" and "not a directory" in cur["error"]


def test_parent_swapped_for_another_directory_between_check_and_open_is_raced(tree, monkeypatch):
    real_open_at = integrity._open_at
    swapped = {"done": False}

    def swap_then_open(dir_fd, name, flags):
        if name == "etc" and not swapped["done"]:
            swapped["done"] = True
            os.rename(tree / "etc", tree / "etc.orig")
            (tree / "etc").mkdir()
            (tree / "etc" / "app.conf").write_text("secure = 1\n")
        return real_open_at(dir_fd, name, flags)

    monkeypatch.setattr(integrity, "_open_at", swap_then_open)
    s = snap(tree / "etc" / "app.conf")
    assert s["status"] == "raced" and "replaced during scan" in s["error"]


def test_parent_swapped_for_a_symlink_between_check_and_open_is_raced(tree, monkeypatch):
    real_open_at = integrity._open_at
    (tree / "decoy").mkdir()
    (tree / "decoy" / "app.conf").write_text("secure = 1\n")

    def swap_then_open(dir_fd, name, flags):
        if name == "etc" and not os.path.islink(tree / "etc"):
            os.rename(tree / "etc", tree / "etc.orig")
            os.symlink(tree / "decoy", tree / "etc")
        return real_open_at(dir_fd, name, flags)

    monkeypatch.setattr(integrity, "_open_at", swap_then_open)
    s = snap(tree / "etc" / "app.conf")
    assert s["status"] == "raced"


def test_permission_denied_above_the_file_is_unreadable_not_a_change(tree, monkeypatch):
    target = tree / "etc" / "app.conf"
    base = snap(target)
    real_lstat_at = integrity._lstat_at

    def deny(dir_fd, name):
        if name == "etc":
            raise PermissionError(13, "Permission denied")
        return real_lstat_at(dir_fd, name)

    monkeypatch.setattr(integrity, "_lstat_at", deny)
    cur = snap(target)
    assert cur["status"] == "unreadable" and "traversing" in cur["error"]
    assert kinds(integrity.compare_one(str(target), base, cur)) == [("unreadable", "medium")]


def test_a_change_during_the_read_with_mtime_restored_is_still_raced(tree, monkeypatch):
    target = tree / "etc" / "app.conf"
    target.write_bytes(b"A" * (integrity.CHUNK + 10))
    original = os.stat(target)
    real_read = os.read
    state = {"reads": 0}

    def read_and_tamper(fd, n):
        data = real_read(fd, n)
        state["reads"] += 1
        if state["reads"] == 1:  # rewrite the tail in place, then put mtime back
            with open(target, "r+b") as fh:
                fh.seek(integrity.CHUNK)
                fh.write(b"B" * 10)
            os.utime(target, ns=(original.st_atime_ns, original.st_mtime_ns))
        return data

    monkeypatch.setattr(integrity.os, "read", read_and_tamper)
    s = integrity.snapshot(str(target), 4 * MAX)  # larger than one read chunk
    assert s["status"] == "raced" and "changed while being read" in s["error"]


def test_same_timestamp_write_to_already_read_bytes_is_not_reported_clean(tree, monkeypatch):
    target = tree / "etc" / "app.conf"
    target.write_bytes(b"A" * (integrity.CHUNK + 10))
    baseline = integrity.snapshot(str(target), 4 * MAX)
    original = target.stat()
    real_read = os.read
    changed = False

    def read_and_tamper(fd, n):
        nonlocal changed
        data = real_read(fd, n)
        if data and not changed:
            changed = True
            with target.open("r+b") as fh:
                fh.write(b"B")
            os.utime(target, ns=(original.st_atime_ns, original.st_mtime_ns))
        return data

    hide_timestamp_changes(monkeypatch, target)
    monkeypatch.setattr(integrity.os, "read", read_and_tamper)
    current = integrity.snapshot(str(target), 4 * MAX)

    assert changed
    assert current["status"] == "raced"
    assert kinds(integrity.compare_one(str(target), baseline, current)) == [("collection_error", "medium")]


def test_mmap_change_to_already_read_bytes_is_not_reported_clean(tree, monkeypatch):
    target = tree / "etc" / "app.conf"
    target.write_bytes(b"A" * (integrity.CHUNK + 10))
    baseline = integrity.snapshot(str(target), 4 * MAX)
    real_read = os.read
    changed = False

    with target.open("r+b") as fh, mmap.mmap(fh.fileno(), 0) as mapped:
        def read_and_tamper(fd, n):
            nonlocal changed
            data = real_read(fd, n)
            if data and not changed:
                changed = True
                mapped[0:1] = b"B"
            return data

        hide_timestamp_changes(monkeypatch, target)
        monkeypatch.setattr(integrity.os, "read", read_and_tamper)
        current = integrity.snapshot(str(target), 4 * MAX)

    assert changed
    assert current["status"] == "raced"
    assert kinds(integrity.compare_one(str(target), baseline, current)) == [("collection_error", "medium")]


def test_unreported_metadata_change_with_unchanged_timestamps_is_raced(tree, monkeypatch):
    target = tree / "etc" / "app.conf"
    target.chmod(0o600)
    real_read = os.read
    changed = False

    def read_and_chmod(fd, n):
        nonlocal changed
        data = real_read(fd, n)
        if data and not changed:
            changed = True
            target.chmod(0o644)
        return data

    hide_timestamp_changes(monkeypatch, target)
    monkeypatch.setattr(integrity.os, "read", read_and_chmod)
    monkeypatch.setattr(integrity, "_change_event", lambda _fd: False)
    current = snap(target)
    assert changed and current["status"] == "raced"


def test_unavailable_change_monitor_is_a_collection_error(tree, monkeypatch):
    target = tree / "etc" / "app.conf"

    def unavailable(_fd):
        raise OSError(errno.ENOSPC, "watch limit reached")

    monkeypatch.setattr(integrity, "_open_change_watch", unavailable, raising=False)
    current = snap(target)
    assert current["status"] == "error" and "watch" in current["error"]
    assert "sha256" not in current


def test_failed_watch_setup_does_not_leak_descriptors():
    before = len(os.listdir("/proc/self/fd"))
    for _ in range(10):
        with pytest.raises(OSError) as exc:
            integrity._open_change_watch(-1)
        assert exc.value.errno == errno.ENOENT
    assert len(os.listdir("/proc/self/fd")) == before


def test_verification_read_failure_is_a_collection_error(tree, monkeypatch):
    target = tree / "etc" / "app.conf"
    original = target.stat()
    real_read, real_fstat = os.read, os.fstat
    reads = 0

    def fail_verification(fd, n):
        nonlocal reads
        st = real_fstat(fd)
        if (st.st_dev, st.st_ino) == (original.st_dev, original.st_ino):
            reads += 1
            if reads == 3:
                raise OSError(errno.EIO, "verification read failed")
        return real_read(fd, n)

    monkeypatch.setattr(integrity.os, "read", fail_verification)
    current = snap(target)
    assert current["status"] == "error" and "verification read failed" in current["error"]
    assert "sha256" not in current


def test_device_files_and_fifos_are_recorded_without_being_opened(tree, monkeypatch):
    opened = []
    real_open_at = integrity._open_at

    def track(dir_fd, name, flags):
        opened.append(name)
        return real_open_at(dir_fd, name, flags)

    monkeypatch.setattr(integrity, "_open_at", track)
    os.mkfifo(tree / "pipe")
    signal.alarm(10)
    try:
        dev = snap("/dev/null")
        fifo = snap(tree / "pipe")
    finally:
        signal.alarm(0)
    assert dev["kind"] == "char_device" and "sha256" not in dev
    assert fifo["kind"] == "fifo" and "sha256" not in fifo
    assert "null" not in opened and "pipe" not in opened  # only directories on the way were opened


def test_relative_paths_are_refused_rather_than_resolved_against_the_cwd():
    assert snap("etc/passwd")["status"] == "error"


def test_a_baseline_without_parent_records_reports_reduced_coverage_once(tree):
    a, b = tree / "etc" / "app.conf", tree / "etc" / "b.conf"
    b.write_text("x")
    legacy = {str(p): {k: v for k, v in snap(p).items() if k not in ("parent", "parent_links")} for p in (a, b)}
    current = integrity.snapshot_all([str(a), str(b)], MAX)
    found = integrity.compare(legacy, [str(a), str(b)], current)
    assert kinds(found) == [("baseline_predates_parent_checks", "info")]
    assert found[0]["detail"]["paths"] == 2
