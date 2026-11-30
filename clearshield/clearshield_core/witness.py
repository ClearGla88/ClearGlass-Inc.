"""Independent checkpoint witness: protocol, reference store, transport, reconciliation.

Why: a chain head kept on the monitored host cannot prove that newer records
still exist. Anyone holding the monitoring user's privileges holds the HMAC
key, the log, the state and any local checkpoint file, and can roll all four
back together (``verify`` then passes). A witness keeps a copy of each chain
head somewhere that user cannot write.

Protocol (one statement per submission, JSON on the transport's stdin)::

    {"clearshield_statement": 1, "stream": <32 hex>, "host": <label>,
     "segment": N, "seq": N, "tag": <64 hex>, "kid": <16 hex>,
     "record_v": 1, "issued_at": <host clock, advisory only>}

The witness answers with a receipt (JSON on stdout) and appends what it
decided to its own HMAC-chained log, keyed with a witness key that never
leaves the witness. For each stream it accepts only statements that move
forward: the same (segment, seq) with the same tag is an idempotent duplicate;
an older position, or the same position with another tag, is rejected and the
rejection itself is recorded as evidence.

Trust assumptions, stated rather than assumed away:

* Independence comes from deployment, not from this code. The witness store
  must belong to a different account on a different machine (or, weaker, a
  different local account), and the monitored host's only access must be the
  ``witness receive --bind-host LABEL`` command (an SSH forced command, or a
  sudoers rule naming exactly that command). A store the monitoring user can
  write is not independent, whatever it is called.
* Identity comes from that channel, not from the statement. ``--bind-host``
  ties the channel to one host label and, on first use, to one stream; a
  statement under another label or stream is refused. Without it, someone
  holding the host's key could start a fresh stream and leave the witnessed
  history behind. Re-binding after a legitimate reinstall is an operator act
  on the witness (``witness unbind``) and is itself recorded.
* The witness key authenticates receipts and exports. The monitored host
  never holds it, so it can neither forge nor check them; checking happens
  where the key is (the witness, or an auditor's workstation).
* Freshness comes from the witness's clock (``received_at``). The host's own
  record of its last successful submission is advisory: an attacker on the
  host can edit it, or stop submitting. Only the witness can show silence.
* What remains possible: rewriting records written after the newest witnessed
  head and before the compromise; suppressing further submissions (seen as
  staleness at the witness); and anything done by whoever controls the
  witness store or its key.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import selectors
import subprocess
import tempfile
import time
from typing import Any, Callable, Iterator

from . import __version__, audit, fsutil
from .errors import EXIT_INTEGRITY, EXIT_OK, ClearShieldError, ConfigError, IntegrityFailure
from .report import sanitize
from .state import load_state, save_state, state_path

STATEMENT_VERSION = 1
RECEIPT_VERSION = 1
EXPORT_VERSION = 1
STORE_FORMAT = "clearshield-witness"
MAX_STATEMENT_BYTES = 64 * 1024
MAX_RECEIPT_BYTES = 64 * 1024
MAX_EXPORT_BYTES = 64 * 1024 * 1024
STATEMENT_FIELDS = frozenset(("clearshield_statement", "stream", "host", "segment", "seq", "tag", "kid",
                              "record_v", "issued_at"))
_STREAM_RE = re.compile(r"\A[0-9a-f]{32}\Z")
_KID_RE = re.compile(r"\A[0-9a-f]{16}\Z")
_TAG_RE = re.compile(r"\A[0-9a-f]{64}\Z")
_LABEL_RE = re.compile(r"\A[A-Za-z0-9._:@-]{0,64}\Z")
_TS_RE = re.compile(r"\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}\Z")


class StatementError(ValueError):
    """A statement or receipt that does not match the protocol."""


# ------------------------------------------------------------------ statements

def new_stream_id() -> str:
    return secrets.token_hex(16)


def make_statement(stream: str, head: dict, host_label: str, issued_at: str) -> dict:
    return {"clearshield_statement": STATEMENT_VERSION, "stream": stream, "host": host_label,
            "segment": head["segment"], "seq": head["seq"], "tag": head["tag"], "kid": head["kid"],
            "record_v": audit.RECORD_VERSION, "issued_at": issued_at}


def statement_digest(statement: dict) -> str:
    return hashlib.sha256(audit.canonical(statement)).hexdigest()


def _int(value: Any, name: str, low: int, high: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise StatementError(f"{name} must be an integer between {low} and {high}")
    return value


def validate_statement(obj: Any) -> dict:
    """Return the statement if it is exactly well-formed, else raise StatementError."""
    if not isinstance(obj, dict):
        raise StatementError("statement is not a JSON object")
    if obj.get("clearshield_statement") != STATEMENT_VERSION:
        raise StatementError("unsupported or missing statement version")
    if set(obj) != STATEMENT_FIELDS:
        raise StatementError("statement fields differ from the protocol")
    if not isinstance(obj["stream"], str) or not _STREAM_RE.match(obj["stream"]):
        raise StatementError("stream must be 32 lowercase hex digits")
    if not isinstance(obj["host"], str) or not _LABEL_RE.match(obj["host"]):
        raise StatementError("host label must be at most 64 characters of [A-Za-z0-9._:@-]")
    _int(obj["segment"], "segment", 1, 10**9)
    _int(obj["seq"], "seq", 0, 10**12)
    _int(obj["record_v"], "record_v", 1, 1000)
    if not isinstance(obj["tag"], str) or not _TAG_RE.match(obj["tag"]):
        raise StatementError("tag must be 64 lowercase hex digits")
    if not isinstance(obj["kid"], str) or not _KID_RE.match(obj["kid"]):
        raise StatementError("kid must be 16 lowercase hex digits")
    if not isinstance(obj["issued_at"], str) or not _TS_RE.match(obj["issued_at"]):
        raise StatementError("issued_at must be an ISO 8601 time with an offset")
    return obj


def parse_statement(raw: bytes) -> dict:
    if len(raw) > MAX_STATEMENT_BYTES:
        raise StatementError(f"statement exceeds {MAX_STATEMENT_BYTES} bytes")
    try:
        obj = json.loads(raw)
    except ValueError:
        raise StatementError("statement is not valid JSON") from None
    return validate_statement(obj)


def _position(item: dict) -> tuple[int, int]:
    return item["segment"], item["seq"]


# ------------------------------------------------------------------ witness store

def store_log(store_dir: str) -> str:
    return audit.log_path(store_dir)


class WitnessStore:
    """A locked, authenticated witness store. Structurally a ClearShield state
    directory: ``keys/hmac.key`` (the witness key), ``state.json`` (an
    authenticated per-stream index) and ``audit.jsonl`` (the witness's own
    chain), so it reuses the same tested key, chain and atomic-write code."""

    def __init__(self, store_dir: str) -> None:
        self.store_dir = store_dir
        self._lock = fsutil.StateLock(store_dir)

    def __enter__(self) -> "WitnessStore":
        fsutil.check_private_dir(self.store_dir)
        self._lock.__enter__()
        try:
            self.keyring = audit.load_keyring(self.store_dir)
            self.state = load_state(self.store_dir, self.keyring)
            if self.state.get("format") != STORE_FORMAT:
                raise ConfigError(f"{self.store_dir} is not a ClearShield witness store.")
            head, recovered = audit.reconcile_head(self.store_dir, self.keyring, self.state["audit_head"])
            self.log = audit.AuditLog(self.store_dir, self.keyring, head)
            if recovered:
                self.state["audit_head"] = head
                self.save()
        except BaseException:
            self._lock.__exit__(None, None, None)
            raise
        return self

    def __exit__(self, *exc: object) -> None:
        self._lock.__exit__(*exc)

    def record(self, rtype: str, data: dict) -> dict:
        rec = self.log.append(rtype, data)
        self.state["audit_head"] = self.log.head
        return rec

    def save(self) -> None:
        save_state(self.store_dir, self.keyring, self.state)

    def records(self) -> Iterator[dict]:
        """Every record of the witness chain, after the whole chain verified."""
        result = audit.verify_file(store_log(self.store_dir), self.keyring)
        if not result["ok"]:
            raise IntegrityFailure(f"witness log failed verification at line {result['error']['line']}: "
                                   f"{result['error']['reason']}")
        for _, raw, _ in audit.iter_lines(store_log(self.store_dir)):
            yield json.loads(raw)


def init_store(store_dir: str) -> tuple[str, str]:
    """Create a witness store. Returns (witness id, witness key id)."""
    if os.path.lexists(state_path(store_dir)):
        raise ConfigError(f"a witness store already exists at {store_dir}.")
    parent = os.path.dirname(store_dir)
    if parent:
        os.makedirs(parent, mode=0o700, exist_ok=True)
    fsutil.make_private_dir(store_dir)
    with fsutil.StateLock(store_dir):
        for leftover in (audit.active_key_path(store_dir), store_log(store_dir)):
            if os.path.lexists(leftover):
                raise ConfigError(f"{leftover} exists but there is no state file: an earlier init was "
                                  "interrupted. Inspect the directory, then remove it and run init again.")
        keyring = audit.Keyring(audit.generate_key(store_dir), {})
        head = audit.AuditLog.start_segment(store_dir, keyring, 1, None)
        log = audit.AuditLog(store_dir, keyring, head)
        witness_id = secrets.token_hex(8)
        rec = log.append("witness_initialized", {"witness": witness_id, "version": __version__,
                                                 "uid": os.geteuid()})
        save_state(store_dir, keyring, {"format": STORE_FORMAT, "witness_id": witness_id, "created": rec["ts"],
                                        "audit_head": log.head, "streams": {}})
    return witness_id, keyring.active_kid


def _summary(statement: dict) -> dict:
    return {k: statement[k] for k in ("stream", "host", "segment", "seq", "tag", "kid", "record_v", "issued_at")}


def _receipt(w: WitnessStore, status: str, reason: str | None, statement: dict | None, digest: str | None,
             witness_seq: int | None, received_at: str) -> dict:
    body = {"clearshield_receipt": RECEIPT_VERSION, "witness": w.state["witness_id"],
            "witness_kid": w.keyring.active_kid, "status": status, "reason": reason,
            "stream": statement["stream"] if statement else None,
            "segment": statement["segment"] if statement else None,
            "seq": statement["seq"] if statement else None,
            "tag": statement["tag"] if statement else None,
            "statement_sha256": digest, "witness_seq": witness_seq, "received_at": received_at}
    body["receipt_tag"] = audit.compute_tag(w.keyring.active, body)
    return body


def receive(store_dir: str, raw: bytes, bind_host: str | None = None) -> tuple[dict, int]:
    """Decide on one statement. Returns (receipt, exit code).

    ``bind_host`` is the host label fixed by the channel (the forced command),
    never taken from the statement itself.
    """
    with WitnessStore(store_dir) as w:
        try:
            statement = parse_statement(raw)
        except StatementError as exc:
            rec = w.record("statement_rejected", {"reason": f"malformed: {exc}", "raw_bytes": len(raw),
                                                  "raw_sha256": hashlib.sha256(raw).hexdigest()})
            w.save()
            return _receipt(w, "rejected", f"malformed: {exc}", None, None, rec["seq"], rec["ts"]), EXIT_INTEGRITY
        digest = statement_digest(statement)
        streams: dict = w.state.setdefault("streams", {})
        hosts: dict = w.state.setdefault("hosts", {})
        latest = streams.get(statement["stream"])
        reason = None
        context: dict | None = None
        if bind_host is not None:
            bound = hosts.get(bind_host)
            if statement["host"] != bind_host:
                reason, context = "host_mismatch", {"channel_host": bind_host}
            elif bound is not None and bound != statement["stream"]:
                reason, context = "stream_changed", {"bound_stream": bound}
        if reason is None and latest is not None:
            if _position(statement) == _position(latest):
                if hmac.compare_digest(statement["tag"], latest["tag"]):
                    # A retry after a lost receipt: answer as before, record nothing new.
                    return _receipt(w, "duplicate", None, statement, latest["statement_sha256"],
                                    latest["witness_seq"], latest["received_at"]), EXIT_OK
                reason = "conflicting_head"
            elif _position(statement) < _position(latest):
                reason = "older_than_latest"
        if reason is not None:
            rec = w.record("statement_rejected", {
                **_summary(statement), "statement_sha256": digest, "reason": reason, "context": context,
                "latest": {k: latest[k] for k in ("segment", "seq", "tag")} if latest else None})
            if latest is not None:
                latest["rejected"] = latest.get("rejected", 0) + 1
            w.save()
            return _receipt(w, "rejected", reason, statement, digest, rec["seq"], rec["ts"]), EXIT_INTEGRITY
        newly_bound = bind_host is not None and bind_host not in hosts
        if newly_bound:
            hosts[bind_host] = statement["stream"]  # trust on first use, recorded below
        rec = w.record("statement_accepted", {**_summary(statement), "statement_sha256": digest,
                                              "first_for_stream": latest is None, "channel_host": bind_host,
                                              "newly_bound": newly_bound})
        streams[statement["stream"]] = {
            "segment": statement["segment"], "seq": statement["seq"], "tag": statement["tag"],
            "kid": statement["kid"], "statement_sha256": digest, "witness_seq": rec["seq"],
            "received_at": rec["ts"], "accepted": (latest or {}).get("accepted", 0) + 1,
            "rejected": (latest or {}).get("rejected", 0)}
        w.save()
        return _receipt(w, "accepted", None, statement, digest, rec["seq"], rec["ts"]), EXIT_OK


def unbind(store_dir: str, host: str) -> str:
    """Release a host label's stream binding (after a legitimate reinstall). Recorded; returns the old stream."""
    with WitnessStore(store_dir) as w:
        hosts = w.state.setdefault("hosts", {})
        if host not in hosts:
            raise ClearShieldError(f"host label {host!r} is not bound to a stream.")
        old = hosts.pop(host)
        w.record("stream_unbound", {"host": host, "stream": old, "uid": os.geteuid()})
        w.save()
    return old


