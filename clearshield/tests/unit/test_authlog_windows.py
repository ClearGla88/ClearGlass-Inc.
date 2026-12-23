"""Event-time windows, parse accounting, clock handling, dedupe and provenance (unit).

Added for the 1.0.0.dev2 hardening. Every input here is synthetic. The bugs
these tests pin down were reproduced against 1.0.0.dev1 before the fix: a
burst followed by one later failure in the same scan was missed (the window
was anchored at the scan's newest event), lines with unusable timestamps were
dropped without a trace, a flood of other addresses silently evicted a
partially counted attacker, year-less timestamps used today's DST offset, and
a journal entry written by logger(1) with SYSLOG_IDENTIFIER=sshd was counted.
"""

from __future__ import annotations

import itertools
import json
import os
import time
from datetime import datetime, timezone

import pytest

from clearshield_core import authlog
from clearshield_core.config import default_config

NOW = datetime(2026, 11, 30, 12, 0, 0, tzinfo=timezone.utc)
T0 = NOW.timestamp() - 3000


def cfg(**over):
    c = default_config()["auth"]
    c.update(over)
    return c


def fail(ip="203.0.113.9", ts=T0, port=50000, user="root", invalid=False, ident=None, count=1):
    e = {"kind": "failed", "ip": ip, "port": port, "user": user, "invalid_user": invalid, "ts": ts,
         "count": count}
    if ident is not None:
        e["id"] = ident
    return e


def kinds(findings):
    return [f["kind"] for f in findings]


def alerts(findings):
    return [f for f in findings if f["kind"] == "repeated_auth_failures"]


def yes(_user):
    return True


# ------------------------------------------------------------------ window semantics

def test_burst_followed_by_a_later_failure_in_the_same_scan_alerts():
    events = [fail(ts=T0 + i, port=i) for i in range(10)] + [fail(ts=T0 + 700, port=99)]
    found = alerts(authlog.analyze(events, {}, cfg(), NOW, yes))
    assert len(found) == 1
    d = found[0]["detail"]
    assert d["failures_in_window"] == 10
    assert d["first"] == authlog._iso(T0) and d["last"] == authlog._iso(T0 + 9)


@pytest.mark.parametrize("pattern", [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 700],                       # burst, then a straggler
    [0, 100, 200, 300, 400, 500, 600, 601, 602, 603, 604],     # slow start, fast finish
    [0, 50, 100, 650, 700, 750, 800, 850, 900, 950, 1000, 1250, 1300],
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],                             # ten at the same second
    [0, 120, 240, 360, 480, 600, 720, 840, 960, 1080],          # never 10 within 600 s
])
def test_alerts_do_not_depend_on_how_events_are_split_across_scans(pattern):
    events = [fail(ts=T0 + off, port=i, ident=f"f:{i}") for i, off in enumerate(pattern)]
    single = [(f["detail"]["first"], f["detail"]["failures_in_window"] >= 10)
              for f in alerts(authlog.analyze(events, {}, cfg(), NOW, yes))]
    for cuts in itertools.chain(itertools.combinations(range(1, len(events)), 1),
                                itertools.combinations(range(1, len(events)), 2)):
        mem: dict = {}
        found = []
        for lo, hi in zip((0,) + cuts, cuts + (len(events),)):
            found += alerts(authlog.analyze(events[lo:hi], mem, cfg(), NOW, yes))
        assert len(found) == len(single), cuts
        assert all(f["detail"]["failures_in_window"] >= 10 for f in found)


def test_window_is_closed_at_exactly_window_seconds():
    c = cfg(failure_threshold=3, window_seconds=10)
    at_edge = [fail(ts=T0, port=1), fail(ts=T0 + 5, port=2), fail(ts=T0 + 10, port=3)]
    assert len(alerts(authlog.analyze(at_edge, {}, c, NOW, yes))) == 1
    past_edge = [fail(ts=T0, port=1), fail(ts=T0 + 5, port=2), fail(ts=T0 + 10.001, port=3)]
    assert alerts(authlog.analyze(past_edge, {}, c, NOW, yes)) == []


