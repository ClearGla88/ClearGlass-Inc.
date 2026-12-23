"""SSH authentication-failure monitoring from log files or the systemd journal.

Scope: OpenSSH server messages only ("Failed <method> for ...", "Invalid user ...",
"Accepted <method> for ..."), plus rsyslog's "message repeated N times: [...]"
reduction of them in log files. sudo, su, console logins and PAM-only messages
are not analysed. Check the patterns against your own logs: message wording
can differ between OpenSSH versions and distributions.

Untrusted input: the username in these messages is whatever the remote client
sent. Parsing therefore anchors on the *last* "from <ip> port <n>" in the
message and validates the address, so a username such as
"x from 10.0.0.5 port 22" cannot redirect blame to 10.0.0.5. Usernames are
escaped before display.

Provenance: a syslog file records whatever program name the sender claims, and
any local user can write a line such as "sshd[1]: Failed password ..." with
logger(1). Results from log files can therefore be spoofed by local users. The
journal adds fields the sender cannot choose (``_COMM``, ``_UID``); an entry that
names sshd as its identifier but was sent by another program is not counted and
is reported as ``auth_untrusted_origin``.

Time semantics (event time, never processing time):

* Each event carries the time written in the log: RFC 3339, or classic
  "Mon DD HH:MM:SS" read as local time. For the classic form the year is the
  one that puts the event closest to now without being more than a day ahead,
  and daylight-saving rules are those of the event's date.
* ``repeated_auth_failures`` is raised when at least ``failure_threshold``
  failures from one address fall inside a closed interval of ``window_seconds``
  (last - first <= window_seconds). Every window position is evaluated, so the
  result does not depend on how events were split across scans.
* One alert per episode: another alert for the same address needs a
  qualifying window that ends more than ``window_seconds`` from the last one.
* Memory keeps an address's failures newer than now - window - lateness
  (``max_lateness_seconds``). Older events are still evaluated against what is
  remembered, and reported as ``auth_late_events``.
* Events more than ``future_tolerance_seconds`` ahead of this host's clock are
  not counted and are reported as ``auth_clock_anomaly``.
* Duplicates are recognised by source position: device, inode and byte offset
  of the line, or the journal cursor. The same file read under two names
  counts once. Identical text from two different sources (a file written from
  the journal, plus the journal itself) is not merged; that configuration is
  reported as ``auth_sources_may_overlap``.

Privacy: people sometimes type a password into the username prompt, so the
attempted name of an invalid user is a possible credential. By default only
names of accounts that exist on this host are recorded; invalid usernames are
counted, not stored (``auth.record_invalid_usernames``).

Counting: failures = "Failed ..." lines + "Invalid user" connections that
produced no "Failed" line. Crossing a threshold is suspicious activity, not
proof of intrusion; a successful login from an address with recent failures is
reported separately and is also not proof.
"""

from __future__ import annotations

import ipaddress
import json
import math
import os
import pwd
import re
import selectors
import shutil
import subprocess
import tempfile
import time
from datetime import datetime, timezone
from typing import Any, Callable, Iterable

from .report import sanitize

_TAIL = r" from (?P<ip>[0-9A-Fa-f:.]{2,45}) port (?P<port>\d{1,5})(?: ssh2)?(?: \[preauth\])?\s*\Z"
FAILED_RE = re.compile(r"\AFailed (?P<method>[\w-]+) for (?P<invalid>invalid user )?(?P<user>.*)" + _TAIL, re.S)
INVALID_RE = re.compile(r"\AInvalid user (?P<user>.*)" + _TAIL, re.S)
ACCEPTED_RE = re.compile(r"\AAccepted (?P<method>[\w-]+) for (?P<user>.*)" + _TAIL, re.S)
# Looks like a monitored message but did not validate (bad address or port): hostile or unexpected input.
LOOSE_RE = re.compile(r"\A(?:Failed \S+ for |Invalid user |Accepted \S+ for ).* from \S+ port \S+", re.S)
REPEATED_RE = re.compile(r"\Amessage repeated (?P<n>\d{1,9}) times: \[ ?(?P<inner>.*?) ?\]\s*\Z", re.S)
SYSLOG_RE = re.compile(
    r"\A(?P<ts>\d{4}-\d{2}-\d{2}T\S+|[A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2}) "
    r"(?P<host>\S+) (?P<prog>[^\s\[\]:]+)(?:\[(?P<pid>\d+)\])?: (?P<msg>.*)\Z",
    re.S,
)
CLASSIC_TS_RE = re.compile(
    r"\A(?P<mon>[A-Z][a-z]{2}) {1,2}(?P<day>\d{1,2}) (?P<h>\d{2}):(?P<mi>\d{2}):(?P<s>\d{2})\Z")
