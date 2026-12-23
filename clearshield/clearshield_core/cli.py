"""Command-line interface. Run ``python3 clearshield.py --help``.

Commands kept from the v1 description: init, baseline, scan, verify, audio-wav.
Added: watch, checkpoint, rotate, purge, audio-live. See README.md,
"Command reference", for compatibility notes.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import os
import re
import sys
from collections import Counter
from datetime import datetime, timezone
from typing import Any

from . import __version__, audio_live, audit, authlog, config, fsutil, integrity, listeners, wavfile, witness
from .errors import (
    EXIT_ERROR,
    EXIT_FINDINGS,
    EXIT_INTEGRITY,
    EXIT_OK,
    ClearShieldError,
    ConfigError,
    IntegrityFailure,
    RetiredKeyState,
)
from .report import (
    actionable,
    emit_json,
    emit_lines,
    render_findings,
    sanitize,
    severity_counts,
    sort_findings,
)
from .state import load_state, new_state_data, save_state, state_path

DETECTION_NOTE = "Detection only: ClearShield blocked nothing, changed nothing it watches, and uploaded nothing."
WITNESS_NOTE = ("Detection only: ClearShield blocked nothing and changed nothing it watches. It sent one checkpoint "
                "statement (chain position and tag; no findings, paths or file data) to the configured witness.")
STREAM_FACTORY = audio_live.open_sounddevice  # replaced in tests with a simulated stream
WITNESS_TRANSPORT = witness.run_transport  # replaced in tests to simulate an unreachable witness
_SEGMENT_NAME = re.compile(r"\Aaudit-(\d{6})\.jsonl\Z")


def default_state_dir() -> str:
    env = os.environ.get("CLEARSHIELD_STATE_DIR")
    if env:
        return os.path.abspath(env)
    if os.geteuid() == 0:
        return "/var/lib/clearshield"
    base = os.environ.get("XDG_STATE_HOME") or os.path.join(os.path.expanduser("~"), ".local", "state")
    return os.path.join(base, "clearshield")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _fmt_db(value: float | None, silent_word: str = "silent") -> str:
    return silent_word if value is None else f"{value:.2f} dBFS"


def _confirm(args: argparse.Namespace, word: str, action: str) -> None:
    if getattr(args, "yes", False):
        return
    if sys.stdin.isatty():
        answer = input(f"Type {word} to {action}: ")
        if answer.strip() == word:
            return
        raise ClearShieldError("not confirmed; nothing was changed.")
    raise ClearShieldError(
        f"refusing to {action} without confirmation. Review the output above, then re-run with --yes."
    )


def _normalize_paths(paths: list[str]) -> list[str]:
    out = []
    for p in paths:
        if not p:
            raise ConfigError("watch paths must not be empty")
        if not os.path.isabs(p):
            print(f"clearshield: note: relative path {sanitize(p)!r} stored as {os.path.abspath(p)}",
                  file=sys.stderr)
        out.append(os.path.normpath(os.path.abspath(p)))
    return sorted(set(out))


class Session:
    """A locked, verified state directory: key, state, config, and audit head."""

    def __init__(self, state_dir: str) -> None:
        self.state_dir = state_dir
        self.notes: list[str] = []
        self._lock = fsutil.StateLock(state_dir)

    def __enter__(self) -> "Session":
        fsutil.check_private_dir(self.state_dir)
        self._lock.__enter__()
        try:
            self.keyring = audit.load_keyring(self.state_dir, repair=True)
            retired_state = False
            try:
                self.state = load_state(self.state_dir, self.keyring)
            except RetiredKeyState:
                # Legitimate only if 'rotate --new-key' stopped after swapping the key
                # and before signing state with the new one; checked below.
                if os.path.lexists(audit.log_path(self.state_dir)):
                    raise
                self.state = load_state(self.state_dir, self.keyring, allow_retired=True)
                retired_state = True
            self.cfg, self.cfg_sha = config.load_config(self.state_dir)
            self._finish_interrupted_rotation(retired_state)
            head, recovered = audit.reconcile_head(self.state_dir, self.keyring, self.state["audit_head"])
            self.log = audit.AuditLog(self.state_dir, self.keyring, head)
            if recovered:
                self.state["audit_head"] = head
                self.save()
                self.notes.append("accepted one audit record written by an interrupted command")
        except BaseException:
            self._lock.__exit__(None, None, None)
            raise
        return self

    def __exit__(self, *exc: object) -> None:
        self._lock.__exit__(*exc)

    def _finish_interrupted_rotation(self, retired_state: bool) -> None:
        head = self.state["audit_head"]
        unexplained = IntegrityFailure(
            "state.json is signed with a retired key and no interrupted key rotation explains it. "
            "Run 'verify --all' and preserve the state directory.")
        if os.path.lexists(audit.log_path(self.state_dir)):
            return
        archived = audit.archive_path(self.state_dir, head["segment"])
        if not os.path.isfile(archived):
            if retired_state:
                raise unexplained
            return  # reconcile_head reports the missing log
        last = audit.read_last_record(archived)
        if not (audit.check_record_tag(self.keyring, last) is None and last["type"] == "segment_end"
                and last["seq"] == head["seq"] and last["tag"] == head["tag"]):
            if retired_state:
                raise unexplained
            return
        wants_new_key = isinstance(last["data"], dict) and bool(last["data"].get("new_key"))
        if retired_state:
            # The key was already swapped: the segment must have asked for that, and been
            # closed with the key that is now retired.
            if not wants_new_key or last["kid"] == self.keyring.active_kid:
                raise unexplained
        elif wants_new_key and last["kid"] == self.keyring.active_kid:
            self.keyring = audit.rotate_key(self.state_dir, self.keyring)
        previous = audit.head_of(last, head["segment"])
        self.state["audit_head"] = audit.AuditLog.start_segment(
            self.state_dir, self.keyring, head["segment"] + 1, previous)
        self.save()
        self.notes.append(f"completed an interrupted rotation (started segment {head['segment'] + 1})")

    def record(self, rtype: str, data: dict) -> dict:
        rec = self.log.append(rtype, data)
        self.state["audit_head"] = self.log.head
        return rec

    def save(self) -> None:
        save_state(self.state_dir, self.keyring, self.state)


def _print_notes(session: Session) -> None:
    for note in session.notes:
        print(f"clearshield: note: {note}", file=sys.stderr)


# ------------------------------------------------------------------- witness helpers

NOT_ANCHORED_NOTE = ("no witness is configured: truncation or rollback of this history cannot be detected from "
                     "this host. See WITNESS.md")


def _host_witness(s: "Session") -> dict:
    ws = s.state.setdefault("witness", {})
    if not ws.get("stream"):
        ws["stream"] = witness.new_stream_id()
    return ws


def _submit_head(s: "Session") -> tuple[dict, dict | None, str | None]:
    """Record a statement record, submit the head that includes it, record the outcome.

    The outcome record is anchored by the next submission, not this one.
    """
    wcfg = s.cfg["checkpoint"]["witness"]
    ws = _host_witness(s)
    s.record("witness_statement", {"stream": ws["stream"]})
    s.save()  # crash recovery accepts a log at most one record ahead of state; the submission can be slow
    statement = witness.make_statement(ws["stream"], s.log.head, wcfg["host_label"], audit.utc_now())
    receipt, error = witness.submit(statement, wcfg["command"], wcfg["timeout_seconds"], WITNESS_TRANSPORT)
    ws["last_attempt_at"] = statement["issued_at"]
    if receipt is None:
        ws["consecutive_failures"] = ws.get("consecutive_failures", 0) + 1
        ws["last_error"] = error
        ws["pending"] = {k: statement[k] for k in ("segment", "seq", "tag")}
        s.record("witness_submit_failed", {"segment": statement["segment"], "seq": statement["seq"],
                                           "error": error})
        return statement, None, error
    kept = witness.describe_receipt(receipt)
    ws["last_receipt"] = kept
    if receipt["status"] in ("accepted", "duplicate"):
        ws.update({"last_success_at": statement["issued_at"], "consecutive_failures": 0, "last_error": None,
                   "pending": None,
                   "last_witnessed": {"segment": statement["segment"], "seq": statement["seq"],
                                      "tag": statement["tag"], "received_at": receipt.get("received_at"),
                                      "witness": receipt.get("witness")}})
    else:
        ws["last_error"] = f"rejected by the witness: {receipt.get('reason')}"
    s.record("witness_receipt", kept)
    return statement, receipt, None


def _anchoring(s: "Session", receipt: dict | None, error: str | None, now: datetime) -> tuple[dict, list[dict]]:
    """Layer summary and findings describing how far this host's history is independently anchored."""
    wcfg = s.cfg["checkpoint"]["witness"]
    if not wcfg["enabled"]:
        return {"status": "not_configured", "note": NOT_ANCHORED_NOTE}, []
    ws = s.state.get("witness") or {}
    findings: list[dict] = []
    if error is not None:
        status = "submission_failed"
        findings.append({"layer": "anchoring", "kind": "witness_submission_failed", "severity": "medium",
                         "detail": {"error": error, "consecutive_failures": ws.get("consecutive_failures"),
                                    "note": "this history is not yet anchored off the host; the next successful "
                                            "submission covers it"}})
    elif receipt is not None and receipt["status"] == "rejected":
        status = "rejected"
        findings.append({"layer": "anchoring", "kind": "witness_rejected_checkpoint", "severity": "high",
                         "detail": {"reason": receipt.get("reason"), "witness_seq": receipt.get("witness_seq"),
                                    "note": "the witness already holds a later or different head for this "
                                            "host: history here may have been rolled back or rewritten, or "
                                            "the state directory was restored from a backup. Preserve the "
                                            "state directory and compare it with a witness export"}})
    else:
        status = "witnessed" if receipt is not None else "not_submitted"
    last = ws.get("last_success_at")
    if last and (now - datetime.fromisoformat(last)).total_seconds() > wcfg["max_age_seconds"]:
        findings.append({"layer": "anchoring", "kind": "witness_stale", "severity": "medium",
                         "detail": {"last_success_by_host_clock": last, "max_age_seconds": wcfg["max_age_seconds"],
                                    "note": "no checkpoint has reached the witness recently (this host's clock "
                                            "and records; the witness's own times are authoritative)"}})
    return {"status": status, "last_witnessed": ws.get("last_witnessed"),
            "note": "advisory: this host's own record. Proof needs 'verify --witness-export'"}, findings