def test_one_alert_per_episode_then_a_new_episode_alerts_again():
    mem: dict = {}
    first = [fail(ts=T0 + i, port=i) for i in range(10)]
    assert len(alerts(authlog.analyze(first, mem, cfg(), NOW, yes))) == 1
    same_episode = [fail(ts=T0 + 20 + i, port=100 + i) for i in range(10)]
    assert alerts(authlog.analyze(same_episode, mem, cfg(), NOW, yes)) == []
    later = [fail(ts=T0 + 700 + i, port=200 + i) for i in range(10)]
    assert len(alerts(authlog.analyze(later, mem, cfg(), NOW, yes))) == 1


def test_a_rising_attack_cannot_postpone_the_next_alert():
    # 10 failures, then a steadily faster stream. Each busier window becomes the reported
    # peak, but the episode stays anchored on the first alert, so the next alert still
    # comes once a qualifying window ends more than window_seconds after it.
    times = [T0 + i for i in range(10)] + [T0 + 10 + i * 0.5 for i in range(1400)]
    found = alerts(authlog.analyze([fail(ts=t, port=i % 60000 + 1) for i, t in enumerate(times)],
                                   {}, cfg(), NOW, yes))
    assert len(found) == 2
    assert found[0]["detail"]["failures_in_window"] > 10  # the peak, not just the crossing
    assert datetime.fromisoformat(found[1]["detail"]["last"]).timestamp() > T0 + 9 + 600


def test_a_late_event_completes_a_window_that_ends_at_an_old_event():
    mem: dict = {}
    authlog.analyze([fail(ts=T0 + i, port=i) for i in range(9)], mem, cfg(), NOW, yes)
    stats: dict = {}
    found = alerts(authlog.analyze([fail(ts=T0 - 5, port=77)], mem, cfg(), NOW, yes, stats))
    assert len(found) == 1 and found[0]["detail"]["failures_in_window"] == 10
    assert stats["out_of_order"] == 1


def test_events_beyond_the_lateness_bound_are_evaluated_and_reported():
    c = cfg(max_lateness_seconds=0)
    old = NOW.timestamp() - 600 - 50
    stats: dict = {}
    found = authlog.analyze([fail(ts=old)], {}, c, NOW, yes, stats)
    assert stats["late"] == 1 and "auth_late_events" in kinds(found)


def test_future_events_are_not_counted_and_are_reported():
    stats: dict = {}
    mem: dict = {}
    found = authlog.analyze([fail(ts=NOW.timestamp() + 3600, port=i) for i in range(10)], mem, cfg(), NOW, yes,
                            stats)
    assert alerts(found) == [] and stats["future"] == 10 and mem["recent"] == {}
    anomaly = [f for f in found if f["kind"] == "auth_clock_anomaly"][0]
    assert anomaly["detail"]["max_seconds_ahead"] == 3600.0
    within = authlog.analyze([fail(ts=NOW.timestamp() + 60)], {}, cfg(), NOW, yes)
    assert "auth_clock_anomaly" not in kinds(within)  # inside future_tolerance_seconds


# ------------------------------------------------------------------ duplicates and replay

def test_duplicate_positions_count_once():
    stats: dict = {}
    events = [fail(ts=T0 + i, port=i, ident=f"file:1:2:{i * 80}") for i in range(6)]
    found = authlog.analyze(events + events, {}, cfg(failure_threshold=7), NOW, yes, stats)
    assert stats["duplicates"] == 6 and alerts(found) == []
    assert [f["severity"] for f in found if f["kind"] == "auth_duplicate_events"] == ["info"]


def test_same_file_under_two_names_counts_once(tmp_path):
    log = tmp_path / "auth.log"
    stamp = "2026-11-30T11:50:00Z"
    log.write_text("".join(f"{stamp} host sshd[1]: Failed password for root from 203.0.113.9 port {p} ssh2\n"
                           for p in range(1, 6)))
    os.link(log, tmp_path / "auth-hardlink.log")
    c = cfg(sources=[f"file:{log}", f"file:{tmp_path / 'auth-hardlink.log'}"], failure_threshold=6)
    events, _, statuses = authlog.gather(c, {}, NOW)
    assert len(events) == 10 and all(s["status"] == "ok" for s in statuses)
    stats: dict = {}
    assert alerts(authlog.analyze(events, {}, c, NOW, yes, stats)) == []  # 5 real failures, not 10
    assert stats["duplicates"] == 5


