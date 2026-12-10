"""Command line for the ClearGlass NEXUS graph.

    python3 -m nexus_graph validate BUNDLE [BUNDLE ...]
    python3 -m nexus_graph blast-radius --bundle FILE NODE_ID
    python3 -m nexus_graph trace --bundle FILE NODE_ID
    python3 -m nexus_graph sco-id ipv4-addr 198.51.100.23

``--db PATH`` keeps the store in a SQLite file between runs; without it the
store lives in memory for one command. Exit status: 0 on success, 1 when a
bundle is refused, a node is unknown or validation finds errors, 2 on a
usage error.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence
from typing import NoReturn, TextIO

from . import __version__
from . import ontology as o
from .analysis import DEFAULT_TRACE_TARGETS, Graph, Path, blast_radius, trace
from .profile import validate_bundle
from .store import GraphStore, IngestRejected


def _label(store: GraphStore, object_id: str) -> str:
    obj = store.get(object_id) or {}
    for key in ("name", "value", "number"):
        if key in obj:
            return str(obj[key])
    return object_id


def _hop_lines(store: GraphStore, path: Path) -> list[str]:
    lines = []
    for hop in path.hops:
        rel = hop.edge.relationship_type
        arrow = f"--{rel}-->" if hop.forward else f"<--{rel}--"
        sources = ", ".join(hop.edge.sources)
        lines.append(f"    {_label(store, hop.from_id)} {arrow} {_label(store, hop.to_id)}"
                     f"  (confidence {hop.edge.confidence}; by {hop.edge.created_by_ref};"
                     f" sources: {sources}; {hop.edge.id})")
    return lines


def _open_store(args: argparse.Namespace, err: TextIO) -> GraphStore:
    store = GraphStore(args.db) if args.db else GraphStore()
    try:
        for path in args.bundle or []:
            result = store.ingest_file(path)
            for warning in result.warnings:
                print(f"{path}: {warning}", file=err)
    except BaseException:
        store.close()
        raise
    return store


def _cmd_validate(args: argparse.Namespace, out: TextIO) -> int:
    results, failed = [], False
    for path in args.bundles:
        with open(path, encoding="utf-8") as handle:
            bundle = json.load(handle)
        report = validate_bundle(bundle)
        failed = failed or not report.ok
        count = len(bundle.get("objects", [])) if isinstance(bundle, dict) else 0
        results.append({"path": path, "objects": count, "ok": report.ok,
                        "findings": [f.as_dict() for f in report.findings]})
        if not args.json:
            print(f"{path}: {count} objects, {len(report.errors)} errors, "
                  f"{len(report.warnings)} warnings", file=out)
            for finding in report.findings:
                print(f"  {finding}", file=out)
    if args.json:
        json.dump({"ok": not failed, "files": results}, out, indent=2)
        print(file=out)
    return 1 if failed else 0


def _cmd_blast_radius(args: argparse.Namespace, out: TextIO, err: TextIO) -> int:
    with _open_store(args, err) as store:
        graph = Graph.from_store(store)
        result = blast_radius(graph, args.node_id, max_depth=args.max_depth)
        impacted = [{"id": node, "type": graph.nodes[node], "label": _label(store, node),
                     "depth": result.depth[node], "path": result.path(node).as_dict()}
                    for node in result.order]
        if args.json:
            json.dump({"start": {"id": args.node_id, "label": _label(store, args.node_id)},
                       "impacted": impacted}, out, indent=2)
            print(file=out)
            return 0
        print(f"Blast radius of {_label(store, args.node_id)} ({args.node_id}): "
              f"{len(impacted)} dependent object(s)", file=out)
        for item in impacted:
            print(f"\n  depth {item['depth']}  {item['label']}  [{item['id']}]", file=out)
            for line in _hop_lines(store, result.path(item["id"])):
                print(line, file=out)
    return 0


def _cmd_trace(args: argparse.Namespace, out: TextIO, err: TextIO) -> int:
    targets = frozenset(args.target_type) if args.target_type else DEFAULT_TRACE_TARGETS
    pivots = frozenset(args.pivot_type) if args.pivot_type else o.INFRASTRUCTURE_PIVOTS
    with _open_store(args, err) as store:
        graph = Graph.from_store(store)
        paths = trace(graph, args.node_id, target_types=targets, pivot_types=pivots,
                      max_hops=args.max_hops, min_confidence=args.min_confidence)
        if args.json:
            json.dump({"start": {"id": args.node_id, "label": _label(store, args.node_id)},
                       "paths": [dict(p.as_dict(), target={
                           "id": p.end, "type": graph.nodes[p.end],
                           "label": _label(store, p.end)}) for p in paths]}, out, indent=2)
            print(file=out)
            return 0
        print(f"Trace from {_label(store, args.node_id)} ({args.node_id}): "
              f"{len(paths)} connection(s) within {args.max_hops} hops", file=out)
        for number, path in enumerate(paths, 1):
            print(f"\n  [{number}] {_label(store, path.end)} ({path.end}): {len(path.hops)} hops,"
                  f" weakest confidence {path.weakest_confidence}", file=out)
            for line in _hop_lines(store, path):
                print(line, file=out)
    return 0


def _cmd_sco_id(args: argparse.Namespace, out: TextIO) -> int:
    value: str | int = args.value
    if o.ID_CONTRIBUTING_PROPERTY.get(args.sco_type) == "number":
        value = int(args.value)
    print(o.sco_id(args.sco_type, value), file=out)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="nexus_graph",
        description="STIX 2.1 graph with ClearGlass provenance rules (no live data).")
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    validate = sub.add_parser("validate", help="check bundles against STIX 2.1 and the profile")
    validate.add_argument("bundles", nargs="+", metavar="BUNDLE")
    validate.add_argument("--json", action="store_true", help="machine-readable output")

    def graph_command(name: str, help_text: str) -> argparse.ArgumentParser:
        cmd = sub.add_parser(name, help=help_text)
        cmd.add_argument("node_id", help="id of the starting object")
        cmd.add_argument("--bundle", action="append", metavar="FILE",
                         help="bundle to ingest first (repeatable)")
        cmd.add_argument("--db", metavar="PATH", help="SQLite file to use as the store")
        cmd.add_argument("--json", action="store_true", help="machine-readable output")
        return cmd

    radius = graph_command("blast-radius", "objects that depend on NODE_ID (CQ2)")
    radius.add_argument("--max-depth", type=int, default=None)

    tracer = graph_command("trace", "infrastructure links from NODE_ID to known actors (CQ1)")
    tracer.add_argument("--max-hops", type=int, default=4)
    tracer.add_argument("--min-confidence", type=int, default=0)
    tracer.add_argument("--target-type", action="append", metavar="TYPE",
                        help="stop at this type (repeatable); default intrusion-set, "
                             "threat-actor, campaign")
    tracer.add_argument("--pivot-type", action="append", metavar="TYPE",
                        help="pass through this type (repeatable); replaces the default "
                             "infrastructure-only set")

    sco = sub.add_parser("sco-id", help="deterministic STIX 2.1 id for an SCO value")
    sco.add_argument("sco_type", choices=sorted(o.ID_CONTRIBUTING_PROPERTY))
    sco.add_argument("value")
    return parser


def main(argv: Sequence[str] | None = None, out: TextIO | None = None,
         err: TextIO | None = None) -> int:
    out = out or sys.stdout
    err = err or sys.stderr
    args = build_parser().parse_args(argv)
    try:
        if args.command == "validate":
            return _cmd_validate(args, out)
        if args.command == "blast-radius":
            return _cmd_blast_radius(args, out, err)
        if args.command == "trace":
            return _cmd_trace(args, out, err)
        return _cmd_sco_id(args, out)
    except IngestRejected as exc:
        print(str(exc), file=err)
        for finding in exc.report.errors:
            print(f"  {finding}", file=err)
        return 1
    except (KeyError, ValueError, TypeError, OSError) as exc:
        message = exc.args[0] if isinstance(exc, KeyError) and exc.args else exc
        print(f"error: {message}", file=err)
        return 1


def run() -> NoReturn:
    raise SystemExit(main())