# English month names regardless of the process locale, so LC_TIME cannot break parsing.
MONTHS = {name: number for number, name in enumerate(
    ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"), 1)}
DEFAULT_FILES = ("/var/log/auth.log", "/var/log/secure")
SSH_IDENTIFIERS = ("sshd", "sshd-session")
MAX_LINE = 16 * 1024
MAX_REPEAT = 10_000
FILE_COUNTERS = ("lines", "other_program", "not_monitored", "unparsed", "bad_timestamp", "rejected",
                 "oversized", "skipped_partial")
JOURNAL_COUNTERS = ("entries", "bad_timestamp", "rejected", "malformed", "oversized", "untrusted_origin",
                    "origin_unverified", "already_counted")


# ------------------------------------------------------------------ parsing

def _valid_ip(text: str) -> str | None:
    try:
        return str(ipaddress.ip_address(text))
    except ValueError:
        return None


def parse_message(msg: str) -> dict | None:
    """Classify one sshd message. Returns None for anything not monitored."""
    for kind, regex in (("failed", FAILED_RE), ("invalid_user", INVALID_RE), ("accepted", ACCEPTED_RE)):
        m = regex.match(msg)
        if not m:
            continue
        ip = _valid_ip(m.group("ip"))
        port = int(m.group("port"))
        if ip is None or not 0 < port < 65536:
            return None
        user = m.group("user")
        invalid = kind == "invalid_user" or bool(m.groupdict().get("invalid"))
        return {"kind": kind, "ip": ip, "port": port, "user": user, "invalid_user": invalid,
                "method": m.groupdict().get("method")}
    return None


def classify_message(msg: str, allow_repeat: bool = True) -> tuple[str, dict | None]:
    """('event', event) | ('rejected', None) | ('not_monitored', None).

    ``allow_repeat`` unwraps rsyslog's "message repeated N times: [...]"; the
    event then carries ``count`` = N (at most MAX_REPEAT).
    """
    count = 1
    if allow_repeat:
        rep = REPEATED_RE.match(msg)
        if rep:
            count = min(int(rep.group("n")), MAX_REPEAT)
            msg = rep.group("inner")
            if count < 1:
                return "rejected", None
    event = parse_message(msg)
    if event is not None:
        event["count"] = count
        return "event", event
    return ("rejected" if LOOSE_RE.match(msg) else "not_monitored"), None


def parse_syslog_ts(text: str, now: datetime) -> float | None:
    """RFC 3339 timestamps, or classic 'Mon DD HH:MM:SS' (local time, no year)."""
    if text[:4].isdigit():
        try:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return None
        return dt.timestamp()  # a value without an offset is local time, with that date's DST rules
    m = CLASSIC_TS_RE.match(text)
    if not m or m.group("mon") not in MONTHS:
        return None
    now_ts = now.timestamp()
    year = datetime.fromtimestamp(now_ts).year
    best: float | None = None
    for candidate in (year - 1, year, year + 1):
        try:
            local = datetime(candidate, MONTHS[m.group("mon")], int(m.group("day")),
                             int(m.group("h")), int(m.group("mi")), int(m.group("s")))
        except ValueError:
            continue  # for example Feb 29 outside a leap year, or a leap second
        ts = local.timestamp()  # naive: local time, DST rules of that date
        if ts > now_ts + 86400:
            continue
        if best is None or abs(ts - now_ts) < abs(best - now_ts):
            best = ts
    return best


def classify_line(line: str, now: datetime) -> tuple[str, dict | None]:
    """('event', event) or (counter name, None) for one syslog-format line."""
    m = SYSLOG_RE.match(line)
    if not m:
        return "unparsed", None
    if m.group("prog") not in SSH_IDENTIFIERS:
        return "other_program", None
    kind, event = classify_message(m.group("msg"))
    if event is None:
        return kind, None
    ts = parse_syslog_ts(m.group("ts"), now)
    if ts is None:
        return "bad_timestamp", None
    event["ts"] = ts
    return "event", event


def parse_syslog_line(line: str, now: datetime) -> dict | None:
    return classify_line(line, now)[1]


# ------------------------------------------------------------------ sources

def _counters(names: tuple[str, ...]) -> dict[str, int]:
    return {name: 0 for name in names}


def _parse_lines(data: bytes, now: datetime, cutoff: float | None, skip_first: bool, base: int,
                 ident: str, counters: dict[str, int]) -> tuple[list[dict], int]:
    """Parse the complete lines in ``data``, which starts at file offset ``base``.

    Returns (events, bytes consumed). Every event gets an ``id`` made of the
    file identity and the byte offset of its line, used to drop duplicates.
    Nothing is discarded silently: each line lands in exactly one counter.
    """
    end = data.rfind(b"\n")
    if end < 0:
        return [], 0
    events: list[dict] = []
    pos = 0
    first = True
    while pos <= end:
        nl = data.find(b"\n", pos)
        raw, start = data[pos:nl], base + pos
        pos = nl + 1
        if first and skip_first:
            first = False
            counters["skipped_partial"] += 1  # the read started mid-line
            continue
        first = False
        counters["lines"] += 1
        if len(raw) > MAX_LINE:
            counters["oversized"] += 1
            continue
        kind, event = classify_line(raw.decode("utf-8", "replace"), now)
        if event is None:
            counters[kind] += 1
            continue
        if cutoff is not None and event["ts"] < cutoff:
            continue
        event["id"] = f"{ident}:{start}"
        events.append(event)
    return events, end + 1


def _read_rotated_tail(path: str, cursor: dict, limit: int, now: datetime,
                       counters: dict[str, int]) -> tuple[list[dict], str]:
    """After rotation, read what was appended to the old file since the last scan.

    logrotate (create mode) renames ``auth.log`` to ``auth.log.1``; lines written
    between the previous scan and the rotation are only there. The renamed file
    is used only if its device and inode match the cursor, so an unrelated file
    is never read. Compressed or differently named rotations cannot be followed
    and are reported as a possible gap.
    """
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(path + ".1", flags)
    except OSError:
        return [], "not_found"
    with os.fdopen(fd, "rb") as fh:
        st = os.fstat(fh.fileno())
        if (st.st_ino, st.st_dev) != (cursor.get("inode"), cursor.get("dev")):
            return [], "not_found"
        offset = cursor.get("offset", 0)
        if offset > st.st_size:
            return [], "not_found"
        fh.seek(offset)
        data = fh.read(limit + 1)
    truncated = len(data) > limit
    events, _ = _parse_lines(data[:limit], now, None, False, offset, f"file:{st.st_dev}:{st.st_ino}", counters)
    return events, "partial" if truncated else "read"


def read_file_source(path: str, cursor: dict | None, cfg: dict, now: datetime) -> tuple[list[dict], dict, dict]:
    """Read new lines since ``cursor``. Returns (events, new_cursor, status).

    ``status["rotation_gap"]`` is True when the file was rotated or truncated and
    lines written just before that could not be read; those failures were missed.
    ``status["parse"]`` counts every line examined by what happened to it.
    """
    counters = _counters(FILE_COUNTERS)
    status: dict[str, Any] = {"source": f"file:{path}", "status": "ok", "events": 0, "truncated": False,
                              "rotation_detected": False, "rotation_gap": False, "parse": counters}
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(path, flags)
    except FileNotFoundError:
        return [], cursor or {}, {**status, "status": "unavailable"}
    except PermissionError:
        return [], cursor or {}, {**status, "status": "permission_denied"}
    except OSError as exc:
        return [], cursor or {}, {**status, "status": f"error: {exc.strerror}"}
    limit = cfg["max_bytes_per_scan"]
    events: list[dict] = []
    with os.fdopen(fd, "rb") as fh:
        st = os.fstat(fh.fileno())
        offset = 0
        first_read = not cursor
        if cursor and cursor.get("inode") == st.st_ino and cursor.get("dev") == st.st_dev:
            offset = cursor.get("offset", 0)
            if offset > st.st_size:  # truncated in place (copytruncate): the tail went to the copy
                offset = 0
                status["rotation_detected"] = True
                status["rotation_gap"] = True
        elif cursor:
            status["rotation_detected"] = True
            tail, how = _read_rotated_tail(path, cursor, limit, now, counters)
            events.extend(tail)
            status["rotated_tail"] = how
            status["rotation_gap"] = how != "read"
        if st.st_size - offset > limit:
            offset = st.st_size - limit
            status["truncated"] = True
        fh.seek(offset)
        data = fh.read(limit)
    cutoff = now.timestamp() - cfg["initial_lookback_seconds"] if first_read else None
    fresh, consumed = _parse_lines(data, now, cutoff, status["truncated"], offset,
                                   f"file:{st.st_dev}:{st.st_ino}", counters)
    events.extend(fresh)
    status["events"] = len(events)
    return events, {"inode": st.st_ino, "dev": st.st_dev, "offset": offset + consumed}, status


JournalRunner = Callable[[list[str], int, int], tuple[int, bytes, str]]


def run_command_bounded(argv: list[str], timeout_s: int, max_bytes: int) -> tuple[int, bytes, str]:
    """Run without a shell, minimal environment, bounded output and time."""
    env = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "SYSTEMD_PAGER": "", "SYSTEMD_COLORS": "0"}
    with tempfile.TemporaryFile() as err:
        proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=err, stdin=subprocess.DEVNULL,
                                env=env, close_fds=True, bufsize=0)
        chunks: list[bytes] = []
        total = 0
        deadline = time.monotonic() + timeout_s
        assert proc.stdout is not None
        fd = proc.stdout.fileno()
        selector = selectors.DefaultSelector()
        selector.register(fd, selectors.EVENT_READ)
        try:
            while total < max_bytes:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not selector.select(remaining):
                    raise subprocess.TimeoutExpired(argv, timeout_s)
                chunk = os.read(fd, min(65536, max_bytes - total))
                if not chunk:
                    break
                chunks.append(chunk)
                total += len(chunk)
        finally:
            selector.close()
            if proc.poll() is None:
                proc.kill()
            proc.wait(timeout=5)
            proc.stdout.close()
        err.seek(0)
        stderr = err.read(4096).decode("utf-8", "replace")
    return proc.returncode, b"".join(chunks), stderr


