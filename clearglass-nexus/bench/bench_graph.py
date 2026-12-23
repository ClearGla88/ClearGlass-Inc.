"""Measure the SQLite store on synthetic graphs.

    python3 bench/bench_graph.py                     # 1k, 10k and 100k assets
    python3 bench/bench_graph.py --sizes 1000 5000

Each size runs in a fresh process, so memory figures do not carry over.
All data is synthetic: assets are numbered, addresses come from the private
10.0.0.0/8 range (RFC 1918) and domains end in .example (RFC 2606).

Per size, the graph holds:
  * N client assets, each using its parent in a binary tree, plus N/2
    extra "uses" links from a later asset to an earlier one;
  * N/10 IPv4 addresses in C2 clusters of ten, one intrusion set per ten
    clusters, and N/20 domains that each resolve to two addresses.
The blast radius starts at the tree root, so it reaches every asset: the
worst case. The trace starts at one address and searches four hops.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import random
import resource
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid

PKG_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PKG_ROOT)

from nexus_graph import ontology as o  # noqa: E402
from nexus_graph.analysis import Graph, blast_radius, trace  # noqa: E402
from nexus_graph.store import GraphStore  # noqa: E402

TS = "2026-12-08T00:00:00.000Z"


def synthetic_bundle(assets: int, seed: int) -> tuple[dict, str, str]:
    """Return (bundle, tree root asset id, probe address id)."""
    rng = random.Random(seed)

    def new_id(object_type: str) -> str:
        return f"{object_type}--{uuid.UUID(int=rng.getrandbits(128), version=4)}"

    analyst = new_id("identity")
    tlp = [o.TLP_MARKINGS["white"]]

    def sdo(object_type: str, **props) -> dict:
        return {"type": object_type, "spec_version": "2.1", "id": new_id(object_type),
                "created": TS, "modified": TS, "created_by_ref": analyst,
                "object_marking_refs": tlp, **props}

    def rel(source: str, kind: str, target: str, confidence: int) -> dict:
        return sdo("relationship", relationship_type=kind, source_ref=source, target_ref=target,
                   confidence=confidence,
                   external_references=[{"source_name": "bench", "description": "synthetic"}])

    objects = [{"type": "identity", "spec_version": "2.1", "id": analyst, "created": TS,
                "modified": TS, "name": "Benchmark analyst", "identity_class": "organization",
                "object_marking_refs": tlp}]
    asset_ids = []
    for index in range(assets):
        asset = sdo("infrastructure", name=f"asset-{index}")
        objects.append(asset)
        asset_ids.append(asset["id"])
        if index:
            objects.append(rel(asset["id"], "uses", asset_ids[(index - 1) // 2], 90))
    for _ in range(assets // 2):
        later = rng.randrange(1, assets)
        objects.append(rel(asset_ids[later], "uses", asset_ids[rng.randrange(0, later)], 60))

    address_ids = []
    for index in range(max(10, assets // 10)):
        value = f"10.{(index >> 16) & 255}.{(index >> 8) & 255}.{index & 255}"
        address = {"type": "ipv4-addr", "spec_version": "2.1",
                   "id": o.sco_id("ipv4-addr", value), "value": value}
        objects.append(address)
        address_ids.append(address["id"])
    cluster_ids = []
    for start in range(0, len(address_ids), 10):
        cluster = sdo("infrastructure", name=f"c2-{start // 10}",
                      infrastructure_types=["command-and-control"])
        objects.append(cluster)
        cluster_ids.append(cluster["id"])
        for address_id in address_ids[start:start + 10]:
            objects.append(rel(cluster["id"], "consists-of", address_id, 85))
    for start in range(0, len(cluster_ids), 10):
        intrusion_set = sdo("intrusion-set", name=f"set-{start // 10}")
        objects.append(intrusion_set)
        for cluster_id in cluster_ids[start:start + 10]:
            objects.append(rel(intrusion_set["id"], "uses", cluster_id, 75))
    for index in range(max(1, len(address_ids) // 2)):
        value = f"host-{index}.bench.example"
        domain = {"type": "domain-name", "spec_version": "2.1",
                  "id": o.sco_id("domain-name", value), "value": value}
        objects.append(domain)
        for address_id in rng.sample(address_ids, 2):
            objects.append(rel(domain["id"], "resolves-to", address_id, 70))

    bundle = {"type": "bundle", "id": new_id("bundle"), "objects": objects}
    return bundle, asset_ids[0], address_ids[-1]


def measure(assets: int, seed: int) -> dict:
    started = time.perf_counter()
    bundle, root, probe = synthetic_bundle(assets, seed)
    generated = time.perf_counter() - started
    relationships = sum(1 for obj in bundle["objects"] if obj["type"] == "relationship")
    with tempfile.TemporaryDirectory() as folder:
        path = os.path.join(folder, "bench.db")
        with GraphStore(path) as store:
            started = time.perf_counter()
            store.ingest(bundle)
            ingest = time.perf_counter() - started
            del bundle
            started = time.perf_counter()
            graph = Graph.from_store(store)
            load = time.perf_counter() - started
        size_mb = os.path.getsize(path) / 1e6
    started = time.perf_counter()
    radius = blast_radius(graph, root)
    blast = time.perf_counter() - started
    started = time.perf_counter()
    paths = trace(graph, probe)
    traced = time.perf_counter() - started
    return {
        "assets": assets, "objects": len(graph.nodes) + relationships,
        "relationships": relationships, "generate_s": generated, "ingest_s": ingest,
        "db_mb": size_mb, "load_s": load, "blast_s": blast,
        "blast_reached": len(radius.order), "trace_s": traced, "trace_paths": len(paths),
        "peak_rss_mb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--sizes", nargs="+", type=int, default=[1_000, 10_000, 100_000])
    parser.add_argument("--seed", type=int, default=20261208)
    parser.add_argument("--one", type=int, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.one is not None:
        print(json.dumps(measure(args.one, args.seed)))
        return 0

    print(f"Python {platform.python_version()}, SQLite {sqlite3.sqlite_version}, "
          f"{platform.system()} {platform.machine()}, {os.cpu_count()} CPUs\n")
    print("| assets | objects | relationships | ingest s | DB MB | load s | blast radius s "
          "(reached) | trace s (paths) | peak RSS MB |")
    print("|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
    for size in args.sizes:
        completed = subprocess.run([sys.executable, __file__, "--one", str(size),
                                    "--seed", str(args.seed)],
                                   capture_output=True, text=True, check=True)
        r = json.loads(completed.stdout)
        print(f"| {r['assets']:,} | {r['objects']:,} | {r['relationships']:,} "
              f"| {r['ingest_s']:.2f} | {r['db_mb']:.1f} | {r['load_s']:.2f} "
              f"| {r['blast_s']:.3f} ({r['blast_reached']:,}) "
              f"| {r['trace_s'] * 1000:.2f} ms ({r['trace_paths']}) "
              f"| {r['peak_rss_mb']:.0f} |", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