# ------------------------------------------------------------------- commands

def cmd_init(args: argparse.Namespace) -> int:
    sd = args.state_dir
    if os.path.lexists(state_path(sd)):
        raise ConfigError(f"already initialized at {sd}. Use 'watch --add PATH' to watch more files.")
    watch = _normalize_paths(args.watch)
    parent = os.path.dirname(sd)
    if parent:
        os.makedirs(parent, mode=0o700, exist_ok=True)
    fsutil.make_private_dir(sd)
    with fsutil.StateLock(sd):
        for leftover in (audit.active_key_path(sd), config.config_path(sd), audit.log_path(sd)):
            if os.path.lexists(leftover):
                raise ConfigError(
                    f"{leftover} exists but there is no state file: an earlier init was interrupted. "
                    f"Inspect {sd}, remove it if it holds nothing you need, then run init again.")
        key = audit.generate_key(sd)
        keyring = audit.Keyring(key, {})
        config.write_default_config(sd)
        head = audit.AuditLog.start_segment(sd, keyring, 1, None)
        log = audit.AuditLog(sd, keyring, head)
        rec = log.append("initialized", {"version": __version__, "watch": watch, "uid": os.geteuid()})
        save_state(sd, keyring, new_state_data(watch, log.head, rec["ts"]))
    if args.json:
        emit_json({"initialized": sd, "watch": watch, "key_id": keyring.active_kid})
        return EXIT_OK
    emit_lines([
        f"ClearShield initialized at {sd}",
        f"  key:      {audit.active_key_path(sd)} (0600). Back it up offline; without it nothing can be verified.",
        f"  config:   {config.config_path(sd)} (conservative defaults; live microphone disabled)",
        f"  watching: {len(watch)} path(s)" + ("" if watch else " - add some with 'watch --add PATH'"),
        "Next: confirm this host is in a known-good state, then run 'baseline'.",
    ])
    return EXIT_OK


def cmd_watch(args: argparse.Namespace) -> int:
    with Session(args.state_dir) as s:
        _print_notes(s)
        current = set(s.state["watch"])
        added = [p for p in _normalize_paths(args.add) if p not in current]
        removed = [p for p in _normalize_paths(args.remove) if p in current]
        if added or removed:
            s.state["watch"] = sorted((current | set(added)) - set(removed))
            s.record("watch_changed", {"added": added, "removed": removed})
            s.save()
        watch = s.state["watch"]
    if args.json:
        emit_json({"watch": watch, "added": added, "removed": removed})
    else:
        lines = [f"Watching {len(watch)} path(s):"] + [f"  {sanitize(p, 400)}" for p in watch]
        if added or removed:
            lines.append("Changes take effect in scans now; approve them into the baseline with "
                         "'baseline --replace'.")
        emit_lines(lines)
    return EXIT_OK


def _collect_listeners(cfg: dict) -> dict:
    lc = cfg["listeners"]
    return listeners.collect("/proc", lc["attribute_processes"], lc["attribution_time_budget_seconds"])


def _baseline_id(files: dict, listener_ids: list[str]) -> str:
    return hashlib.sha256(audit.canonical({"files": files, "listeners": listener_ids})).hexdigest()[:16]


def cmd_baseline(args: argparse.Namespace) -> int:
    with Session(args.state_dir) as s:
        _print_notes(s)
        old = s.state["baseline"]
        if old and not args.replace:
            raise ClearShieldError(
                f"a baseline already exists (id {old['id']}, approved {old['approved_at']}). "
                "Use 'baseline --replace' to review differences and replace it.")
        if args.replace and not old:
            raise ClearShieldError("there is no baseline to replace; run 'baseline' first.")
        watch = s.state["watch"]
        files = integrity.snapshot_all(watch, s.cfg["integrity"]["max_file_bytes"])
        current_listeners = (_collect_listeners(s.cfg) if s.cfg["listeners"]["enabled"]
                             else {"listeners": [], "sources": {}})
        listener_ids = [entry["id"] for entry in current_listeners["listeners"]]
        status_counts = Counter(snap["status"] for snap in files.values())
        lines = [f"Baseline candidate: {len(files)} watched path(s), {len(listener_ids)} TCP listener(s)."]
        problems = {p: snap for p, snap in files.items() if snap["status"] not in ("ok", "missing")}
        for path, snap in problems.items():
            lines.append(f"  warning: {sanitize(path, 300)} is {snap['status']}: "
                         f"{sanitize(snap.get('error', ''), 200)}")
        diff: list[dict] = []
        if args.replace:
            diff = (integrity.compare(old["files"], watch, files)
                    + listeners.compare(old["listeners"], current_listeners, [],
                                        old.get("listener_owners")))
            lines.append(f"Differences from baseline {old['id']}: {len(diff)}")
            lines += render_findings(diff) or ["  (none)"]
        lines.append("Approve only if this host is in a known-good state: ClearShield cannot tell "
                     "whether these files were already altered.")
        if not args.json:
            emit_lines(lines)
        if args.replace:
            _confirm(args, "REPLACE", "replace the approved baseline")
        new = {"files": files, "listeners": listener_ids,
               "listener_owners": listeners.owner_map(current_listeners), "config_sha256": s.cfg_sha,
               "approved_at": audit.utc_now(), "approved_uid": os.geteuid()}
        new["id"] = _baseline_id(files, listener_ids)
        s.state["previous_baseline"] = old
        s.state["baseline"] = new
        s.record("baseline_approved", {
            "id": new["id"], "files": len(files), "listeners": len(listener_ids),
            "file_status_counts": dict(status_counts), "replaced": old["id"] if old else None,
            "differences": len(diff),
        })
        s.save()
    if args.json:
        emit_json({"baseline_id": new["id"], "files": len(files), "listeners": len(listener_ids),
                   "replaced": old["id"] if old else None, "differences": sort_findings(diff),
                   "file_problems": [{"path": p, "status": snap["status"], "error": snap.get("error")}
                                     for p, snap in problems.items()]})
    else:
        emit_lines([f"Baseline {new['id']} approved and recorded in the audit log."])
    return EXIT_OK