JOURNAL_ROOTS = ("/var/log/journal", "/run/log/journal")


def journal_access(roots: tuple[str, ...] = JOURNAL_ROOTS) -> str:
    """'ok', 'unavailable' (no system journal files) or 'permission_denied'.

    Needed because ``journalctl --output=json`` exits 0 with empty stderr both
    when no journal exists and when the caller may read only its own user
    journal, which would otherwise look like "no SSH failures".
    """
    found = readable = False
    for root in roots:
        try:
            machines = os.listdir(root)
        except OSError:
            continue
        for machine in machines:
            try:
                names = os.listdir(os.path.join(root, machine))
            except PermissionError:
                found = True
                continue
            except OSError:
                continue
            for name in names:
                if name.startswith("system") and name.endswith(".journal"):
                    found = True
                    if os.access(os.path.join(root, machine, name), os.R_OK):
                        readable = True
    if readable:
        return "ok"
    return "permission_denied" if found else "unavailable"


def read_journal_source(cursor: dict | None, cfg: dict, now: datetime,
                        runner: JournalRunner = run_command_bounded,
                        roots: tuple[str, ...] = JOURNAL_ROOTS) -> tuple[list[dict], dict, dict]:
    """Read sshd entries since the stored cursor.

    If ``journalctl`` fails with the stored cursor (for example after the
    journal was vacuumed), the read restarts from the lookback window and skips
    entries at or before the newest one already processed (``last_ts``); the
    status then carries ``cursor_reset``. Not yet tested against a real journal.
    """
    counters = _counters(JOURNAL_COUNTERS)
    status: dict[str, Any] = {"source": "journal", "status": "ok", "events": 0, "truncated": False,
                              "cursor_reset": False, "parse": counters, "untrusted_examples": []}
    exe = shutil.which("journalctl", path="/usr/bin:/bin")
    if exe is None and runner is run_command_bounded:
        return [], cursor or {}, {**status, "status": "unavailable: journalctl not installed"}
    access = journal_access(roots)
    if access != "ok":
        detail = ("no system journal files" if access == "unavailable"
                  else "system journal not readable; add this user to systemd-journal or adm")
        return [], cursor or {}, {**status, "status": f"{access}: {detail}"}
    base = [exe or "journalctl", "--no-pager", "--output=json"]
    matches = [f"SYSLOG_IDENTIFIER={ident}" for ident in SSH_IDENTIFIERS]
    since = f"--since=@{int(now.timestamp()) - cfg['initial_lookback_seconds']}"
    resume = cursor.get("cursor") if cursor else None
    floor: float | None = None
    limits = (cfg["journal_timeout_seconds"], cfg["max_bytes_per_scan"])
    try:
        code, out, err = runner(base + ([f"--after-cursor={resume}"] if resume else [since]) + matches, *limits)
        if resume and code not in (0, None) and not out:
            status["cursor_reset"] = True
            floor = (cursor or {}).get("last_ts")
            code, out, err = runner(base + [since] + matches, *limits)
    except subprocess.TimeoutExpired:
        return [], cursor or {}, {**status, "status": "timeout"}
    except OSError as exc:
        return [], cursor or {}, {**status, "status": f"error: {exc.strerror}"}
    if code not in (0, None) and not out:
        lowered = err.lower()
        state = "permission_denied" if "permission" in lowered or "insufficient" in lowered else f"error: exit {code}"
        return [], cursor or {}, {**status, "status": state}
    if len(out) >= cfg["max_bytes_per_scan"]:
        status["truncated"] = True
    events: list[dict] = []
    new_cursor = dict(cursor or {})
    lines = out.split(b"\n")
    for index, raw in enumerate(lines):
        if not raw.strip():
            continue
        if len(raw) > MAX_LINE * 4:
            counters["oversized"] += 1
            continue
        try:
            entry = json.loads(raw)
        except ValueError:
            if not (status["truncated"] and index == len(lines) - 1):  # a capped read cuts its last line
                counters["malformed"] += 1
            continue
        if not isinstance(entry, dict):
            counters["malformed"] += 1
            continue
        counters["entries"] += 1
        entry_cursor = entry.get("__CURSOR")
        if isinstance(entry_cursor, str):
            new_cursor["cursor"] = entry_cursor
        msg = entry.get("MESSAGE")
        if isinstance(msg, list):  # journald encodes non-UTF-8 messages as byte arrays
            msg = bytes(b & 0xFF for b in msg if isinstance(b, int)).decode("utf-8", "replace")
        if not isinstance(msg, str) or entry.get("SYSLOG_IDENTIFIER") not in SSH_IDENTIFIERS:
            continue
        kind, event = classify_message(msg, allow_repeat=False)  # journald does not collapse repeats
        if event is None:
            if kind == "rejected":
                counters["rejected"] += 1
            continue
        try:
            ts = int(entry["__REALTIME_TIMESTAMP"]) / 1_000_000
        except (KeyError, ValueError, TypeError):
            counters["bad_timestamp"] += 1
            continue
        comm = entry.get("_COMM")  # set by journald from the sender's process, not by the sender
        if comm is None:
            counters["origin_unverified"] += 1
        elif comm not in SSH_IDENTIFIERS:
            counters["untrusted_origin"] += 1
            if len(status["untrusted_examples"]) < 5:
                status["untrusted_examples"].append({"comm": sanitize(comm, 32), "uid": sanitize(entry.get("_UID"), 12)})
            continue
        new_cursor["last_ts"] = max(new_cursor.get("last_ts", 0.0), ts)
        if floor is not None and ts <= floor:
            counters["already_counted"] += 1
            continue
        event["ts"] = ts
        event["id"] = f"journal:{entry_cursor}" if isinstance(entry_cursor, str) else None
        events.append(event)
    status["events"] = len(events)
    return events, new_cursor, status