def export(store_dir: str, stream: str) -> dict:
    """Every accepted and rejected statement of one stream, authenticated with the witness key.

    ``other_streams_same_host`` lists other streams the witness accepted under
    the same host label, and whether an operator retired each with ``unbind``:
    a stream restarted without that is how a rewritten history would hide.
    """
    if not _STREAM_RE.match(stream):
        raise ClearShieldError("stream must be 32 lowercase hex digits.")
    with WitnessStore(store_dir) as w:
        checkpoints, rejections = [], []
        labels: set[str] = set()
        by_label: dict[str, set[str]] = {}
        unbound: set[str] = set()
        records = list(w.records())
        for rec in records:
            data = rec.get("data") or {}
            if rec["type"] == "statement_accepted":
                by_label.setdefault(str(data.get("host")), set()).add(str(data.get("stream")))
            elif rec["type"] == "stream_unbound":
                unbound.add(str(data.get("stream")))
        for rec in records:
            data = rec.get("data") or {}
            if data.get("stream") != stream:
                continue
            if rec["type"] == "statement_accepted":
                labels.add(str(data.get("host")))
            item = {k: data.get(k) for k in ("segment", "seq", "tag", "kid", "statement_sha256")}
            item.update({"witness_seq": rec["seq"], "received_at": rec["ts"]})
            if rec["type"] == "statement_accepted":
                checkpoints.append(item)
            elif rec["type"] == "statement_rejected":
                rejections.append({**item, "reason": data.get("reason"), "latest": data.get("latest")})
        others = sorted({s for label in labels for s in by_label.get(label, set())} - {stream})
        body = {"clearshield_witness_export": EXPORT_VERSION, "witness": w.state["witness_id"],
                "witness_kid": w.keyring.active_kid, "stream": stream, "exported_at": audit.utc_now(),
                "witness_head": {"seq": w.log.head["seq"], "tag": w.log.head["tag"]},
                "checkpoints": checkpoints, "rejections": rejections,
                "other_streams_same_host": [{"stream": s, "retired_by_operator": s in unbound} for s in others]}
        body["export_tag"] = audit.compute_tag(w.keyring.active, body)
    return body