def cmd_scan(args: argparse.Namespace) -> int:
    with Session(args.state_dir) as s:
        _print_notes(s)
        base = s.state["baseline"]
        if not base:
            raise ClearShieldError("no approved baseline; run 'baseline' first.")
        cfg = s.cfg
        findings: list[dict] = []
        layers: dict[str, Any] = {}
        now = _now()

        if not args.no_integrity:
            current = integrity.snapshot_all(s.state["watch"], cfg["integrity"]["max_file_bytes"])
            found = integrity.compare(base["files"], s.state["watch"], current)
            findings += found
            layers["integrity"] = {"watched": len(s.state["watch"]), "findings": len(found)}
        if base.get("config_sha256") != s.cfg_sha:
            findings.append({"layer": "config", "kind": "config_changed_since_baseline", "severity": "low",
                             "path": config.config_path(s.state_dir),
                             "detail": {"note": "thresholds or sources differ from the approved baseline"}})

        if cfg["listeners"]["enabled"] and not args.no_listeners:
            try:
                allow = listeners.parse_allow(cfg["listeners"]["allow"])
            except ValueError as exc:
                raise ConfigError(str(exc)) from None
            current_l = _collect_listeners(cfg)
            found = listeners.compare(base["listeners"], current_l, allow, base.get("listener_owners"))
            findings += found
            layers["listeners"] = {"count": len(current_l["listeners"]), "sources": current_l["sources"],
                                   "attribution": current_l["attribution"],
                                   "malformed_lines": current_l["malformed_lines"],
                                   "namespace": current_l["namespace"]}

        if cfg["auth"]["enabled"] and not args.no_auth:
            auth_state = s.state["auth"]
            events, cursors, statuses = authlog.gather(cfg["auth"], auth_state["cursors"], now)
            analysis: dict = {}
            found = (authlog.analyze(events, auth_state, cfg["auth"], now, stats=analysis)
                     + authlog.source_findings(statuses))
            auth_state["cursors"] = cursors
            findings += found
            layers["auth"] = {"sources": statuses, "events": len(events), "analysis": analysis}

        try:
            log_size = os.path.getsize(audit.log_path(s.state_dir))
        except OSError:
            log_size = 0
        if log_size > cfg["audit"]["max_log_bytes"]:
            findings.append({"layer": "audit", "kind": "audit_log_large", "severity": "low",
                             "path": audit.log_path(s.state_dir),
                             "detail": {"bytes": log_size, "note": "run 'rotate' to start a new segment"}})
        findings += _storage_findings(s.state_dir, cfg["audit"], log_size)

        findings = sort_findings(findings)
        cap = cfg["audit"]["max_findings_per_record"]
        counts = severity_counts(findings)
        s.record("scan", {"counts": counts, "findings": findings[:cap],
                          "findings_truncated": len(findings) > cap, "layers": layers,
                          "baseline_id": base["id"]})
        s.save()  # before any further record: the log may be at most one record ahead of state
        receipt = error = None
        wcfg = cfg["checkpoint"]["witness"]
        if wcfg["enabled"] and wcfg["submit_on_scan"]:
            _, receipt, error = _submit_head(s)
        layers["anchoring"], anchor_findings = _anchoring(s, receipt, error, now)
        s.save()
        if anchor_findings:
            findings = sort_findings(findings + anchor_findings)
            counts = severity_counts(findings)
        scanned_at = now.isoformat(timespec="seconds")

    code = EXIT_FINDINGS if actionable(findings) else EXIT_OK
    if args.json:
        emit_json({"scanned_at": scanned_at, "baseline_id": base["id"], "counts": counts,
                   "findings": findings, "layers": layers, "exit_code": code})
        return code
    lines = [f"ClearShield scan {scanned_at} (baseline {base['id']})"]
    if "integrity" in layers:
        lines.append(f"  integrity: {layers['integrity']['watched']} watched path(s)")
    if "listeners" in layers:
        src = ", ".join(f"{k} {v}" for k, v in layers["listeners"]["sources"].items())
        lines.append(f"  listeners: {layers['listeners']['count']} TCP listener(s) [{src}]")
    if "auth" in layers:
        for st in layers["auth"]["sources"]:
            lines.append(f"  auth: {sanitize(st['source'], 200)} {st['status']}, {st['events']} event(s)")
    anchoring = layers["anchoring"]
    lines.append(f"  anchoring: {anchoring['status'].replace('_', ' ')}"
                 + (f" (segment {anchoring['last_witnessed']['segment']} seq {anchoring['last_witnessed']['seq']})"
                    if anchoring.get("last_witnessed") else ""))
    shown = [f for f in findings if f["severity"] != "info" or args.verbose]
    hidden = len(findings) - len(shown)
    summary = ", ".join(f"{k} {v}" for k, v in counts.items() if v)
    lines.append(f"Findings: {summary or 'none'}" + (f" ({hidden} info hidden; --verbose shows them)" if hidden else ""))
    lines += render_findings(shown)
    lines.append(WITNESS_NOTE if layers["anchoring"]["status"] in ("witnessed", "rejected", "submission_failed")
                 else DETECTION_NOTE)
    emit_lines(lines)
    return code


def _storage_findings(sd: str, acfg: dict, log_size: int) -> list[dict]:
    """Bounded storage is enforced by alerting, never by deleting evidence on ClearShield's own initiative."""
    out: list[dict] = []
    total = log_size + sum(os.path.getsize(p) for p in _archived_segments(sd).values() if os.path.isfile(p))
    if total > acfg["max_total_bytes"]:
        out.append({"layer": "audit", "kind": "audit_storage_limit_reached", "severity": "medium", "path": sd,
                    "detail": {"bytes": total, "limit": acfg["max_total_bytes"],
                               "note": "ClearShield never deletes audit history by itself; review and 'purge' "
                                       "archived segments that are no longer needed"}})
    try:
        vfs = os.statvfs(sd)
        free = vfs.f_bavail * vfs.f_frsize
    except OSError:
        free = None
    if free is not None and free < acfg["min_free_bytes"]:
        out.append({"layer": "audit", "kind": "audit_low_disk_space", "severity": "medium", "path": sd,
                    "detail": {"free_bytes": free, "minimum": acfg["min_free_bytes"],
                               "note": "a full disk interrupts audit writes; an interrupted write is repaired "
                                       "with 'recover', which keeps the damaged bytes in quarantine/"}})
    return out


