"""Watched-file integrity: SHA-256 plus metadata, compared with an approved baseline.

Snapshot rules:
  * The path is walked one component at a time from ``/`` with directory file
    descriptors (``O_PATH | O_DIRECTORY | O_NOFOLLOW``), so the kernel never
    follows a symlink on its own. Each directory is ``fstatat``'d, opened, and
    the opened descriptor must be the object that was checked; otherwise the
    snapshot reports ``raced``. A symlink met above the file is followed by
    ClearShield itself and recorded (``parent_links``), together with the
    directory the walk ends in (``parent``). If either differs from the
    baseline, the scan reports ``parent_path_changed`` (high): the path may now
    lead to a different file than the one approved.
  * The final component is examined relative to its parent's descriptor. A
    symlink there is recorded with its target and never followed. Watch the
    target path itself if its content matters.
  * Only regular files are hashed. Directories, FIFOs, sockets and device files
    are recorded by type and metadata, never opened (a FIFO would block and a
    device such as /dev/zero would never end).
  * Regular files are opened with O_NOFOLLOW | O_NONBLOCK relative to the
    parent descriptor; ``fstat`` must match the checked identity, and size,
    mtime and ctime must not change during the read. ctime cannot be set from
    user space, so restoring mtime does not hide a change made mid-read.
  * Size is capped (``integrity.max_file_bytes``) and reads are chunked.

Limits (also in SECURITY.md): scans are periodic. A change made and reverted
between two scans is not seen. A directory above a watched file that is
replaced by another real directory (no symlink involved) is not reported by
itself; the file then reads as ``replaced`` (info) or changed. A FUSE or
network filesystem that never answers can still block a read. Root can defeat
all of this.
"""

from __future__ import annotations

import errno
import hashlib
import os
import stat
from typing import Any

_FLAGS = (
    os.O_RDONLY
    | getattr(os, "O_NOFOLLOW", 0)
    | getattr(os, "O_NONBLOCK", 0)
    | getattr(os, "O_CLOEXEC", 0)
)
# O_PATH needs only search permission on the directory, like ordinary path lookup.
_DIR_FLAGS = (
    (getattr(os, "O_PATH", 0) or os.O_RDONLY)
    | getattr(os, "O_DIRECTORY", 0)
    | getattr(os, "O_NOFOLLOW", 0)
    | getattr(os, "O_CLOEXEC", 0)
)
CHUNK = 1 << 20
MAX_LINKS = 40  # the Linux kernel's own limit on symlinks in one lookup

SEVERITY = {
    "content_changed": "high",
    "missing": "high",
    "appeared": "high",
    "type_changed": "high",
    "symlink_target_changed": "high",
    "parent_path_changed": "high",
    "metadata_changed": "medium",
    "unreadable": "medium",
    "collection_error": "medium",
    "too_large": "medium",
    "replaced": "info",
    "not_in_baseline": "info",
    "removed_from_watch": "medium",
    "baseline_predates_parent_checks": "info",
}


def _kind(mode: int) -> str:
    for test, name in (
        (stat.S_ISREG, "file"),
        (stat.S_ISDIR, "dir"),
        (stat.S_ISLNK, "symlink"),
        (stat.S_ISFIFO, "fifo"),
        (stat.S_ISSOCK, "socket"),
        (stat.S_ISCHR, "char_device"),
        (stat.S_ISBLK, "block_device"),
    ):
        if test(mode):
            return name
    return "unknown"


def _meta(st: os.stat_result) -> dict[str, Any]:
    return {
        "kind": _kind(st.st_mode),
        "mode": format(stat.S_IMODE(st.st_mode), "04o"),
        "uid": st.st_uid,
        "gid": st.st_gid,
        "size": st.st_size,
        "inode": st.st_ino,
        "dev": st.st_dev,
    }


# Every filesystem call relative to a directory descriptor goes through these three,
# so tests can inject a race at an exact point.
def _lstat_at(dir_fd: int, name: str) -> os.stat_result:
    return os.stat(name, dir_fd=dir_fd, follow_symlinks=False)


def _open_at(dir_fd: int, name: str, flags: int) -> int:
    return os.open(name, flags, dir_fd=dir_fd)


def _readlink_at(dir_fd: int, name: str) -> str:
    return os.readlink(name, dir_fd=dir_fd)


class _Stop(Exception):
    """The walk cannot continue; carries the snapshot to report."""

    def __init__(self, status: str, error: str) -> None:
        super().__init__(error)
        self.snap = {"status": status, "error": error}