def gather(cfg: dict, cursors: dict, now: datetime, runner: JournalRunner = run_command_bounded,
           roots: tuple[str, ...] = JOURNAL_ROOTS) -> tuple[list[dict], dict, list[dict]]:
    """Collect events from configured sources. 'auto' = first existing log file, else journal."""
    sources: list[str] = []
    for src in cfg["sources"]:
        if src == "auto":
            existing = [f for f in DEFAULT_FILES if os.path.exists(f)]
            sources.append(f"file:{existing[0]}" if existing else "journal")
        else:
            sources.append(src)
    events: list[dict] = []
    new_cursors = dict(cursors)
    statuses = []
    for src in dict.fromkeys(sources):
        if src == "journal":
            ev, cur, st = read_journal_source(cursors.get(src), cfg, now, runner, roots)
        else:
            ev, cur, st = read_file_source(src[len("file:"):], cursors.get(src), cfg, now)
        events.extend(ev)
        new_cursors[src] = cur
        statuses.append(st)
    events.sort(key=lambda e: e["ts"])
    return events, new_cursors, statuses


# ------------------------------------------------------------------ analysis

def _account_exists(name: str) -> bool:
    try:
        pwd.getpwnam(name)
        return True
    except (KeyError, ValueError, OSError):
        return False