def verify_store(store_dir: str) -> list[dict]:
    """Read-only checks of a witness store: state authentication, chain, head agreement."""
    checks: list[dict] = []

    def check(name: str, ok: bool, detail: str) -> None:
        checks.append({"check": name, "ok": ok, "detail": detail})

    fsutil.check_private_dir(store_dir)
    with fsutil.StateLock(store_dir):
        keyring = audit.load_keyring(store_dir)
        state = None
        try:
            state = load_state(store_dir, keyring)
            if state.get("format") != STORE_FORMAT:
                raise IntegrityFailure("not a witness store")
            check("witness state authentication", True, "authenticated")
        except IntegrityFailure as exc:
            check("witness state authentication", False, str(exc))
        result = audit.verify_file(store_log(store_dir), keyring)
        check("witness log chain", result["ok"], f"ok, {result['records']} records" if result["ok"]
              else f"line {result['error']['line']}: {result['error']['reason']}")
        if state is not None and result["last"] is not None:
            head, last = state["audit_head"], result["last"]
            agrees = (last["seq"] == head["seq"] and last["tag"] == head["tag"]) or (
                last["seq"] == head["seq"] + 1 and last["prev"] == head["tag"])
            check("witness log head matches state", agrees,
                  f"seq {last['seq']}" if agrees else
                  f"log ends at seq {last['seq']}, state expects seq {head['seq']}: truncation or rollback")
    return checks


