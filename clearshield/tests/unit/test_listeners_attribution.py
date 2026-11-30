"""Listener attribution edge cases: exited processes, namespaces, dual stack, live sockets (unit).

Added for 1.0.0.dev2. Fixture /proc trees use the little-endian layout; the
live test opens real sockets on this host's loopback, wildcard and (when one
exists) a specific non-loopback IPv4 address.
"""

from __future__ import annotations

import fcntl
import os
import socket
import struct
import sys

import pytest

from clearshield_core import listeners

pytestmark = pytest.mark.skipif(sys.byteorder != "little", reason="fixtures use little-endian layout")

HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
TCP4 = HEADER + (
    "   0: 0100007F:0277 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1001 1\n"
    "   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1002 1\n"
)
TCP6 = HEADER + (
    "   0: 00000000000000000000000000000000:0016 00000000000000000000000000000000:0000 0A "
    "00000000:00000000 00:00000000 00000000     0        0 2001 1\n"
)


def make_proc(root, owners=None, tcp6=None, self_ns="net:[1]", bindv6only=None):
    (root / "net").mkdir(parents=True)
    (root / "net" / "tcp").write_text(TCP4)
    if tcp6 is not None:
        (root / "net" / "tcp6").write_text(tcp6)
    (root / "self" / "ns").mkdir(parents=True)
    os.symlink(self_ns, root / "self" / "ns" / "net")
    if bindv6only is not None:
        (root / "sys" / "net" / "ipv6").mkdir(parents=True)
        (root / "sys" / "net" / "ipv6" / "bindv6only").write_text(bindv6only + "\n")
    for pid, (inode, exe, ns) in (owners or {}).items():
        (root / str(pid) / "fd").mkdir(parents=True)
        (root / str(pid) / "ns").mkdir()
        os.symlink(f"socket:[{inode}]", root / str(pid) / "fd" / "3")
        os.symlink(ns, root / str(pid) / "ns" / "net")
        if exe:
            os.symlink(exe, root / str(pid) / "exe")
            (root / str(pid) / "comm").write_text(os.path.basename(exe) + "\n")
    return str(root)


def by_id(result):
    return {e["id"]: e for e in result["listeners"]}


def test_a_process_that_exits_during_attribution_is_marked_and_not_treated_as_a_new_owner(tmp_path):
    proc = make_proc(tmp_path / "proc", owners={123: (1002, None, "net:[1]")})  # exe and comm already gone
    result = listeners.collect(proc, attribute=True, budget_s=5)
    entry = by_id(result)["tcp4/0.0.0.0:22"]
    assert entry["attribution"] == "ok"
    assert entry["processes"] == [{"pid": 123, "exe": None, "comm": None, "state": "exited during attribution"}]
    baseline_owners = {"tcp4/0.0.0.0:22": ["/usr/sbin/sshd"]}
    found = listeners.compare(["tcp4/0.0.0.0:22", "tcp4/127.0.0.1:631"], result, [], baseline_owners)
    assert [f["kind"] for f in found if f["kind"] == "listener_owner_changed"] == []


def test_permission_denied_on_process_metadata_is_not_reported_as_exited(tmp_path, monkeypatch):
    proc = make_proc(tmp_path / "proc", owners={123: (1002, "/usr/sbin/sshd", "net:[1]")})
    real = os.readlink

    def readlink(path, *a, **k):
        if str(path).endswith(os.path.join("123", "exe")):
            raise PermissionError(13, "Permission denied")
        return real(path, *a, **k)

    monkeypatch.setattr(listeners.os, "readlink", readlink)
    entry = by_id(listeners.collect(proc, attribute=True, budget_s=5))["tcp4/0.0.0.0:22"]
    assert entry["processes"][0]["metadata_error"] == "permission_denied"
    assert "state" not in entry["processes"][0]