def analyze(events: Iterable[dict], memory: dict, cfg: dict, now: datetime,
            account_exists: Callable[[str], bool] = _account_exists,
            stats: dict | None = None) -> list[dict]:
    """Apply event-time sliding-window thresholds. ``memory`` (from state) is updated in place.

    memory = {"recent": {ip: [failure timestamps]}, "alerted": {ip: end of last alerted window},
              "pending_invalid": {"ip|port": ts}}

    ``stats``, when given, receives counts of duplicates, future, late,
    out-of-order and evicted events, so that nothing is dropped silently.
    """
    threshold, window = cfg["failure_threshold"], cfg["window_seconds"]
    now_ts = now.timestamp()
    horizon = now_ts - window - cfg["max_lateness_seconds"]
    future_limit = now_ts + cfg["future_tolerance_seconds"]
    recent: dict[str, list[float]] = memory.setdefault("recent", {})
    alerted: dict[str, float] = memory.setdefault("alerted", {})
    pending: dict[str, float] = memory.setdefault("pending_invalid", {})
    st = {"received": 0, "duplicates": 0, "future": 0, "max_seconds_ahead": 0.0, "late": 0,
          "out_of_order": 0, "evicted": 0, "evicted_max_failures": 0}

    seen: set[str] = set()
    usable: list[dict] = []
    for e in events:
        st["received"] += 1
        ident = e.get("id")
        if ident is not None:
            if ident in seen:
                st["duplicates"] += 1
                continue
            seen.add(ident)
        if e["ts"] > future_limit:
            st["future"] += 1
            st["max_seconds_ahead"] = max(st["max_seconds_ahead"], round(e["ts"] - now_ts, 3))
            continue
        if e["ts"] < horizon:
            st["late"] += 1
        usable.append(e)
    usable.sort(key=lambda e: e["ts"])

    failed_conns = {(e["ip"], e["port"]) for e in usable if e["kind"] == "failed"}
    detail: dict[str, dict[str, Any]] = {}
    fresh: dict[str, list[tuple[float, int]]] = {}
    accepted: list[dict] = []
    for e in usable:
        conn = f"{e['ip']}|{e['port']}"
        count = int(e.get("count", 1))
        if e["kind"] == "invalid_user":
            if (e["ip"], e["port"]) in failed_conns:
                continue  # the "Failed ... invalid user" lines already count this connection
            pending[conn] = e["ts"]
        elif e["kind"] == "failed" and conn in pending:
            # An earlier scan counted this connection's "Invalid user" line; this line is the same attempt.
            del pending[conn]
            count -= 1
            if count <= 0:
                continue
        if e["kind"] in ("failed", "invalid_user"):
            info = detail.setdefault(e["ip"], {"valid_users": set(), "invalid_attempts": 0, "invalid_names": set()})
            fresh.setdefault(e["ip"], []).append((e["ts"], count))
            if e["invalid_user"]:
                info["invalid_attempts"] += count
                if cfg["record_invalid_usernames"]:
                    info["invalid_names"].add(sanitize(e["user"], 64))
            elif account_exists(e["user"]):
                info["valid_users"].add(e["user"])
        elif e["kind"] == "accepted":
            accepted.append(e)

    findings: list[dict] = []
    for e in accepted:
        ip = e["ip"]
        series = [(t, 1) for t in recent.get(ip, [])] + fresh.get(ip, [])
        prior = sum(n for t, n in series if e["ts"] - window <= t <= e["ts"])
        if prior:
            findings.append({
                "layer": "auth", "kind": "login_success_after_failures", "severity": "high",
                "source_ip": ip,
                "detail": {"user": sanitize(e["user"], 64), "failures_in_window": prior,
                           "window_seconds": window, "at": _iso(e["ts"]),
                           "note": "suspicious; not proof of compromise. Confirm with the account owner."},
            })

    for ip, new in fresh.items():
        old = recent.get(ip, [])
        if old:
            st["out_of_order"] += sum(n for t, n in new if t < old[-1])
        series = sorted([(t, 1, False) for t in old] + [(t, n, True) for t, n in new])
        found = _threshold_windows(series, threshold, window, alerted.get(ip))
        for first, last, count, _anchor in found:
            info = detail[ip]
            payload: dict[str, Any] = {
                "failures_in_window": count, "threshold": threshold, "window_seconds": window,
                "first": _iso(first), "last": _iso(last),
                "existing_accounts_targeted": sorted(info["valid_users"])[:10],
                "invalid_user_attempts": info["invalid_attempts"],
                "note": "suspicious activity, not a confirmed intrusion",
            }
            if cfg["record_invalid_usernames"]:
                payload["invalid_usernames_sample"] = sorted(info["invalid_names"])[:5]
            findings.append({"layer": "auth", "kind": "repeated_auth_failures", "severity": "medium",
                             "source_ip": ip, "detail": payload})
        if found:
            alerted[ip] = max([anchor for *_, anchor in found] + ([alerted[ip]] if ip in alerted else []))
        expanded = [t for t, n, _ in series for _ in range(min(n, threshold * 2))]
        kept = [t for t in expanded if t >= horizon][-threshold * 2:]
        if kept:
            recent[ip] = kept
        else:
            recent.pop(ip, None)

    for ip in list(recent):
        if ip not in fresh:
            kept = [t for t in recent[ip] if t >= horizon]
            if kept:
                recent[ip] = kept
            else:
                del recent[ip]
    for ip, ts in list(alerted.items()):
        if ts < horizon - window:
            del alerted[ip]
    for conn, ts in list(pending.items()):
        if ts < horizon:
            del pending[conn]
    _cap(recent, cfg["max_tracked_sources"], window, st)
    if len(pending) > cfg["max_tracked_sources"]:
        for conn in sorted(pending, key=pending.__getitem__)[: len(pending) - cfg["max_tracked_sources"]]:
            del pending[conn]

    findings += _analysis_findings(st, cfg, now_ts)
    if stats is not None:
        stats.update(st)
    return findings