def _archived_segments(sd: str) -> dict[int, str]:
    found: dict[int, str] = {}
    adir = audit.archive_dir(sd)
    if os.path.isdir(adir):
        for name in os.listdir(adir):
            m = _SEGMENT_NAME.match(name)
            if m:
                found[int(m.group(1))] = os.path.join(adir, name)
    return found


def _find_record(path: str, seq: int) -> tuple[dict | None, int]:
    """Return (record with this seq or None, last seq seen)."""
    last = -1
    for _, raw, complete in audit.iter_lines(path):
        if not complete:
            break
        try:
            rec = json.loads(raw)
        except ValueError:
            break
        if not isinstance(rec, dict) or not isinstance(rec.get("seq"), int):
            break
        last = rec["seq"]
        if rec["seq"] == seq:
            return rec, last
    return None, last


def _segment_end_new_key(record: dict | None) -> bool:
    return bool(record and record.get("type") == "segment_end" and isinstance(record.get("data"), dict)
                and record["data"].get("new_key"))


def _chain_checks(sd: str, keyring: audit.Keyring, state: dict | None,
                  include_archived: bool) -> tuple[list[dict], dict, int | None]:
    """Verify the active segment and, optionally, every archived segment before it.

    Besides each segment's own chain, this enforces key succession: a segment keeps
    the previous segment's key unless that segment ended with a recorded key
    rotation; a retired key never signs a later segment; the active segment uses the
    active key. Without these rules, anyone holding a retired (leaked) key could
    forge segments written after the rotation.
    """
    checks: list[dict] = []

    def check(name: str, ok: bool, detail: str) -> None:
        checks.append({"check": name, "ok": ok, "detail": detail})

    active = audit.log_path(sd)
    result = audit.verify_file(active, keyring)
    active_segment = None
    if result["first"] is not None:
        active_segment = (result["first"].get("data") or {}).get("segment")
    prev_kid: str | None = None
    prev_new_key = False
    retired_kids: set[str] = set()

    def succession(kid: str) -> str | None:
        if prev_kid is not None and prev_new_key:
            retired_kids.add(prev_kid)
        if kid in retired_kids:
            return f"signed with key {kid}, which an earlier segment retired"
        if prev_kid is not None and not prev_new_key and kid != prev_kid:
            return f"key changed from {prev_kid} to {kid} without a recorded key rotation"
        return None

    if include_archived:
        archived = _archived_segments(sd)
        purged = {p["segment"]: p for p in (state or {}).get("purged_segments", [])}
        last_seg = active_segment or (max(archived) + 1 if archived else 1)
        expect_prev: str | None = audit.GENESIS
        for seg in range(1, last_seg):
            if seg in archived:
                r = audit.verify_file(archived[seg], keyring, expect_prev)
                ok = r["ok"]
                detail = f"ok, {r['records']} records" if ok else f"line {r['error']['line']}: {r['error']['reason']}"
                if ok:
                    problem = succession(r["first"]["kid"])
                    if problem:
                        ok, detail = False, problem
                    prev_kid, prev_new_key = r["last"]["kid"], _segment_end_new_key(r["last"])
                else:
                    prev_kid, prev_new_key = None, False
                check(f"archived segment {seg}", ok, detail)
                expect_prev = r["last"]["tag"] if r["ok"] else None
            elif seg in purged:
                check(f"archived segment {seg}", True, f"purged by operator at {purged[seg].get('purged_at')}")
                expect_prev = purged[seg]["last_tag"]
                prev_kid, prev_new_key = purged[seg].get("kid"), bool(purged[seg].get("new_key"))
            else:
                check(f"archived segment {seg}", False, "missing and not recorded as purged")
                expect_prev, prev_kid, prev_new_key = None, None, False
        result = audit.verify_file(active, keyring, expect_prev)
    ok = result["ok"]
    detail = (f"ok, {result['records']} records" if ok
              else f"line {result['error']['line']}: {result['error']['reason']}")
    if ok:
        kid = result["first"]["kid"]
        problem = succession(kid) if include_archived else None
        if problem:
            ok, detail = False, problem
        elif kid != keyring.active_kid:
            ok, detail = False, f"signed with key {kid}, not the active key {keyring.active_kid}"
    check(f"active segment {active_segment if active_segment is not None else '?'} (audit.jsonl)", ok, detail)
    return checks, result, active_segment


def _witness_checks(sd: str, state: dict | None, export_path: str, key_path: str | None,
                    active_segment: int | None, result: dict, max_age: int | None) -> list[dict]:
    """Compare this host's log with checkpoints held by the witness (auditor side)."""
    out: list[dict] = []

    def check(name: str, ok: bool, detail: str, warning: bool = False) -> None:
        out.append({"check": name, "ok": ok, "detail": detail, "warning": warning})

    try:
        with open(export_path, "rb") as fh:
            raw = fh.read(witness.MAX_EXPORT_BYTES + 1)
    except OSError as exc:
        raise ClearShieldError(f"cannot read witness export: {exc.strerror}") from None
    data = witness.parse_export(raw)
    if key_path:
        ok = witness.export_authentic(data, witness.read_witness_key(key_path))
        check("witness export authentication", ok, "authenticated with the witness key" if ok
              else "tag mismatch: the export was modified, or this is not the witness's key")
    else:
        check("witness export authentication", True, "not checked (no --witness-key): rely on this export only "
              "if you took it from the witness yourself", warning=True)
    local_stream = ((state or {}).get("witness") or {}).get("stream")
    if local_stream is None:
        check("witness stream", True, "this host has no recorded stream id (state unavailable or never "
              "submitted); the export is compared as given", warning=True)
    elif data["stream"] != local_stream:
        check("witness stream", False, f"export is for stream {data['stream'][:12]}..., this host's stream is "
              f"{local_stream[:12]}...")
        return out
    archived = _archived_segments(sd)
    purged = {p["segment"]: p for p in (state or {}).get("purged_segments", [])}
    checkpoints = sorted(data["checkpoints"], key=lambda c: (c["segment"], c["seq"]))
    problems: list[str] = []
    unverifiable = 0
    for cp in checkpoints:
        seg, seq = cp["segment"], cp["seq"]
        if seg == active_segment:
            path = audit.log_path(sd)
        elif seg in archived:
            path = archived[seg]
        elif seg in purged:
            if seq == purged[seg].get("last_seq"):
                if purged[seg].get("last_tag") != cp["tag"]:
                    problems.append(f"segment {seg} seq {seq}: purge record's final tag differs from the "
                                    "witnessed head")
            else:
                unverifiable += 1
            continue
        else:
            problems.append(f"segment {seg} (witnessed up to seq {seq}) is missing and not recorded as purged")
            continue
        rec, last_seq = _find_record(path, seq)
        if rec is None:
            problems.append(f"segment {seg}: the log ends at seq {last_seq} but the witness holds seq {seq}: "
                            "truncated or rolled back")
        elif rec.get("tag") != cp["tag"]:
            problems.append(f"segment {seg} seq {seq}: the record differs from the witnessed head: history "
                            "was rewritten (needs the key)")
    detail = "; ".join(problems[:3]) if problems else f"all {len(checkpoints)} found unchanged in the local log"
    if unverifiable and not problems:
        detail += f" ({unverifiable} inside purged segments could not be compared)"
    check(f"witnessed checkpoints ({len(checkpoints)})", not problems, detail)
    others = data.get("other_streams_same_host") or []
    live = [o for o in others if not o.get("retired_by_operator")]
    if live:
        check("other streams for this host", False, f"the witness also accepted {len(live)} other stream(s) under "
              "the same host label without an operator 'unbind': this history may have been restarted to leave "
              "witnessed records behind")
    elif others:
        check("other streams for this host", True, f"{len(others)} earlier stream(s) for this host label were "
              "retired by the witness operator ('witness unbind')", warning=True)
    if data["rejections"]:
        reasons = sorted({str(r.get("reason")) for r in data["rejections"]})
        check("witness rejections", False, f"{len(data['rejections'])} statement(s) refused by the witness "
              f"({', '.join(reasons)}): a rollback, a restore from backup, or two diverging copies of this state")
    latest = checkpoints[-1] if checkpoints else None
    local = ((active_segment, result["last"]["seq"])
             if result["last"] is not None and active_segment is not None else None)
    if latest is None:
        check("independent anchoring", True, "the witness holds no checkpoint for this stream: nothing here is "
              "independently anchored", warning=True)
    elif local is None:
        check("independent anchoring", False, "the active segment could not be read, so it cannot be compared "
              "with the witness")
    elif local < (latest["segment"], latest["seq"]):
        check("independent anchoring", False, f"the local log ends at segment {local[0]} seq {local[1]}, before "
              f"the newest witnessed head (segment {latest['segment']} seq {latest['seq']})")
    elif local > (latest["segment"], latest["seq"]):
        newer = local[1] - latest["seq"] if latest["segment"] == local[0] else None
        check("independent anchoring", True, f"anchored through segment {latest['segment']} seq {latest['seq']}; "
              + (f"the {newer} newer record(s)" if newer is not None else "records in later segments")
              + " are NOT independently anchored", warning=True)
    else:
        check("independent anchoring", True, f"the newest record (segment {latest['segment']} seq "
              f"{latest['seq']}) is witnessed")
    if latest is not None and max_age:
        try:
            age = (datetime.fromisoformat(data["exported_at"])
                   - datetime.fromisoformat(latest["received_at"])).total_seconds()
        except (KeyError, TypeError, ValueError):
            age = None
        if age is None:
            check("witness freshness", True, "export lacks usable witness times", warning=True)
        elif age > max_age:
            check("witness freshness", True, f"the newest checkpoint reached the witness {int(age)} s before this "
                  f"export (limit {max_age} s, witness clock): submissions stopped or are failing", warning=True)
    return out