def _walk_parent(path: str) -> tuple[int, str, str, list[dict]]:
    """Open the directory holding ``path``'s final component without implicit symlink following.

    Returns (directory descriptor, final name, resolved parent path, links
    followed). Raises _Stop with a ``missing``, ``unreadable``, ``raced`` or
    ``error`` snapshot.
    """
    parts = path.split("/")
    final = parts[-1]
    pending = parts[1:-1]
    links: list[dict] = []
    resolved: list[str] = []
    fd = os.open("/", _DIR_FLAGS)
    try:
        while pending:
            name = pending.pop(0)
            if name in ("", "."):
                continue
            here = "/" + "/".join(resolved + [name])
            if name == "..":
                new = _open_at(fd, "..", _DIR_FLAGS)
                os.close(fd)
                fd = new
                if resolved:
                    resolved.pop()
                continue
            try:
                st = _lstat_at(fd, name)
            except FileNotFoundError:
                raise _Stop("missing", f"parent {here} does not exist") from None
            except PermissionError:
                raise _Stop("unreadable", f"permission denied traversing {here}") from None
            if stat.S_ISLNK(st.st_mode):
                if len(links) >= MAX_LINKS:
                    raise _Stop("error", "too many symbolic links in the path")
                try:
                    target = _readlink_at(fd, name)
                except OSError:
                    raise _Stop("raced", f"symlink {here} changed during scan") from None
                links.append({"link": here, "target": target})
                if target.startswith("/"):
                    os.close(fd)
                    fd = os.open("/", _DIR_FLAGS)
                    resolved = []
                    pending = target.split("/")[1:] + pending
                else:
                    pending = target.split("/") + pending
                continue
            if not stat.S_ISDIR(st.st_mode):
                raise _Stop("missing", f"parent {here} is not a directory")
            try:
                new = _open_at(fd, name, _DIR_FLAGS)
            except FileNotFoundError:
                raise _Stop("raced", f"parent {here} was removed during scan") from None
            except PermissionError:
                raise _Stop("unreadable", f"permission denied traversing {here}") from None
            except OSError as exc:
                if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                    raise _Stop("raced", f"parent {here} was replaced during scan") from None
                raise _Stop("error", exc.strerror or str(exc)) from None
            opened = os.fstat(new)
            if (opened.st_dev, opened.st_ino) != (st.st_dev, st.st_ino):
                os.close(new)
                raise _Stop("raced", f"parent {here} was replaced during scan")
            os.close(fd)
            fd = new
            resolved.append(name)
    except BaseException:
        os.close(fd)
        raise
    return fd, final, "/" + "/".join(resolved), links


def _snapshot_at(dir_fd: int, name: str, max_bytes: int) -> dict[str, Any]:
    try:
        st = _lstat_at(dir_fd, name)
    except FileNotFoundError:
        return {"status": "missing"}
    except PermissionError:
        return {"status": "unreadable", "error": "permission denied on lstat"}
    except OSError as exc:
        return {"status": "error", "error": exc.strerror or str(exc)}

    snap: dict[str, Any] = {"status": "ok", **_meta(st)}
    if stat.S_ISLNK(st.st_mode):
        try:
            snap["target"] = _readlink_at(dir_fd, name)
        except OSError as exc:
            return {**snap, "status": "error", "error": exc.strerror or str(exc)}
        return snap
    if not stat.S_ISREG(st.st_mode):
        return snap
    if st.st_size > max_bytes:
        return {**snap, "status": "too_large"}

    try:
        fd = _open_at(dir_fd, name, _FLAGS)
    except PermissionError:
        return {**snap, "status": "unreadable", "error": "permission denied on open"}
    except FileNotFoundError:
        return {**snap, "status": "raced", "error": "removed during scan"}
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            return {**snap, "status": "raced", "error": "replaced by a symlink during scan"}
        return {**snap, "status": "error", "error": exc.strerror or str(exc)}
    try:
        fst = os.fstat(fd)
        if (fst.st_dev, fst.st_ino) != (st.st_dev, st.st_ino) or not stat.S_ISREG(fst.st_mode):
            return {**snap, "status": "raced", "error": "path replaced between lstat and open"}
        digest = hashlib.sha256()
        total = 0
        while True:
            try:
                chunk = os.read(fd, CHUNK)
            except OSError as exc:
                return {**snap, "status": "error", "error": exc.strerror or str(exc)}
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                return {**snap, "status": "too_large"}
            digest.update(chunk)
        after = os.fstat(fd)
        if (after.st_size, after.st_mtime_ns, after.st_ctime_ns) != (fst.st_size, fst.st_mtime_ns, fst.st_ctime_ns):
            return {**snap, "status": "raced", "error": "file changed while being read"}
    finally:
        os.close(fd)
    snap["sha256"] = digest.hexdigest()
    return snap