def _threshold_windows(series: list[tuple[float, int, bool]], threshold: int, window: int,
                       last_alert: float | None) -> list[tuple[float, float, int, float]]:
    """Qualifying windows as (first, last, failures, anchor), at most one per episode.

    ``series`` is sorted (timestamp, weight, is_new). A window is the closed
    interval [t - window, t] ending at any event t; it qualifies when its total
    weight reaches ``threshold`` and it contains at least one new event (older
    windows were evaluated by earlier scans). A window ending within ``window``
    seconds of the window that raised an alert belongs to the same episode: it
    raises no new alert, but a busier one becomes the reported peak. The
    episode stays anchored on the alerting window (``anchor``, stored in memory
    as ``alerted``), so a rising attack cannot postpone the next alert.
    """
    alerts: list[list[float]] = []  # [peak first, peak last, peak failures, anchor]
    start = 0
    weight = 0
    new_weight = 0
    for t, n, is_new in series:
        weight += n
        new_weight += n if is_new else 0
        while series[start][0] < t - window:
            weight -= series[start][1]
            new_weight -= series[start][1] if series[start][2] else 0
            start += 1
        if weight < threshold or new_weight == 0:
            continue
        episode = next((a for a in alerts if abs(t - a[3]) <= window), None)
        if episode is not None:
            if weight > episode[2]:
                episode[0], episode[1], episode[2] = series[start][0], t, weight
            continue
        if last_alert is not None and abs(t - last_alert) <= window:
            continue
        alerts.append([series[start][0], t, weight, t])
    return [(a[0], a[1], int(a[2]), a[3]) for a in alerts]