def cmd_verify(args: argparse.Namespace) -> int:
    sd = args.state_dir
    fsutil.check_private_dir(sd)
    checks: list[dict] = []

    def check(name: str, ok: bool, detail: str) -> None:
        checks.append({"check": name, "ok": ok, "detail": detail})

    with fsutil.StateLock(sd):
        keyring = audit.load_keyring(sd)
        state: dict | None = None
        try:
            state = load_state(sd, keyring)
            check("state file authentication", True, "authenticated")
        except IntegrityFailure as exc:
            check("state file authentication", False, str(exc))

        chain, result, active_segment = _chain_checks(sd, keyring, state, args.all)
        checks += chain
        active = audit.log_path(sd)

        if state is not None and result["last"] is not None:
            head = state["audit_head"]
            last = result["last"]
            if last["seq"] == head["seq"] and last["tag"] == head["tag"]:
                check("log head matches state", True, f"seq {last['seq']}")
            elif last["seq"] == head["seq"] + 1 and last["prev"] == head["tag"]:
                check("log head matches state", True,
                      "log is one record ahead (interrupted command); the next command reconciles it")
            else:
                check("log head matches state", False,
                      f"log ends at seq {last['seq']}, state expects seq {head['seq']}: "
                      "truncation, rollback, or tampering")

        try:
            wcfg: dict | None = config.load_config(sd)[0]["checkpoint"]["witness"]
        except ClearShieldError:
            wcfg = None
        if args.witness_export:
            checks += _witness_checks(sd, state, args.witness_export, args.witness_key, active_segment, result,
                                      wcfg["max_age_seconds"] if wcfg else None)
        elif wcfg is None or not wcfg["enabled"]:
            checks.append({"check": "independent anchoring", "ok": True, "warning": True,
                           "detail": "none: " + NOT_ANCHORED_NOTE})
        else:
            last = ((state or {}).get("witness") or {}).get("last_witnessed")
            checks.append({"check": "independent anchoring", "ok": True, "warning": True,
                           "detail": (f"this host recorded segment {last['segment']} seq {last['seq']} as witnessed "
                                      f"at {last['received_at']}" if last else "no checkpoint has been witnessed")
                           + "; advisory only. Prove it with 'verify --witness-export'"})

        if args.checkpoint:
            try:
                with open(args.checkpoint, "rb") as fh:
                    raw = fh.read(1 << 20)
            except OSError as exc:
                raise ClearShieldError(f"cannot read checkpoint: {exc.strerror}") from None
            cp = audit.parse_checkpoint(raw)
            purged_set = {p["segment"] for p in (state or {}).get("purged_segments", [])}
            if cp["segment"] == active_segment:
                target = active
            else:
                target = _archived_segments(sd).get(cp["segment"])
            name = f"checkpoint (segment {cp['segment']}, seq {cp['seq']})"
            if target is None:
                why = "segment was purged; cannot verify" if cp["segment"] in purged_set else "segment file missing"
                check(name, False, why)
            else:
                if target != active and not args.all:
                    r = audit.verify_file(target, keyring)
                    if not r["ok"]:
                        check(f"archived segment {cp['segment']}", False, r["error"]["reason"])
                rec, last_seq = _find_record(target, cp["seq"])
                if rec is None:
                    check(name, False, f"log ends at seq {last_seq}, before the checkpoint: "
                                       "truncated or rolled back")
                elif rec.get("tag") != cp["tag"]:
                    check(name, False, "record at this seq differs from the checkpoint: history was "
                                       "rewritten (needs the key) or the checkpoint is from another host")
                else:
                    check(name, True, "matches")

    passed = all(c["ok"] for c in checks)
    if args.json:
        emit_json({"passed": passed, "checks": checks})
    else:
        width = max(len(c["check"]) for c in checks) + 2
        lines = [f"ClearShield verify ({sd})"]
        lines += [f"  {c['check']:<{width}} {'FAIL' if not c['ok'] else 'WARN' if c.get('warning') else 'ok '}  "
                  f"{sanitize(c['detail'], 300)}" for c in checks]
        lines.append("Result: PASS" if passed else "Result: FAIL")
        lines.append("Tamper-evident, not tamper-proof: anyone holding the key can rewrite history here. Only a "
                     "witness or an off-host checkpoint can show that newer records were removed or changed.")
        emit_lines(lines)
    return EXIT_OK if passed else EXIT_INTEGRITY


def cmd_checkpoint(args: argparse.Namespace) -> int:
    if args.submit:
        return _cmd_checkpoint_submit(args)
    with Session(args.state_dir) as s:
        _print_notes(s)
        s.record("checkpoint_exported", {"label": args.label})
        s.save()
        cp = audit.make_checkpoint(s.log.head, args.label)
    body = json.dumps(cp, indent=2, sort_keys=True) + "\n"
    if args.output:
        fsutil.atomic_write(args.output, body.encode("ascii"), 0o600)
        if not args.json:
            emit_lines([f"Checkpoint written to {args.output}. Copy it OFF this host (another machine, "
                        "printed, or write-once storage); a copy here protects nothing."])
    if args.json or not args.output:
        sys.stdout.write(body)
    return EXIT_OK