def test_rotated_tail_and_new_file_events_are_not_mistaken_for_duplicates(tmp_path):
    log = tmp_path / "auth.log"
    line = "2026-11-30T11:59:{:02d}Z host sshd[1]: Failed password for root from 203.0.113.9 port {} ssh2\n"
    log.write_text(line.format(0, 1))
    _, cur, _ = authlog.read_file_source(str(log), None, cfg(), NOW)
    with open(log, "a") as fh:
        fh.write(line.format(1, 2))
    os.replace(log, tmp_path / "auth.log.1")
    log.write_text(line.format(2, 3))  # offset 0 in a new inode
    events, _, st = authlog.read_file_source(str(log), cur, cfg(), NOW)
    assert [e["port"] for e in events] == [2, 3] and len({e["id"] for e in events}) == 2
    stats: dict = {}
    authlog.analyze(events, {}, cfg(), NOW, yes, stats)
    assert stats["duplicates"] == 0


def test_invalid_user_pairing_survives_a_scan_boundary():
    inv = {"kind": "invalid_user", "ip": "203.0.113.9", "port": 7, "user": "zz", "invalid_user": True, "ts": T0}
    failed = fail(ts=T0 + 1, port=7, user="zz", invalid=True)
    one: dict = {}
    authlog.analyze([inv, failed], one, cfg(), NOW, lambda u: False)
    split: dict = {}
    authlog.analyze([inv], split, cfg(), NOW, lambda u: False)
    authlog.analyze([failed], split, cfg(), NOW, lambda u: False)
    assert len(one["recent"]["203.0.113.9"]) == len(split["recent"]["203.0.113.9"]) == 1


def test_repeated_message_reduction_counts_each_attempt(tmp_path):
    log = tmp_path / "auth.log"
    log.write_text(
        "2026-11-30T11:59:00Z host sshd[4]: Failed password for root from 203.0.113.9 port 22 ssh2\n"
        "2026-11-30T11:59:05Z host sshd[4]: message repeated 4 times: "
        "[ Failed password for root from 203.0.113.9 port 22 ssh2]\n")
    events, _, st = authlog.read_file_source(str(log), None, cfg(), NOW)
    assert [e["count"] for e in events] == [1, 4]
    assert len(alerts(authlog.analyze(events, {}, cfg(failure_threshold=5), NOW, yes))) == 1


def test_memory_is_bounded_even_for_huge_repeat_counts():
    mem: dict = {}
    authlog.analyze([fail(ts=T0, count=authlog.MAX_REPEAT)], mem, cfg(), NOW, yes)
    assert len(mem["recent"]["203.0.113.9"]) == 2 * cfg()["failure_threshold"]


# ------------------------------------------------------------------ parse accounting

def write_lines(path, lines):
    path.write_text("".join(line + "\n" for line in lines))


def test_unusable_lines_are_counted_and_reported(tmp_path):
    log = tmp_path / "auth.log"
    write_lines(log, [
        "Feb 30 10:00:00 host sshd[1]: Failed password for root from 198.51.100.4 port 2222 ssh2",  # bad date
        "2026-11-30T11:59:00Z host sshd[1]: Failed password for root from 999.1.1.1 port 22 ssh2",   # bad address
        "2026-11-30T11:59:00Z host sshd[1]: Connection closed by 198.51.100.4 port 22",              # not monitored
        "2026-11-30T11:59:00Z host CRON[2]: pam_unix(cron:session): session opened",                 # other program
        "this is not syslog at all",                                                                 # unparsed
        "2026-11-30T11:59:00Z host sshd[1]: Failed password for root from 203.0.113.9 port 9 ssh2",  # counted
        "x" * (authlog.MAX_LINE + 1),                                                                # oversized
    ])
    events, _, st = authlog.read_file_source(str(log), None, cfg(), NOW)
    assert [e["port"] for e in events] == [9]
    p = st["parse"]
    assert (p["lines"], p["bad_timestamp"], p["rejected"], p["not_monitored"], p["other_program"],
            p["unparsed"], p["oversized"]) == (7, 1, 1, 1, 1, 1, 1)
    found = [f for f in authlog.source_findings([st]) if f["kind"] == "auth_parse_failures"]
    assert found and found[0]["detail"]["counts"] == {"bad_timestamp": 1, "rejected": 1, "oversized": 1,
                                                      "unparsed": 1}