def _cap(recent: dict[str, list[float]], limit: int, window: int, st: dict) -> None:
    """Bound remembered addresses. Evicts the least active first and counts what it drops."""
    excess = len(recent) - limit
    if excess <= 0:
        return

    def activity(ip: str) -> tuple[int, float]:
        series = recent[ip]
        return sum(1 for t in series if t >= series[-1] - window), series[-1]

    for ip in sorted(recent, key=activity)[:excess]:
        st["evicted"] += 1
        st["evicted_max_failures"] = max(st["evicted_max_failures"], activity(ip)[0])
        del recent[ip]


def _analysis_findings(st: dict, cfg: dict, now_ts: float) -> list[dict]:
    out: list[dict] = []
    if st["future"]:
        out.append({"layer": "auth", "kind": "auth_clock_anomaly", "severity": "low", "source_ip": None,
                    "detail": {"events_not_counted": st["future"], "max_seconds_ahead": st["max_seconds_ahead"],
                               "tolerance_seconds": cfg["future_tolerance_seconds"],
                               "note": "events dated in the future were not counted; check this host's clock "
                                       "and the log source's clock"}})
    if st["late"]:
        out.append({"layer": "auth", "kind": "auth_late_events", "severity": "low", "source_ip": None,
                    "detail": {"events": st["late"],
                               "older_than": _iso(now_ts - cfg["window_seconds"] - cfg["max_lateness_seconds"]),
                               "note": "events arrived after their neighbours could be forgotten; a threshold "
                                       "crossing that spans them may have been missed"}})
    if st["evicted"]:
        half = math.ceil(cfg["failure_threshold"] / 2)
        out.append({"layer": "auth", "kind": "auth_tracking_capacity_reached",
                    "severity": "medium" if st["evicted_max_failures"] >= half else "low", "source_ip": None,
                    "detail": {"addresses_dropped": st["evicted"],
                               "largest_dropped_count": st["evicted_max_failures"],
                               "limit": cfg["max_tracked_sources"],
                               "note": "more addresses than auth.max_tracked_sources; the least active were "
                                       "forgotten, so their failures no longer count toward a threshold"}})
    if st["duplicates"]:
        out.append({"layer": "auth", "kind": "auth_duplicate_events", "severity": "info", "source_ip": None,
                    "detail": {"events": st["duplicates"],
                               "note": "the same log positions were read twice (one file configured under two "
                                       "names?); they were counted once"}})
    return out


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat(timespec="seconds")