# ------------------------------------------------------------------ host side: transport

Transport = Callable[[list[str], bytes, int, int], tuple[int, bytes, str]]


def run_transport(argv: list[str], payload: bytes, timeout_s: int, max_bytes: int) -> tuple[int, bytes, str]:
    """Run the configured witness command without a shell: statement on stdin, receipt on stdout.

    Minimal environment (PATH, LC_ALL, and HOME for ssh), bounded output, hard
    deadline enforced with select.
    """
    env = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}
    if os.environ.get("HOME"):
        env["HOME"] = os.environ["HOME"]
    with tempfile.TemporaryFile() as err:
        proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=err, env=env,
                                close_fds=True, bufsize=0)
        assert proc.stdin is not None and proc.stdout is not None
        try:
            proc.stdin.write(payload)  # a statement is far smaller than a pipe buffer
        except BrokenPipeError:
            pass
        finally:
            try:
                proc.stdin.close()
            except BrokenPipeError:
                pass
        chunks: list[bytes] = []
        total = 0
        deadline = time.monotonic() + timeout_s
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
            remaining = max(0.0, deadline - time.monotonic())
            proc.wait(timeout=remaining)
        finally:
            selector.close()
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
            proc.stdout.close()
        err.seek(0)
        stderr = err.read(4096).decode("utf-8", "replace")
    return proc.returncode, b"".join(chunks), stderr


