"""Competency questions: the ontology is only useful if it answers these."""

import pytest
from nexus_graph import ontology as o
from nexus_graph.analysis import Graph, blast_radius, trace
from nexus_graph.store import GraphStore


def load(*bundles):
    store = GraphStore()
    for bundle in bundles:
        store.ingest(bundle)
    return store, Graph.from_store(store)


@pytest.fixture
def sample_graph(sample):
    store, graph = load(sample)
    yield graph
    store.close()


def new_ip_id():
    return o.sco_id("ipv4-addr", "203.0.113.50")


# --- CQ1: shared infrastructure ------------------------------------------------

def test_cq1_a_new_ip_traces_to_a_known_intrusion_set(sample, sample_graph, named):
    paths = trace(sample_graph, new_ip_id())
    assert len(paths) == 1
    path = paths[0]
    assert path.end == named(sample, "EXAMPLE-SET-1")["id"]
    assert [(h.edge.relationship_type, h.forward) for h in path.hops] == [
        ("resolves-to", False),   # update-check.example resolves to the new IP
        ("resolves-to", True),    # ... and to the known IP
        ("consists-of", False),   # the known IP is part of the C2 cluster
        ("uses", False),          # the intrusion set uses the C2 cluster
    ]
    assert path.weakest_confidence == 70


def test_cq1_stops_at_the_hop_limit(sample_graph):
    assert trace(sample_graph, new_ip_id(), max_hops=3) == []


def test_cq1_ignores_edges_below_the_confidence_floor(sample_graph):
    assert len(trace(sample_graph, new_ip_id(), min_confidence=70)) == 1
    assert trace(sample_graph, new_ip_id(), min_confidence=71) == []


def test_cq1_does_not_link_through_a_shared_location(make):
    ip = make.sco("ipv4-addr", "198.51.100.40")
    ours, theirs = make.sdo("infrastructure"), make.sdo("infrastructure")
    canada = make.sdo("location", country="CA")
    other_set = make.sdo("intrusion-set", name="unrelated")
    store, graph = load(make.bundle(
        ip, ours, theirs, canada, other_set,
        make.rel(ours, "consists-of", ip),
        make.rel(ours, "located-at", canada),
        make.rel(theirs, "located-at", canada),
        make.rel(other_set, "uses", theirs)))
    assert trace(graph, ip["id"]) == []
    widened = trace(graph, ip["id"], pivot_types=o.INFRASTRUCTURE_PIVOTS | {"location"})
    assert [p.end for p in widened] == [other_set["id"]]
    store.close()


def test_cq1_attribution_is_reached_only_when_asked_for(sample, sample_graph, named):
    actor = named(sample, "EXAMPLE-ACTOR-1")["id"]
    assert trace(sample_graph, new_ip_id(), target_types=frozenset({"threat-actor"})) == []
    paths = trace(sample_graph, new_ip_id(), target_types=frozenset({"threat-actor"}),
                  pivot_types=o.INFRASTRUCTURE_PIVOTS | {"intrusion-set"}, max_hops=5)
    assert [p.end for p in paths] == [actor]
    assert paths[0].hops[-1].edge.relationship_type == "attributed-to"


def test_unknown_start_is_an_error(sample_graph):
    with pytest.raises(KeyError):
        trace(sample_graph, o.sco_id("ipv4-addr", "192.0.2.1"))
    with pytest.raises(KeyError):
        blast_radius(sample_graph, "infrastructure--2f2f2f2f-2f2f-4f2f-8f2f-2f2f2f2f2f2f")


# --- CQ2: blast radius ---------------------------------------------------------

def test_cq2_blast_radius_of_the_telemetry_parser(sample, sample_graph, named):
    parser = named(sample, "Example telemetry parser")["id"]
    result = blast_radius(sample_graph, parser)
    expected = {named(sample, n)["id"]: d for n, d in [
        ("Example routing module", 1), ("Example backup job", 1),
        ("Example operations dashboard", 2), ("Example client portal", 3)]}
    assert dict(result.depth) == expected
    assert parser not in result.depth


def test_cq2_each_dependant_comes_with_its_chain(sample, sample_graph, named):
    parser = named(sample, "Example telemetry parser")["id"]
    portal = named(sample, "Example client portal")["id"]
    path = blast_radius(sample_graph, parser).path(portal)
    chain = [path.start] + [h.to_id for h in path.hops]
    assert chain == [named(sample, n)["id"] for n in (
        "Example telemetry parser", "Example routing module",
        "Example operations dashboard", "Example client portal")]
    assert all(not h.forward and h.edge.relationship_type == "uses" for h in path.hops)


def test_cq2_depth_limit(sample, sample_graph, named):
    parser = named(sample, "Example telemetry parser")["id"]
    result = blast_radius(sample_graph, parser, max_depth=1)
    assert set(result.depth.values()) == {1}
    assert len(result.order) == 2


def test_cq2_attacker_infrastructure_is_not_a_dependency(sample, sample_graph, named):
    c2 = named(sample, "Example C2 cluster")["id"]
    assert blast_radius(sample_graph, c2).order == ()


def test_cq2_cycles_end_normally(make):
    a, b = make.sdo("infrastructure", name="a"), make.sdo("infrastructure", name="b")
    store, graph = load(make.bundle(a, b, make.rel(a, "uses", b), make.rel(b, "uses", a)))
    assert blast_radius(graph, a["id"]).order == (b["id"],)
    store.close()


def test_cq2_consists_of_propagates_and_communicates_with_does_not(make):
    whole, part, peer = (make.sdo("infrastructure", name=n) for n in ("whole", "part", "peer"))
    store, graph = load(make.bundle(whole, part, peer,
                                    make.rel(whole, "consists-of", part),
                                    make.rel(peer, "communicates-with", part)))
    assert blast_radius(graph, part["id"]).order == (whole["id"],)
    store.close()


# --- CQ3: provenance -----------------------------------------------------------

def test_cq3_every_edge_in_the_graph_has_provenance(sample_graph):
    edges = [e for group in sample_graph.out_edges.values() for e in group]
    assert len(edges) == 9
    for edge in edges:
        assert edge.created_by_ref.startswith("identity--")
        assert edge.sources
        assert 0 <= edge.confidence <= 100