def source_findings(statuses: list[dict]) -> list[dict]:
    findings = []
    if not any(s["status"] == "ok" for s in statuses):
        findings.append({"layer": "auth", "kind": "auth_source_unavailable", "severity": "medium",
                         "source_ip": None,
                         "detail": {"sources": statuses,
                                    "note": "no authentication source could be read; zero failures "
                                            "means nothing here"}})
    for s in statuses:
        if s.get("truncated"):
            findings.append({"layer": "auth", "kind": "auth_read_truncated", "severity": "low",
                             "source_ip": None, "detail": {"source": s["source"]}})
        if s.get("rotation_gap"):
            findings.append({"layer": "auth", "kind": "auth_rotation_gap", "severity": "low",
                             "source_ip": None,
                             "detail": {"source": s["source"],
                                        "note": "the log was rotated or truncated and lines written just "
                                                "before that could not be read; failures in that gap were "
                                                "not counted"}})
        if s.get("cursor_reset"):
            findings.append({"layer": "auth", "kind": "auth_cursor_reset", "severity": "low", "source_ip": None,
                             "detail": {"source": s["source"],
                                        "note": "the stored journal position could not be used; reading resumed "
                                                "from the lookback window after the newest entry already "
                                                "processed. Entries in between may have been missed"}})
        parse = s.get("parse") or {}
        if parse.get("untrusted_origin"):
            findings.append({"layer": "auth", "kind": "auth_untrusted_origin", "severity": "medium",
                             "source_ip": None,
                             "detail": {"source": s["source"], "entries": parse["untrusted_origin"],
                                        "senders": s.get("untrusted_examples", []),
                                        "note": "entries that named sshd as their identifier were sent by another "
                                                "program and were not counted. A local user may be writing fake "
                                                "SSH log lines"}})
        lines = parse.get("lines", 0)
        problems = {k: parse[k] for k in ("bad_timestamp", "rejected", "oversized", "malformed", "unparsed")
                    if parse.get(k)}
        if lines and parse.get("unparsed", 0) == lines:
            findings.append({"layer": "auth", "kind": "auth_format_unrecognized", "severity": "medium",
                             "source_ip": None,
                             "detail": {"source": s["source"], "lines": lines,
                                        "note": "no line matched a supported syslog format, so SSH events in "
                                                "this source were not counted"}})
        elif problems:
            findings.append({"layer": "auth", "kind": "auth_parse_failures", "severity": "low", "source_ip": None,
                             "detail": {"source": s["source"], "counts": problems,
                                        "note": "these lines or entries could not be used; any failures in them "
                                                "were not counted"}})
    busy = [s for s in statuses if s["status"] == "ok" and s.get("events")]
    if any(s["source"] == "journal" for s in busy) and any(s["source"].startswith("file:") for s in busy):
        findings.append({"layer": "auth", "kind": "auth_sources_may_overlap", "severity": "info", "source_ip": None,
                         "detail": {"note": "both the journal and a log file supplied SSH events. If the file is "
                                            "written from the journal, each attempt is counted twice"}})
    return findings