def test_an_unrecognised_log_format_is_medium_not_silence(tmp_path):
    log = tmp_path / "auth.log"
    write_lines(log, ['<38>1 2026-11-30T11:59:00Z host sshd 1 - - Failed password for root from 203.0.113.9 '
                      'port 9 ssh2'] * 3)
    _, _, st = authlog.read_file_source(str(log), None, cfg(), NOW)
    found = authlog.source_findings([st])
    assert [(f["kind"], f["severity"]) for f in found] == [("auth_format_unrecognized", "medium")]


def test_a_partial_line_is_read_once_after_it_is_completed(tmp_path):
    log = tmp_path / "auth.log"
    log.write_text("2026-11-30T11:59:00Z host sshd[1]: Failed password for root from 203.0.113.9 port 1")
    ev, cur, st = authlog.read_file_source(str(log), None, cfg(), NOW)
    assert ev == [] and cur["offset"] == 0 and st["parse"]["lines"] == 0
    with open(log, "a") as fh:
        fh.write(" ssh2\n")
    ev, cur, _ = authlog.read_file_source(str(log), cur, cfg(), NOW)
    assert [e["port"] for e in ev] == [1] and ev[0]["id"].endswith(":0")
    ev, _, _ = authlog.read_file_source(str(log), cur, cfg(), NOW)
    assert ev == []


def test_truncated_read_counts_the_skipped_partial_line(tmp_path):
    log = tmp_path / "auth.log"
    write_lines(log, [f"2026-11-30T11:59:00Z host sshd[1]: Failed password for root from 203.0.113.9 port {i} ssh2"
                      for i in range(1, 60)])
    _, _, st = authlog.read_file_source(str(log), None, cfg(max_bytes_per_scan=1024), NOW)
    assert st["truncated"] and st["parse"]["skipped_partial"] == 1


# ------------------------------------------------------------------ timestamps

@pytest.fixture
def toronto(monkeypatch):
    if not os.path.exists("/usr/share/zoneinfo/America/Toronto"):
        pytest.skip("tzdata for America/Toronto is not installed")
    monkeypatch.setenv("TZ", "America/Toronto")
    time.tzset()
    yield
    monkeypatch.undo()
    time.tzset()


def test_classic_timestamp_uses_the_dst_rules_of_its_own_date(toronto):
    now = datetime(2026, 11, 30, 17, 0, 0, tzinfo=timezone.utc)  # EST
    summer = authlog.parse_syslog_ts("Jul  1 12:00:00", now)
    winter = authlog.parse_syslog_ts("Nov 30 11:00:00", now)
    assert summer == datetime(2026, 7, 1, 16, 0, 0, tzinfo=timezone.utc).timestamp()   # EDT, UTC-4
    assert winter == datetime(2026, 11, 30, 16, 0, 0, tzinfo=timezone.utc).timestamp()  # EST, UTC-5


def test_year_inference_picks_the_nearest_year(toronto):
    jan = datetime(2029, 1, 10, 12, 0, 0, tzinfo=timezone.utc)
    leap = authlog.parse_syslog_ts("Feb 29 10:00:00", jan)
    assert datetime.fromtimestamp(leap).year == 2028  # 2029 has no Feb 29
    new_year = datetime(2027, 1, 1, 4, 30, 0, tzinfo=timezone.utc)  # 2026-12-31 23:30 EST
    ahead = authlog.parse_syslog_ts("Jan  1 00:10:00", new_year)
    assert datetime.fromtimestamp(ahead).year == 2027 and 0 < ahead - new_year.timestamp() < 3600


def test_unknown_month_names_and_impossible_dates_are_rejected():
    assert authlog.parse_syslog_ts("Foo  1 12:00:00", NOW) is None
    assert authlog.parse_syslog_ts("Feb 30 12:00:00", NOW) is None
    assert authlog.parse_syslog_ts("2026-13-01T00:00:00Z", NOW) is None


# ------------------------------------------------------------------ bounded memory

def test_a_flood_of_other_addresses_evicts_the_least_active_first_and_says_so():
    c = cfg(max_tracked_sources=100)
    mem: dict = {}
    authlog.analyze([fail(ip="192.0.2.66", ts=T0 + i, port=i) for i in range(9)], mem, c, NOW, yes)
    flood = [fail(ip=f"10.9.{n // 250}.{n % 250 + 1}", ts=T0 + 100 + n, port=n + 1) for n in range(100)]
    found = authlog.analyze(flood, mem, c, NOW, yes)
    assert "192.0.2.66" in mem["recent"] and len(mem["recent"]) == 100
    capacity = [f for f in found if f["kind"] == "auth_tracking_capacity_reached"][0]
    assert capacity["severity"] == "low" and capacity["detail"]["largest_dropped_count"] == 1