def _cmd_checkpoint_submit(args: argparse.Namespace) -> int:
    with Session(args.state_dir) as s:
        _print_notes(s)
        if not s.cfg["checkpoint"]["witness"]["enabled"]:
            raise ConfigError("no witness is configured. Set checkpoint.witness.enabled and checkpoint.witness."
                              f"command in {config.config_path(s.state_dir)}; see WITNESS.md.")
        statement, receipt, error = _submit_head(s)
        s.save()
    code = EXIT_ERROR if receipt is None else (EXIT_INTEGRITY if receipt["status"] == "rejected" else EXIT_OK)
    if args.json:
        emit_json({"statement": statement, "receipt": receipt, "error": error, "exit_code": code})
    elif receipt is None:
        emit_lines([f"Checkpoint segment {statement['segment']} seq {statement['seq']} NOT witnessed: "
                    f"{sanitize(error, 400)}", "It stays unanchored until a later submission succeeds."])
    else:
        emit_lines([f"Checkpoint segment {statement['segment']} seq {statement['seq']}: {receipt['status']}"
                    + (f" ({sanitize(receipt.get('reason'), 100)})" if receipt.get("reason") else "")
                    + f" by witness {sanitize(receipt.get('witness'), 32)} at {sanitize(receipt.get('received_at'), 40)}"
                    + f" (witness record {receipt.get('witness_seq')}).",
                    "This host cannot check the receipt's tag; an auditor holding the witness key can."])
    return code


def cmd_rotate(args: argparse.Namespace) -> int:
    with Session(args.state_dir) as s:
        _print_notes(s)
        segment = s.log.head["segment"]
        dest = audit.archive_path(s.state_dir, segment)
        if os.path.lexists(dest):
            raise ClearShieldError(f"{dest} already exists; refusing to overwrite an archived segment.")
        end = s.record("segment_end", {"reason": args.reason, "new_key": bool(args.new_key)})
        s.save()
        fsutil.make_private_dir(audit.archive_dir(s.state_dir))
        os.replace(audit.log_path(s.state_dir), dest)
        fsutil.fsync_dir(audit.archive_dir(s.state_dir))
        fsutil.fsync_dir(s.state_dir)
        previous = audit.head_of(end, segment)
        if args.new_key:
            s.keyring = audit.rotate_key(s.state_dir, s.keyring)
        s.state["audit_head"] = audit.AuditLog.start_segment(s.state_dir, s.keyring, segment + 1, previous)
        s.save()
        new_kid = s.keyring.active_kid
    if args.json:
        emit_json({"archived": dest, "segment": segment + 1, "key_id": new_kid})
    else:
        emit_lines([f"Segment {segment} archived to {dest}; segment {segment + 1} started.",
                    "Verify across segments with 'verify --all'."])
    return EXIT_OK


def cmd_purge(args: argparse.Namespace) -> int:
    with Session(args.state_dir) as s:
        _print_notes(s)
        active = s.log.head["segment"]
        if args.before_segment > active:
            raise ClearShieldError(f"segment {active} is active and cannot be purged.")
        archived = _archived_segments(s.state_dir)
        targets = sorted(seg for seg in archived if seg < args.before_segment)
        if not targets:
            raise ClearShieldError("no archived segments match.")
        chain, _, _ = _chain_checks(s.state_dir, s.keyring, s.state, True)
        failed = [c for c in chain if not c["ok"]]
        if failed:
            # Deleting a segment that fails verification would destroy the evidence.
            raise IntegrityFailure(
                "refusing to purge: the audit chain does not verify ("
                + "; ".join(f"{c['check']}: {c['detail']}" for c in failed[:3])
                + "). Preserve a copy of the state directory and investigate with 'verify --all'.")
        entries = []
        for seg in targets:
            r = audit.verify_file(archived[seg], s.keyring)
            last = r["last"]
            entries.append({"segment": seg, "last_seq": last["seq"], "last_tag": last["tag"],
                            "kid": last["kid"], "new_key": _segment_end_new_key(last),
                            "verified_before_purge": True, "purged_at": audit.utc_now()})
        if not args.json:
            emit_lines([f"About to delete archived segment(s) {', '.join(map(str, targets))}. Their records "
                        "become unrecoverable; their final tags stay in the audit log."])
        _confirm(args, "PURGE", "delete these audit segments")
        s.record("segments_purged", {"segments": entries})
        s.state.setdefault("purged_segments", []).extend(entries)
        s.save()
        for seg in targets:
            os.unlink(archived[seg])
        fsutil.fsync_dir(audit.archive_dir(s.state_dir))
    if args.json:
        emit_json({"purged": entries})
    else:
        emit_lines([f"Purged {len(entries)} segment(s)."])
    return EXIT_OK


MAX_RECOVER_BYTES = 1 << 40


def cmd_recover(args: argparse.Namespace) -> int:
    """Authenticated repair of an interrupted append (a partial final line).

    Automatic crash recovery covers only a log one complete record ahead of
    state. A partial final line needs a person: this command checks that every
    complete record verifies and ends at the state head, copies the whole
    segment to quarantine/ first, removes only the incomplete tail, and records
    what it removed in the chain. It changes nothing when any check fails.
    """
    sd = args.state_dir
    fsutil.check_private_dir(sd)
    with fsutil.StateLock(sd):
        keyring = audit.load_keyring(sd, repair=True)
        state = load_state(sd, keyring)
        path = audit.log_path(sd)
        raw = fsutil.read_private_file(path, MAX_RECOVER_BYTES)
        cut = raw.rfind(b"\n") + 1
        fragment = raw[cut:]
        if not fragment:
            if args.json:
                emit_json({"recovered": False, "reason": "the active segment ends with a complete record"})
            else:
                emit_lines(["Nothing to recover: the active segment ends with a complete record."])
            return EXIT_OK
        head = state["audit_head"]
        result = audit.verify_file(path, keyring, data=raw[:cut])
        problems: list[str] = []
        if not result["ok"]:
            problems.append(f"the complete records do not verify (line {result['error']['line']}: "
                            f"{result['error']['reason']})")
        else:
            last = result["last"]
            at_head = last["seq"] == head["seq"] and last["tag"] == head["tag"]
            one_ahead = last["seq"] == head["seq"] + 1 and last["prev"] == head["tag"]
            if not (at_head or one_ahead):
                problems.append(f"the last complete record (seq {last['seq']}) does not match the state head "
                                f"(seq {head['seq']})")
            if last["kid"] != keyring.active_kid:
                problems.append("the last complete record is not signed with the active key")
        if len(fragment) > audit.MAX_LINE_BYTES:
            problems.append("the incomplete tail is longer than any record can be")
        if problems:
            raise IntegrityFailure("refusing to recover: " + "; ".join(problems) + ". Nothing was changed. "
                                   "Preserve a copy of the state directory and investigate with 'verify --all'.")
        tail_sha = hashlib.sha256(fragment).hexdigest()
        if not args.json:
            emit_lines([f"The active segment ends with {len(fragment)} byte(s) that do not form a record "
                        f"(sha256 {tail_sha[:16]}...). Every complete record verifies and ends at the state head.",
                        "The whole segment will be copied to quarantine/ before the tail is removed."])
        _confirm(args, "RECOVER", "remove the incomplete tail")
        qdir = os.path.join(sd, "quarantine")
        fsutil.make_private_dir(qdir)
        stamp = _now().strftime("%Y%m%dT%H%M%SZ")
        qname = f"audit-{head['segment']:06d}-{stamp}-before-recover.jsonl"
        fsutil.create_exclusive(os.path.join(qdir, qname), raw, 0o600)
        fd = os.open(path, os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0))
        try:
            fsutil.check_private_file_stat(path, os.fstat(fd))
            os.ftruncate(fd, cut)
            os.fsync(fd)
        finally:
            os.close(fd)
        log = audit.AuditLog(sd, keyring, audit.head_of(result["last"], head["segment"]))
        log.append("partial_write_recovered", {
            "removed_bytes": len(fragment), "removed_sha256": tail_sha,
            "segment_sha256_before": hashlib.sha256(raw).hexdigest(), "quarantine": f"quarantine/{qname}",
            "uid": os.geteuid()})
        state["audit_head"] = log.head
        save_state(sd, keyring, state)
    if args.json:
        emit_json({"recovered": True, "removed_bytes": len(fragment), "removed_sha256": tail_sha,
                   "quarantine": os.path.join(qdir, qname)})
    else:
        emit_lines([f"Removed the incomplete tail; the original segment is kept at {os.path.join(qdir, qname)}.",
                    "The removal is recorded in the audit chain (partial_write_recovered). Run 'verify --all'."])
    return EXIT_OK