def parse_receipt(raw: bytes, statement: dict) -> dict:
    """Structural checks only: the host cannot authenticate a receipt (it lacks the witness key)."""
    if len(raw) > MAX_RECEIPT_BYTES:
        raise StatementError("receipt too large")
    try:
        receipt = json.loads(raw)
    except ValueError:
        raise StatementError("receipt is not valid JSON") from None
    if not isinstance(receipt, dict) or receipt.get("clearshield_receipt") != RECEIPT_VERSION:
        raise StatementError("not a ClearShield receipt")
    if receipt.get("status") not in ("accepted", "duplicate", "rejected"):
        raise StatementError("receipt has an unknown status")
    if receipt.get("status") != "rejected" or receipt.get("stream") is not None:
        for field in ("stream", "segment", "seq", "tag"):
            if receipt.get(field) != statement[field]:
                raise StatementError(f"receipt {field} does not match the statement sent")
    if not isinstance(receipt.get("receipt_tag"), str) or not _TAG_RE.match(receipt["receipt_tag"]):
        raise StatementError("receipt tag is malformed")
    return receipt


def submit(statement: dict, command: list[str], timeout_s: int,
           transport: Transport = run_transport) -> tuple[dict | None, str | None]:
    """Send one statement. Returns (receipt, None) or (None, error text)."""
    payload = audit.canonical(statement) + b"\n"
    try:
        code, out, err = transport(command, payload, timeout_s, MAX_RECEIPT_BYTES)
    except subprocess.TimeoutExpired:
        return None, f"witness command timed out after {timeout_s} s"
    except OSError as exc:
        return None, f"witness command could not run: {exc.strerror or exc}"
    if not out.strip():
        return None, f"witness command exited {code} without a receipt: {sanitize(err.strip(), 300)}"
    try:
        return parse_receipt(out.strip(), statement), None
    except StatementError as exc:
        return None, f"witness answer was not a valid receipt ({exc}); exit {code}"