def test_evicting_an_address_close_to_the_threshold_is_medium():
    c = cfg(max_tracked_sources=1)
    found = authlog.analyze([fail(ip="192.0.2.1", ts=T0 + i, port=i) for i in range(6)]
                            + [fail(ip="192.0.2.2", ts=T0 + 50 + i, port=100 + i) for i in range(7)],
                            {}, c, NOW, yes)
    capacity = [f for f in found if f["kind"] == "auth_tracking_capacity_reached"][0]
    assert capacity["severity"] == "medium" and capacity["detail"]["largest_dropped_count"] == 6


# ------------------------------------------------------------------ journal provenance and cursor recovery

def journal_roots(tmp_path):
    d = tmp_path / "journal" / "machineid"
    d.mkdir(parents=True)
    (d / "system.journal").write_bytes(b"")
    return (str(tmp_path / "journal"),)


def entry(cursor, ts, port, comm="sshd", identifier="sshd", uid="0"):
    e = {"__CURSOR": cursor, "__REALTIME_TIMESTAMP": str(int(ts * 1e6)), "SYSLOG_IDENTIFIER": identifier,
         "_UID": uid, "MESSAGE": f"Failed password for root from 203.0.113.9 port {port} ssh2"}
    if comm is not None:
        e["_COMM"] = comm
    return e


def test_journal_entry_sent_by_another_program_is_excluded_and_reported(tmp_path):
    out = "\n".join(json.dumps(e) for e in [entry("c1", T0, 1), entry("c2", T0 + 1, 2, comm="logger", uid="1000"),
                                            entry("c3", T0 + 2, 3, comm=None)]).encode()
    ev, cur, st = authlog.read_journal_source(None, cfg(), NOW, lambda *a: (0, out, ""), journal_roots(tmp_path))
    assert [e["port"] for e in ev] == [1, 3] and cur["cursor"] == "c3"
    assert st["parse"]["untrusted_origin"] == 1 and st["parse"]["origin_unverified"] == 1
    found = [f for f in authlog.source_findings([st]) if f["kind"] == "auth_untrusted_origin"][0]
    assert found["severity"] == "medium" and found["detail"]["senders"] == [{"comm": "logger", "uid": "1000"}]


def test_journal_cursor_reset_resumes_after_the_newest_processed_entry(tmp_path):
    roots = journal_roots(tmp_path)
    calls = []

    def runner(argv, timeout, max_bytes):
        calls.append(argv)
        if any(a.startswith("--after-cursor=") for a in argv):
            return 1, b"", "Failed to seek to cursor: Invalid argument"
        body = [entry("c1", T0, 1), entry("c2", T0 + 10, 2), entry("c3", T0 + 20, 3)]
        return 0, "\n".join(json.dumps(e) for e in body).encode(), ""

    ev, cur, st = authlog.read_journal_source({"cursor": "gone", "last_ts": T0 + 10}, cfg(), NOW, runner, roots)
    assert st["cursor_reset"] and [e["port"] for e in ev] == [3]
    assert st["parse"]["already_counted"] == 2 and cur["cursor"] == "c3"
    assert any(a.startswith("--since=@") for a in calls[1])
    assert "auth_cursor_reset" in kinds(authlog.source_findings([st]))


def test_journal_replayed_entries_count_once(tmp_path):
    out = "\n".join(json.dumps(e) for e in [entry("c1", T0, 1)] * 3).encode()
    ev, _, _ = authlog.read_journal_source(None, cfg(), NOW, lambda *a: (0, out, ""), journal_roots(tmp_path))
    stats: dict = {}
    authlog.analyze(ev, {}, cfg(), NOW, yes, stats)
    assert len(ev) == 3 and stats["duplicates"] == 2


def test_a_journal_and_a_file_both_supplying_events_is_flagged_as_possible_overlap():
    statuses = [{"source": "journal", "status": "ok", "events": 3},
                {"source": "file:/var/log/auth.log", "status": "ok", "events": 3}]
    found = authlog.source_findings(statuses)
    assert [(f["kind"], f["severity"]) for f in found] == [("auth_sources_may_overlap", "info")]