def _audio_overrides(cfg: dict, args: argparse.Namespace) -> dict:
    full = copy.deepcopy(cfg)
    for attr, key in (("window_ms", "window_ms"), ("sustained_dbfs", "sustained_dbfs"),
                      ("sustained_seconds", "sustained_seconds")):
        value = getattr(args, attr, None)
        if value is not None:
            full["audio"][key] = value
    config.validate(full)
    return full["audio"]


def _render_audio(summary: dict, findings: list[dict], recorded: str) -> list[str]:
    lv, win, clip, sus = summary["levels"], summary["windows"], summary["clipping"], summary["sustained_high"]
    lines = []
    if "format" in summary:
        f = summary["format"]
        lines.append(f"ClearShield audio analysis: {sanitize(summary['file'], 400)}")
        lines.append(f"  format: {f['encoding']}, {f['channels']} ch, {f['sample_rate']} Hz; "
                     f"{summary['duration_s']:.3f} s analysed")
        if summary.get("truncated"):
            lines.append(f"  header declares {summary['declared_frames']} frames; "
                         f"{summary['frames_present']} present")
    else:
        lines.append(f"ClearShield live audio analysis: {sanitize(summary['device'], 100)}, "
                     f"{summary['duration_s']:.3f} s analysed")
    lines.append(f"  peak: {_fmt_db(lv['peak_dbfs'])}   RMS: {_fmt_db(lv['rms_dbfs'])}   "
                 f"silent: {'yes' if lv['silent'] else 'no'}")
    lines.append(f"  windows: {win['count']} x {summary.get('window_ms', '?')} ms, "
                 f"max window RMS {_fmt_db(win['max_rms_dbfs'], 'n/a')}, {win['silent']} silent")
    lines.append(f"  clipping: {clip['runs']} run(s) of >= {clip['clip_run_samples']} consecutive full-scale "
                 f"samples; {clip['samples_at_full_scale']} sample(s) at full scale")
    segs = sus["segments"]
    lines.append(f"  sustained >= {sus['threshold_dbfs']} dBFS RMS for >= {sus['min_seconds']} s: "
                 + (", ".join(f"{g['start_s']}-{g['end_s']} s" for g in segs[:10]) or "none"))
    if "sha256" in summary:
        lines.append(f"  sha256: {summary['sha256']}")
    lines.append(f"Units: {summary['units']}")
    if findings:
        lines.append("Findings:")
        lines += render_findings(findings)
    lines.append("Analysed locally. No audio was uploaded or saved. " + recorded)
    lines.append("A level reading does not identify a sound's source, direction, or intent.")
    return lines


def _audio_record(summary: dict, findings: list[dict]) -> dict:
    data = {k: v for k, v in summary.items() if k != "units"}
    sus = dict(data["sustained_high"])
    sus["segments"] = sus["segments"][:200]
    data["sustained_high"] = sus
    data["findings"] = [f["kind"] for f in findings]
    return data


def cmd_audio_wav(args: argparse.Namespace) -> int:
    sd = args.state_dir
    initialized = os.path.exists(state_path(sd))
    if args.no_record or not initialized:
        audio_cfg = _audio_overrides(config.default_config(), args)
        summary, findings = wavfile.analyze_file(args.wav, audio_cfg)
        recorded = ("Not recorded (--no-record)." if args.no_record
                    else "Not recorded: ClearShield is not initialized, so defaults were used.")
    else:
        with Session(sd) as s:
            _print_notes(s)
            audio_cfg = _audio_overrides(s.cfg, args)
            try:
                summary, findings = wavfile.analyze_file(args.wav, audio_cfg)
            except ClearShieldError as exc:
                s.record("audio_wav_rejected", {"file": os.path.abspath(args.wav), "reason": str(exc)})
                s.save()
                raise
            s.record("audio_wav_analyzed", _audio_record(summary, findings))
            s.save()
        recorded = "Summary recorded in the audit log."
    code = EXIT_FINDINGS if actionable(findings) else EXIT_OK
    if args.json:
        emit_json({"summary": summary, "findings": findings, "exit_code": code})
    else:
        emit_lines(_render_audio(summary, findings, recorded))
    return code


def cmd_audio_live(args: argparse.Namespace) -> int:
    with Session(args.state_dir) as s:
        _print_notes(s)
        live = s.cfg["audio"]["live"]
        if not live["enabled"]:
            raise ClearShieldError(
                "live microphone analysis is disabled. To opt in, set audio.live.enabled to true in "
                f"{config.config_path(s.state_dir)} and pass --allow-microphone.")
        if not args.allow_microphone:
            raise ClearShieldError("pass --allow-microphone to confirm you consent to opening the microphone.")
        if not 0 < args.seconds <= live["max_seconds"]:
            raise ClearShieldError(f"--seconds must be between 0 and audio.live.max_seconds ({live['max_seconds']}).")
        device: Any = args.device
        if isinstance(device, str) and device.isdigit():
            device = int(device)
        s.record("microphone_session_started", {"device": args.device or "default", "seconds": args.seconds})
        s.save()
        summary, findings = audio_live.run_live(args.seconds, s.cfg["audio"], device, STREAM_FACTORY)
        summary["window_ms"] = s.cfg["audio"]["window_ms"]
        s.record("microphone_session_ended", _audio_record(summary, findings) if "levels" in summary
                 else {"device": summary["device"], "findings": [f["kind"] for f in findings]})
        s.save()
    failed = any(f["kind"] in ("microphone_unavailable", "microphone_lost") for f in findings)
    code = EXIT_ERROR if failed else (EXIT_FINDINGS if actionable(findings) else EXIT_OK)
    if args.json:
        emit_json({"summary": summary, "findings": findings, "exit_code": code})
    elif "levels" in summary:
        emit_lines(_render_audio(summary, findings, "Summary recorded in the audit log."))
    else:
        emit_lines(["Microphone could not be opened."] + render_findings(findings))
    return code


