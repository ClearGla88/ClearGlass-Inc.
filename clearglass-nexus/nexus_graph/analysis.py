"""The questions the NEXUS ontology has to answer (its competency questions).

CQ1  Shared infrastructure: does a newly seen indicator connect, through
     infrastructure only, to a known intrusion set, threat actor or
     campaign? Which chain of assertions says so, and who made each one?
CQ2  Blast radius: if one asset fails or is breached, which assets depend on
     it, directly or through others, and along which dependency chain?
CQ3  Provenance: every hop in every answer names its relationship, its
     creator, its sources and its confidence (guaranteed by the profile,
     which refuses edges without them).

Answers are paths of stored assertions. A path's confidence is reported as
its weakest hop; no combined probability is computed, because the stored
confidences are analyst judgements, not independent probabilities.
"""

from __future__ import annotations

from collections import defaultdict, deque
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from . import ontology as o
from .store import Edge, GraphStore

DEFAULT_TRACE_TARGETS: frozenset[str] = frozenset({"intrusion-set", "threat-actor", "campaign"})


@dataclass(frozen=True)
class Graph:
    """Current nodes and edges, indexed for traversal."""

    nodes: Mapping[str, str]
    out_edges: Mapping[str, tuple[Edge, ...]]
    in_edges: Mapping[str, tuple[Edge, ...]]

    @classmethod
    def build(cls, nodes: Mapping[str, str], edges: Iterable[Edge]) -> Graph:
        out: dict[str, list[Edge]] = defaultdict(list)
        inn: dict[str, list[Edge]] = defaultdict(list)
        for edge in edges:
            # An edge to a revoked or missing object is not part of the graph.
            if edge.source_ref in nodes and edge.target_ref in nodes:
                out[edge.source_ref].append(edge)
                inn[edge.target_ref].append(edge)
        return cls(
            nodes=dict(nodes),
            out_edges={k: tuple(sorted(v, key=lambda e: (e.target_ref, e.id)))
                       for k, v in out.items()},
            in_edges={k: tuple(sorted(v, key=lambda e: (e.source_ref, e.id)))
                      for k, v in inn.items()},
        )

    @classmethod
    def from_store(cls, store: GraphStore) -> Graph:
        return cls.build(store.nodes(), store.edges())

    def require(self, node_id: str) -> str:
        if node_id not in self.nodes:
            raise KeyError(f"{node_id} is not a current object in the graph")
        return self.nodes[node_id]


@dataclass(frozen=True)
class Hop:
    edge: Edge
    from_id: str
    to_id: str

    @property
    def forward(self) -> bool:
        """True when the hop follows the relationship's own direction."""
        return self.edge.source_ref == self.from_id

    def as_dict(self) -> dict[str, Any]:
        return {"from": self.from_id, "to": self.to_id, "forward": self.forward,
                "relationship": self.edge.as_dict()}


@dataclass(frozen=True)
class Path:
    start: str
    hops: tuple[Hop, ...]

    @property
    def end(self) -> str:
        return self.hops[-1].to_id if self.hops else self.start

    @property
    def weakest_confidence(self) -> int | None:
        return min(h.edge.confidence for h in self.hops) if self.hops else None

    def as_dict(self) -> dict[str, Any]:
        return {"start": self.start, "end": self.end, "length": len(self.hops),
                "weakest_confidence": self.weakest_confidence,
                "hops": [h.as_dict() for h in self.hops]}


def _walk_back(start: str, end: str, parent: Mapping[str, tuple[str, Edge]]) -> Path:
    hops: list[Hop] = []
    node = end
    while node != start:
        previous, edge = parent[node]
        hops.append(Hop(edge, previous, node))
        node = previous
    return Path(start, tuple(reversed(hops)))


@dataclass(frozen=True)
class BlastRadius:
    """CQ2 answer: everything that depends on ``start``, nearest first."""

    start: str
    order: tuple[str, ...]
    depth: Mapping[str, int]
    parent: Mapping[str, tuple[str, Edge]]

    def path(self, node_id: str) -> Path:
        """The dependency chain from the failed asset to ``node_id``."""
        if node_id not in self.depth:
            raise KeyError(f"{node_id} is not in the blast radius of {self.start}")
        return _walk_back(self.start, node_id, self.parent)


def blast_radius(graph: Graph, start: str, *, max_depth: int | None = None,
                 propagation: frozenset[tuple[str, str, str]] = o.IMPACT_PROPAGATION,
                 ) -> BlastRadius:
    """CQ2: breadth-first walk against dependency edges.

    An edge ``A uses B`` (or ``A consists-of B``) means harm to B reaches A,
    so the walk follows edges backwards from ``start``. Each dependant is
    reported once, at its shortest distance. Cycles end the walk normally.
    """
    graph.require(start)
    depth: dict[str, int] = {}
    parent: dict[str, tuple[str, Edge]] = {}
    order: list[str] = []
    queue = deque([(start, 0)])
    seen = {start}
    while queue:
        node, level = queue.popleft()
        if max_depth is not None and level >= max_depth:
            continue
        node_type = graph.nodes[node]
        for edge in graph.in_edges.get(node, ()):
            dependant = edge.source_ref
            if dependant in seen:
                continue
            if (graph.nodes[dependant], edge.relationship_type, node_type) not in propagation:
                continue
            seen.add(dependant)
            depth[dependant] = level + 1
            parent[dependant] = (node, edge)
            order.append(dependant)
            queue.append((dependant, level + 1))
    return BlastRadius(start, tuple(order), depth, parent)


def trace(graph: Graph, start: str, *,
          target_types: frozenset[str] = DEFAULT_TRACE_TARGETS,
          pivot_types: frozenset[str] = o.INFRASTRUCTURE_PIVOTS,
          max_hops: int = 4, min_confidence: int = 0) -> list[Path]:
    """CQ1: shortest chains from ``start`` to objects of ``target_types``.

    Edges are followed in either direction, but only through objects of
    ``pivot_types``; a chain stops at the first target it reaches. Edges
    below ``min_confidence`` are ignored. Returns one shortest path per
    target found, shortest first, then strongest weakest hop.
    """
    graph.require(start)
    if max_hops < 1:
        return []
    parent: dict[str, tuple[str, Edge]] = {}
    seen = {start}
    found: list[str] = []
    queue = deque([(start, 0)])
    while queue:
        node, level = queue.popleft()
        if level >= max_hops:
            continue
        for edge in graph.out_edges.get(node, ()) + graph.in_edges.get(node, ()):
            if edge.confidence < min_confidence:
                continue
            other = edge.target_ref if edge.source_ref == node else edge.source_ref
            if other in seen:
                continue
            other_type = graph.nodes[other]
            if other_type in target_types:
                seen.add(other)
                parent[other] = (node, edge)
                found.append(other)
            elif other_type in pivot_types:
                seen.add(other)
                parent[other] = (node, edge)
                queue.append((other, level + 1))
    paths = [_walk_back(start, end, parent) for end in found]
    return sorted(paths, key=lambda p: (len(p.hops), -(p.weakest_confidence or 0), p.end))
