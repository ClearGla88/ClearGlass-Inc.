"""The store keeps STIX 2.1 §3.6 versioning rules, is append-only, and ingests
each bundle whole or not at all."""

import sqlite3

import pytest
from nexus_graph.store import GraphStore, IngestRejected

LATER = "2026-12-09T00:00:00.000Z"
LATEST = "2026-12-10T00:00:00.000Z"


@pytest.fixture
def store():
    with GraphStore() as handle:
        yield handle


def rejected_rules(excinfo):
    return {f.rule for f in excinfo.value.report.errors}


def test_ingest_the_sample(store, sample):
    result = store.ingest(sample)
    assert (result.added, result.unchanged, result.warnings) == (21, 0, ())
    assert store.counts() == {"versions": 21, "objects": 21, "current": 21, "bundles": 1}


def test_ingesting_the_same_bundle_again_changes_nothing(store, sample):
    store.ingest(sample)
    again = store.ingest(sample)
    assert (again.added, again.unchanged) == (0, 21)
    assert store.counts()["versions"] == 21


def test_a_refused_bundle_writes_nothing(store, make):
    bad = make.sdo("infrastructure", confidence=500)
    with pytest.raises(IngestRejected) as excinfo:
        store.ingest(make.bundle(make.sdo("infrastructure"), bad))
    assert rejected_rules(excinfo) == {"STIX-CONFIDENCE"}
    assert store.counts() == {"versions": 0, "objects": 0, "current": 0, "bundles": 0}


def test_a_conflicting_version_rolls_back_the_whole_bundle(store, sample, make, named):
    store.ingest(sample)
    tampered = dict(named(sample, "Example C2 cluster"), description="rewritten")
    newcomer = make.sdo("infrastructure", name="would be added")
    with pytest.raises(IngestRejected) as excinfo:
        store.ingest(make.bundle(newcomer, tampered))
    assert rejected_rules(excinfo) == {"STIX-VERSION-CONFLICT"}
    assert store.get(newcomer["id"]) is None
    assert store.counts()["bundles"] == 1


def test_a_later_version_supersedes_and_history_is_kept(store, make):
    infra = make.sdo("infrastructure", name="v1")
    store.ingest(make.bundle(infra))
    store.ingest(make.bundle(dict(infra, name="v2", modified=LATER)))
    assert store.get(infra["id"])["name"] == "v2"
    assert [v["name"] for v in store.versions(infra["id"])] == ["v1", "v2"]


def test_versions_in_one_bundle_are_applied_in_time_order(store, make):
    infra = make.sdo("infrastructure", name="v1")
    store.ingest(make.bundle(dict(infra, name="v2", modified=LATER), infra))
    assert store.get(infra["id"])["name"] == "v2"


def test_only_the_creator_may_version_an_object(store, make):
    infra = make.sdo("infrastructure", name="v1")
    store.ingest(make.bundle(infra))
    other = make.identity(make.new_id("identity"), name="Someone else")
    forged = dict(infra, name="forged", modified=LATER, created_by_ref=other["id"])
    with pytest.raises(IngestRejected) as excinfo:
        store.ingest(make.bundle(other, forged))
    assert rejected_rules(excinfo) == {"STIX-VERSION-CREATOR"}
    assert store.get(infra["id"])["name"] == "v1"


def test_revocation_is_permanent(store, make):
    infra = make.sdo("infrastructure", name="v1")
    store.ingest(make.bundle(infra))
    store.ingest(make.bundle(dict(infra, modified=LATER, revoked=True)))
    assert store.get(infra["id"]) is None
    with pytest.raises(IngestRejected) as excinfo:
        store.ingest(make.bundle(dict(infra, name="back", modified=LATEST)))
    assert rejected_rules(excinfo) == {"STIX-REVOKED-FINAL"}


def test_stored_rows_cannot_be_updated_or_deleted(store, sample):
    store.ingest(sample)
    for statement in ("UPDATE stix_version SET confidence = 1",
                      "DELETE FROM stix_version",
                      "UPDATE ingest_log SET added = 0",
                      "DELETE FROM ingest_log"):
        with pytest.raises(sqlite3.DatabaseError, match="append-only"):
            store._conn.execute(statement)
    assert store.counts()["versions"] == 21


def test_dangling_references_are_refused(store, make):
    edge = make.rel(make.sdo("intrusion-set"), "uses", make.sdo("infrastructure"))
    with pytest.raises(IngestRejected) as excinfo:
        store.ingest(make.bundle(edge))
    assert rejected_rules(excinfo) == {"CG-UNRESOLVED-REF"}


def test_references_may_resolve_from_an_earlier_bundle(store, make):
    iset, infra = make.sdo("intrusion-set"), make.sdo("infrastructure")
    store.ingest(make.bundle(iset, infra))
    result = store.ingest(make.bundle(make.rel(iset, "uses", infra), with_identity=False))
    assert result.added == 1


def test_an_sco_seen_again_with_other_properties_keeps_the_first_copy(store, make):
    ip = make.sco("ipv4-addr", "198.51.100.30")
    store.ingest(make.bundle(ip))
    variant = dict(ip, defanged=True)
    result = store.ingest(make.bundle(variant))
    assert [w.rule for w in result.warnings] == ["CG-SCO-VARIANT"]
    assert "defanged" not in store.get(ip["id"])


def test_a_changed_marking_definition_is_a_conflict(store, make):
    marking = {"type": "marking-definition", "spec_version": "2.1",
               "id": make.new_id("marking-definition"), "created": "2026-12-08T00:00:00.000Z",
               "definition_type": "statement", "definition": {"statement": "first"}}
    store.ingest(make.bundle(marking))
    changed = dict(marking, definition={"statement": "second"})
    with pytest.raises(IngestRejected) as excinfo:
        store.ingest(make.bundle(changed))
    assert rejected_rules(excinfo) == {"STIX-VERSION-CONFLICT"}


def test_revoking_a_relationship_takes_it_out_of_the_graph(store, sample, named):
    store.ingest(sample)
    edge_id = next(o["id"] for o in sample["objects"] if o.get("relationship_type") == "uses"
                   and o["source_ref"] == named(sample, "EXAMPLE-SET-1")["id"])
    before = {e.id for e in store.edges()}
    current = store.get(edge_id)
    store.ingest({"type": "bundle", "id": "bundle--0f1d1a52-8f0e-4a1d-9e70-4c0e5b1f2a33",
                  "objects": [dict(current, modified=LATER, revoked=True)]})
    assert before - {e.id for e in store.edges()} == {edge_id}


def test_a_file_store_persists(tmp_path, sample, named):
    path = tmp_path / "nexus.db"
    with GraphStore(path) as first:
        first.ingest(sample)
    with GraphStore(path) as second:
        c2 = named(sample, "Example C2 cluster")
        assert second.get(c2["id"]) == c2
        assert second.counts()["bundles"] == 1