def cmd_witness(args: argparse.Namespace) -> int:
    store = os.path.abspath(args.store)
    if args.witness_command == "init":
        wid, kid = witness.init_store(store)
        if args.json:
            emit_json({"witness": wid, "witness_kid": kid, "store": store})
        else:
            emit_lines([f"Witness store {wid} created at {store}.",
                        f"  key: {audit.active_key_path(store)} (0600). It must never be copied to a monitored host.",
                        "Give monitored hosts append-only access to 'witness receive' (see WITNESS.md)."])
        return EXIT_OK
    if args.witness_command == "receive":
        raw = sys.stdin.buffer.read(witness.MAX_STATEMENT_BYTES + 1)
        receipt, code = witness.receive(store, raw, args.bind_host)
        sys.stdout.write(json.dumps(receipt, sort_keys=True) + "\n")
        return code
    if args.witness_command == "unbind":
        old = witness.unbind(store, args.host)
        if args.json:
            emit_json({"host": args.host, "unbound_stream": old})
        else:
            emit_lines([f"Host {sanitize(args.host, 64)} released from stream {old}. Its next statement binds a new "
                        "stream; both streams stay in the witness log."])
        return EXIT_OK
    if args.witness_command == "export":
        data = witness.export(store, args.stream)
        body = json.dumps(data, indent=2, sort_keys=True) + "\n"
        if args.output:
            fsutil.atomic_write(args.output, body.encode("ascii"), 0o600)
        else:
            sys.stdout.write(body)
        return EXIT_OK
    checks = witness.verify_store(store)
    passed = all(c["ok"] for c in checks)
    if args.json:
        emit_json({"passed": passed, "checks": checks})
    else:
        width = max(len(c["check"]) for c in checks) + 2
        emit_lines([f"ClearShield witness verify ({store})"]
                   + [f"  {c['check']:<{width}} {'ok ' if c['ok'] else 'FAIL'}  {sanitize(c['detail'], 300)}"
                      for c in checks] + ["Result: PASS" if passed else "Result: FAIL"])
    return EXIT_OK if passed else EXIT_INTEGRITY


# --------------------------------------------------------------------- parser

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="clearshield.py",
        description="ClearShield: local, defensive monitoring for Linux hosts you own. "
                    "It detects and records; it does not block or prevent anything.")
    parser.add_argument("--version", action="version", version=f"ClearShield {__version__}")
    parser.add_argument("--state-dir", default=None,
                        help="state directory (default: $CLEARSHIELD_STATE_DIR, /var/lib/clearshield "
                             "as root, otherwise ~/.local/state/clearshield)")
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--json", action="store_true", help="print machine-readable JSON")
    common.add_argument("--state-dir", default=argparse.SUPPRESS, help=argparse.SUPPRESS)
    sub = parser.add_subparsers(dest="command", required=True, metavar="COMMAND")

    p = sub.add_parser("init", parents=[common], help="create the state directory, key, and config")
    p.add_argument("--watch", action="append", default=[], metavar="PATH",
                   help="file to monitor (repeatable)")
    p.set_defaults(func=cmd_init)

    p = sub.add_parser("watch", parents=[common], help="list, add, or remove watched paths")
    p.add_argument("--add", action="append", default=[], metavar="PATH")
    p.add_argument("--remove", action="append", default=[], metavar="PATH")
    p.set_defaults(func=cmd_watch)

    p = sub.add_parser("baseline", parents=[common], help="approve the current state as the baseline")
    p.add_argument("--replace", action="store_true", help="review differences and replace an existing baseline")
    p.add_argument("--yes", action="store_true", help="approve --replace without an interactive prompt")
    p.set_defaults(func=cmd_baseline)

    p = sub.add_parser("scan", parents=[common], help="compare files, listeners, and auth logs with the baseline")
    p.add_argument("--no-integrity", action="store_true")
    p.add_argument("--no-listeners", action="store_true")
    p.add_argument("--no-auth", action="store_true")
    p.add_argument("--verbose", action="store_true", help="also show info-level findings")
    p.set_defaults(func=cmd_scan)

    p = sub.add_parser("verify", parents=[common], help="verify the audit chain, state, and optional checkpoint")
    p.add_argument("--all", action="store_true", help="verify archived segments too")
    p.add_argument("--checkpoint", metavar="FILE", help="checkpoint exported earlier and stored off-host")
    p.add_argument("--witness-export", metavar="FILE", help="output of 'witness export' taken from the witness")
    p.add_argument("--witness-key", metavar="FILE",
                   help="witness key, to authenticate the export (auditor machine only; never the monitored host)")
    p.set_defaults(func=cmd_verify)

    p = sub.add_parser("checkpoint", parents=[common], help="export the current chain head for off-host storage")
    p.add_argument("--output", metavar="FILE")
    p.add_argument("--label", default=None, help="free-text label stored in the checkpoint")
    p.add_argument("--submit", action="store_true", help="send the current head to the configured witness")
    p.set_defaults(func=cmd_checkpoint)

    p = sub.add_parser("rotate", parents=[common], help="archive the audit log and start a new segment")
    p.add_argument("--new-key", action="store_true", help="also retire the HMAC key and generate a new one")
    p.add_argument("--reason", default="operator rotation")
    p.set_defaults(func=cmd_rotate)

    p = sub.add_parser("purge", parents=[common], help="delete archived audit segments (retention)")
    p.add_argument("--before-segment", type=int, required=True, metavar="N")
    p.add_argument("--yes", action="store_true")
    p.set_defaults(func=cmd_purge)

    p = sub.add_parser("recover", parents=[common],
                       help="repair an interrupted write: quarantine the segment, remove only its partial last line")
    p.add_argument("--yes", action="store_true")
    p.set_defaults(func=cmd_recover)

    p = sub.add_parser("audio-wav", parents=[common], help="analyse digital levels in a WAV file")
    p.add_argument("--wav", required=True, metavar="FILE")
    p.add_argument("--window-ms", type=int)
    p.add_argument("--sustained-dbfs", type=float)
    p.add_argument("--sustained-seconds", type=float)
    p.add_argument("--no-record", action="store_true", help="do not write a summary to the audit log")
    p.set_defaults(func=cmd_audio_wav)

    p = sub.add_parser("audio-live", parents=[common],
                       help="opt-in: analyse live microphone levels in memory for N seconds")
    p.add_argument("--seconds", type=float, required=True)
    p.add_argument("--allow-microphone", action="store_true")
    p.add_argument("--device", default=None, help="input device name or index (default device if omitted)")
    p.set_defaults(func=cmd_audio_live)

    p = sub.add_parser("witness", help="run a checkpoint witness store (on the witness machine, not the monitored host)")
    wsub = p.add_subparsers(dest="witness_command", required=True, metavar="ACTION")
    for name, text in (("init", "create a witness store and its key"),
                       ("receive", "read one statement on stdin, print a receipt (the command hosts are allowed)"),
                       ("export", "print every checkpoint held for one stream, authenticated"),
                       ("unbind", "release a host label's stream after a legitimate reinstall (recorded)"),
                       ("verify", "verify the witness store's own chain and state")):
        w = wsub.add_parser(name, parents=[common], help=text)
        w.add_argument("--store", required=True, metavar="DIR", help="witness store directory")
        if name == "receive":
            w.add_argument("--bind-host", metavar="LABEL", default=None,
                           help="host label fixed by the channel (put it in the forced command); binds one stream")
        if name == "unbind":
            w.add_argument("--host", required=True, metavar="LABEL")
        if name == "export":
            w.add_argument("--stream", required=True, help="stream id (32 hex digits) of the monitored host")
            w.add_argument("--output", metavar="FILE")
    p.set_defaults(func=cmd_witness)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    args.state_dir = os.path.abspath(args.state_dir) if args.state_dir else default_state_dir()
    try:
        return args.func(args)
    except ClearShieldError as exc:
        print(f"clearshield: error: {sanitize(exc, 2000)}", file=sys.stderr)
        return exc.exit_code
    except OSError as exc:
        if os.environ.get("CLEARSHIELD_DEBUG"):
            raise
        where = f" ({sanitize(exc.filename, 400)})" if exc.filename else ""
        print(f"clearshield: error: {exc.strerror or exc}{where}", file=sys.stderr)
        return EXIT_ERROR
    except KeyboardInterrupt:
        print("clearshield: interrupted", file=sys.stderr)
        return 130