# ------------------------------------------------------------------ auditor side: exports

def parse_export(raw: bytes) -> dict:
    if len(raw) > MAX_EXPORT_BYTES:
        raise ClearShieldError("witness export is too large.")
    try:
        data = json.loads(raw)
    except ValueError:
        raise ClearShieldError("witness export is not valid JSON.") from None
    if not isinstance(data, dict) or data.get("clearshield_witness_export") != EXPORT_VERSION:
        raise ClearShieldError("not a ClearShield witness export.")
    if not isinstance(data.get("stream"), str) or not isinstance(data.get("checkpoints"), list) \
            or not isinstance(data.get("rejections"), list):
        raise ClearShieldError("witness export is missing its stream or checkpoint list.")
    for cp in data["checkpoints"]:
        if not (isinstance(cp, dict) and isinstance(cp.get("segment"), int) and isinstance(cp.get("seq"), int)
                and isinstance(cp.get("tag"), str) and _TAG_RE.match(cp["tag"])):
            raise ClearShieldError("witness export contains a malformed checkpoint.")
    return data


def export_authentic(data: dict, witness_key: bytes) -> bool:
    body = {k: v for k, v in data.items() if k != "export_tag"}
    tag = data.get("export_tag")
    return isinstance(tag, str) and hmac.compare_digest(audit.compute_tag(witness_key, body), tag)


def receipt_authentic(receipt: dict, witness_key: bytes) -> bool:
    body = {k: v for k, v in receipt.items() if k != "receipt_tag"}
    tag = receipt.get("receipt_tag")
    return isinstance(tag, str) and hmac.compare_digest(audit.compute_tag(witness_key, body), tag)


def read_witness_key(path: str) -> bytes:
    """Read a witness key copied to an auditor's machine. Never place it on the monitored host."""
    with open(path, "rb") as fh:
        key = fh.read(audit.KEY_BYTES + 1)
    if len(key) != audit.KEY_BYTES:
        raise ClearShieldError(f"witness key at {path} is not {audit.KEY_BYTES} bytes.")
    return key


def describe_receipt(receipt: dict) -> dict:
    """The parts of a receipt worth keeping in the host's own audit log."""
    return {"status": receipt["status"], "reason": receipt.get("reason"), "witness": receipt.get("witness"),
            "witness_seq": receipt.get("witness_seq"), "received_at": receipt.get("received_at"),
            "receipt_sha256": hashlib.sha256(audit.canonical(receipt)).hexdigest()}