def snapshot(path: str, max_bytes: int) -> dict[str, Any]:
    """Collect the current state of one watched path. Never raises for I/O errors."""
    if not path.startswith("/") or path == "/":
        return {"status": "error", "error": "watched paths must be absolute file paths"}
    try:
        dir_fd, name, parent, links = _walk_parent(path)
    except _Stop as stop:
        return stop.snap
    except PermissionError:
        return {"status": "unreadable", "error": "permission denied opening a directory on the path"}
    except OSError as exc:
        return {"status": "error", "error": exc.strerror or str(exc)}
    try:
        snap = _snapshot_at(dir_fd, name, max_bytes)
    finally:
        os.close(dir_fd)
    snap["parent"] = parent
    snap["parent_links"] = links
    return snap


def snapshot_all(paths: list[str], max_bytes: int) -> dict[str, dict]:
    return {p: snapshot(p, max_bytes) for p in sorted(set(paths))}


def _finding(kind: str, path: str, **detail: Any) -> dict[str, Any]:
    return {"layer": "integrity", "kind": kind, "severity": SEVERITY[kind], "path": path,
            "detail": detail}


def _parent_change(path: str, base: dict, cur: dict) -> list[dict]:
    """A directory above the file now resolves differently: a symlink added, removed or retargeted."""
    if "parent" not in base or "parent" not in cur:
        return []
    if (base["parent"], base.get("parent_links")) == (cur["parent"], cur.get("parent_links")):
        return []
    return [_finding("parent_path_changed", path, baseline_parent=base["parent"], current_parent=cur["parent"],
                     baseline_links=base.get("parent_links"), current_links=cur.get("parent_links"),
                     note="the path may now lead to a different file than the one approved")]


def compare_one(path: str, base: dict | None, cur: dict) -> list[dict]:
    """Findings for one path. Content changes are kept apart from collection errors."""
    if base is None:
        return [_finding("not_in_baseline", path, current_status=cur["status"])]
    return _parent_change(path, base, cur) + _compare_object(path, base, cur)


def _compare_object(path: str, base: dict, cur: dict) -> list[dict]:

    b_status, c_status = base["status"], cur["status"]
    if c_status in ("unreadable", "error", "raced"):
        kind = "unreadable" if c_status == "unreadable" else "collection_error"
        return [_finding(kind, path, status=c_status, error=cur.get("error"))]
    if c_status == "too_large" or b_status == "too_large":
        if c_status == b_status == "too_large" and base.get("size") == cur.get("size"):
            return []
        return [_finding("too_large", path, baseline_status=b_status, current_status=c_status)]
    if b_status == "missing" and c_status == "missing":
        return []
    if c_status == "missing":
        return [_finding("missing", path)]
    if b_status == "missing":
        return [_finding("appeared", path, file_type=cur.get("kind"))]
    if b_status in ("unreadable", "error", "raced"):
        # The baseline itself is incomplete; report what can be said.
        return [_finding("collection_error", path, status=f"baseline was {b_status}")]

    if base.get("kind") != cur.get("kind"):
        return [_finding("type_changed", path, baseline=base.get("kind"), current=cur.get("kind"))]

    findings: list[dict] = []
    if cur["kind"] == "symlink" and base.get("target") != cur.get("target"):
        findings.append(_finding("symlink_target_changed", path,
                                 baseline=base.get("target"), current=cur.get("target")))
    if cur["kind"] == "file" and base.get("sha256") != cur.get("sha256"):
        findings.append(_finding("content_changed", path,
                                 baseline_sha256=base.get("sha256"), current_sha256=cur.get("sha256"),
                                 baseline_size=base.get("size"), current_size=cur.get("size")))
    changed = {f: {"baseline": base.get(f), "current": cur.get(f)}
               for f in ("mode", "uid", "gid") if base.get(f) != cur.get(f)}
    if changed:
        findings.append(_finding("metadata_changed", path, fields=changed))
    if not findings and (base.get("inode"), base.get("dev")) != (cur.get("inode"), cur.get("dev")):
        findings.append(_finding("replaced", path, note="same content and metadata, new inode"))
    return findings


def compare(baseline_files: dict[str, dict], watch: list[str], current: dict[str, dict]) -> list[dict]:
    findings: list[dict] = []
    for path in sorted(set(watch) | set(baseline_files)):
        if path not in watch:
            findings.append(_finding("removed_from_watch", path))
            continue
        findings.extend(compare_one(path, baseline_files.get(path), current[path]))
    legacy = sorted(p for p, b in baseline_files.items() if p in watch and b.get("status") != "missing"
                    and "parent" not in b)
    if legacy:
        findings.append({"layer": "integrity", "kind": "baseline_predates_parent_checks",
                         "severity": SEVERITY["baseline_predates_parent_checks"], "path": None,
                         "detail": {"paths": len(legacy),
                                    "note": "this baseline was approved before directories above watched files "
                                            "were recorded; run 'baseline --replace' to check them"}})
    return findings