def test_unknown_owner_is_kept_apart_from_no_owner(tmp_path, monkeypatch):
    proc = make_proc(tmp_path / "proc", owners={123: (1002, "/usr/sbin/sshd", "net:[1]")})
    entry = by_id(listeners.collect(proc, attribute=True, budget_s=5))["tcp4/127.0.0.1:631"]
    assert entry["attribution"] == "unattributed: no owning process found"
    assert "kernel socket" in entry["attribution_note"]
    real = os.listdir
    monkeypatch.setattr(listeners.os, "listdir",
                        lambda p: (_ for _ in ()).throw(PermissionError(13, "denied")) if p.endswith("fd")
                        else real(p))
    entry = by_id(listeners.collect(proc, attribute=True, budget_s=5))["tcp4/127.0.0.1:631"]
    assert entry["attribution"].startswith("unattributed: insufficient permission")
    assert entry["attribution_note"].startswith("unknown")


def test_processes_in_other_network_namespaces_are_counted_and_reported(tmp_path):
    proc = make_proc(tmp_path / "proc", owners={123: (1002, "/usr/sbin/sshd", "net:[1]"),
                                                456: (9999, "/usr/bin/containerd-shim", "net:[7]"),
                                                457: (9998, "/usr/bin/nginx", "net:[7]")})
    result = listeners.collect(proc, attribute=True, budget_s=5)
    assert result["namespace"]["net"] == "net:[1]"
    assert result["namespace"]["other_net_namespaces"] == 1
    assert result["namespace"]["pids_in_other_net_namespaces"] == 2
    found = listeners.compare(["tcp4/0.0.0.0:22", "tcp4/127.0.0.1:631"], result, [])
    note = [f for f in found if f["kind"] == "listeners_in_other_namespaces_not_listed"]
    assert note and note[0]["severity"] == "info" and note[0]["detail"]["processes"] == 2


def test_namespace_coverage_is_unknown_when_attribution_is_off(tmp_path):
    proc = make_proc(tmp_path / "proc")
    ns = listeners.collect(proc, attribute=False)["namespace"]
    assert ns["net"] == "net:[1]" and ns["other_net_namespaces"] is None


@pytest.mark.parametrize("value, expected", [("0", "possible"), ("1", "unlikely"), (None, "unknown")])
def test_ipv6_wildcard_listener_carries_a_dual_stack_note(tmp_path, value, expected):
    proc = make_proc(tmp_path / "proc", tcp6=TCP6, bindv6only=value)
    result = listeners.collect(proc, attribute=False)
    entry = by_id(result)["tcp6/[::]:22"]
    assert entry["dual_stack"].startswith(expected)
    assert "dual_stack" not in by_id(result)["tcp4/0.0.0.0:22"]
    new = [f for f in listeners.compare([], result, []) if f.get("listener") == "tcp6/[::]:22"][0]
    assert new["detail"]["dual_stack"] == entry["dual_stack"] and new["severity"] == "high"


def _first_non_loopback_ipv4() -> str | None:
    for name in sorted(os.listdir("/sys/class/net")) if os.path.isdir("/sys/class/net") else []:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            try:
                raw = fcntl.ioctl(s.fileno(), 0x8915, struct.pack("256s", name[:15].encode()))  # SIOCGIFADDR
            except OSError:
                continue
        addr = socket.inet_ntoa(raw[20:24])
        if not addr.startswith("127."):
            return addr
    return None


@pytest.mark.skipif(not os.path.exists("/proc/net/tcp"), reason="needs a Linux /proc")
def test_live_kernel_loopback_wildcard_and_specific_listeners_are_scoped_and_attributed():
    specific = _first_non_loopback_ipv4()
    binds = [("127.0.0.1", "loopback"), ("0.0.0.0", "all_interfaces")]
    if specific:
        binds.append((specific, "specific_address"))
    sockets = []
    try:
        for addr, _ in binds:
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.bind((addr, 0))
            s.listen(1)
            sockets.append(s)
        result = by_id(listeners.collect("/proc", attribute=True, budget_s=10))
        for s, (addr, scope) in zip(sockets, binds):
            entry = result[f"tcp4/{addr}:{s.getsockname()[1]}"]
            assert entry["scope"] == scope and entry["address"] == addr
            assert entry["attribution"] == "ok" and os.getpid() in [p["pid"] for p in entry["processes"]]
    finally:
        for s in sockets:
            s.close()
    if not specific:
        pytest.skip("no non-loopback IPv4 address: the specific-address case was not exercised")
