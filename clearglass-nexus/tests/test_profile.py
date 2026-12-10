"""Each STIX MUST and each ClearGlass profile rule, one violation at a time."""

import os

import pytest
from nexus_graph import ontology as o
from nexus_graph import profile as p

PKG_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TS = "2026-12-08T00:00:00.000Z"


def rules(obj, level=None):
    return p.validate_object(obj).rules(level)


@pytest.fixture
def relationship(make):
    iset = make.sdo("intrusion-set", name="SET")
    infra = make.sdo("infrastructure", name="INFRA")
    return make.rel(iset, "uses", infra, confidence=80)


def test_the_sample_bundle_is_clean(sample):
    assert p.validate_bundle(sample).findings == []


def test_a_well_formed_relationship_passes(relationship):
    assert p.validate_object(relationship).findings == []


# --- STIX rules ----------------------------------------------------------------

def test_not_an_object():
    assert rules(["type", "relationship"]) == {"STIX-OBJECT"}


def test_missing_type(relationship):
    del relationship["type"]
    assert rules(relationship) == {"STIX-TYPE"}


def test_custom_types_are_refused_by_the_profile(relationship):
    relationship["type"] = "x-clearglass-asset"
    assert rules(relationship) == {"CG-CORE-TYPES"}


@pytest.mark.parametrize("bad_id", [
    "relationship--not-a-uuid",
    "indicator--44298a74-ba52-4f0c-87a3-1824e67d7fad",      # prefix is not the type
    "relationship--00000000-0000-0000-0000-000000000000",   # not an RFC 4122 variant
    None,
])
def test_identifier_form(relationship, bad_id):
    relationship["id"] = bad_id
    assert "STIX-ID" in rules(relationship)


def test_identifiers_are_lowercase(relationship):
    relationship["id"] = relationship["id"].upper().replace("RELATIONSHIP", "relationship")
    assert rules(relationship) == {"CG-ID-LOWERCASE"}


def test_spec_version_absent_means_2_0(relationship):
    del relationship["spec_version"]
    assert rules(relationship) == {"STIX-SPEC-VERSION"}


def test_sco_spec_version_is_optional(make):
    ip = make.sco("ipv4-addr", "198.51.100.7")
    del ip["spec_version"]
    assert p.validate_object(ip).findings == []
    ip["spec_version"] = "2.0"
    assert rules(ip) == {"STIX-SPEC-VERSION"}


@pytest.mark.parametrize("stamp, rule", [
    ("2026-12-08T00:00:00Z", "STIX-TIMESTAMPS"),             # no milliseconds
    ("2026-12-08T00:00:00.1Z", "STIX-TIMESTAMPS"),           # under millisecond precision
    ("2026-12-08 00:00:00.000Z", "STIX-TIMESTAMPS"),         # not RFC 3339
    ("2026-12-08T00:00:00.000+00:00", "STIX-TIMESTAMPS"),    # not written in UTC 'Z'
    ("2026-02-30T00:00:00.000Z", "STIX-TIMESTAMPS"),         # not a real date
    ("2026-12-08T00:00:00.1234567891Z", "CG-TIMESTAMP-PRECISION"),
])
def test_created_and_modified_format(relationship, stamp, rule):
    relationship["created"] = relationship["modified"] = stamp
    assert rule in rules(relationship)


def test_modified_cannot_precede_created(relationship):
    relationship["modified"] = "2026-12-07T23:59:59.999Z"
    assert rules(relationship) == {"STIX-TIMESTAMPS"}


def test_extra_precision_is_accepted_and_orders_exactly(relationship):
    relationship["modified"] = "2026-12-08T00:00:00.000000001Z"
    assert p.validate_object(relationship).findings == []
    assert p.timestamp_key("2026-12-08T00:00:27.1Z") == p.timestamp_key("2026-12-08T00:00:27.100Z")
    assert p.timestamp_key(TS) < p.timestamp_key("2026-12-08T00:00:00.000000001Z")


def test_marking_definitions_carry_created_only(make):
    marking = {"type": "marking-definition", "spec_version": "2.1",
               "id": make.new_id("marking-definition"), "created": TS,
               "definition_type": "statement", "definition": {"statement": "Unit test"}}
    assert p.validate_object(marking).findings == []
    assert p.version_key(marking) == ""


@pytest.mark.parametrize("value", [101, -1, True, "80", 80.0])
def test_confidence_range_and_type(relationship, value):
    relationship["confidence"] = value
    assert rules(relationship) == {"STIX-CONFIDENCE"}


def test_revoked_is_boolean(relationship):
    relationship["revoked"] = "yes"
    assert rules(relationship) == {"STIX-REVOKED"}


def test_created_by_ref_points_to_an_identity(relationship, make):
    relationship["created_by_ref"] = make.new_id("threat-actor")
    assert rules(relationship) == {"STIX-CREATED-BY"}


@pytest.mark.parametrize("reference", [
    {"description": "no source name"},
    {"source_name": "named but nothing else"},
    "not an object",
])
def test_external_reference_shape(relationship, reference):
    relationship["external_references"] = [reference]
    assert "STIX-EXTERNAL-REF" in rules(relationship)


def test_marking_refs_must_name_marking_definitions(relationship, make):
    relationship["object_marking_refs"] = [make.new_id("identity")]
    assert rules(relationship) == {"STIX-MARKING-REF"}


@pytest.mark.parametrize("value", ["Uses", "depends on", "", None, "usés"])
def test_relationship_type_characters(relationship, value):
    relationship["relationship_type"] = value
    assert "STIX-REL-TYPE" in rules(relationship)


@pytest.mark.parametrize("ref_type", ["relationship", "marking-definition", "bundle"])
def test_relationship_endpoints_are_sdos_or_scos(relationship, make, ref_type):
    relationship["target_ref"] = make.new_id(ref_type)
    assert rules(relationship) == {"STIX-REL-ENDPOINTS"}


def test_sighting_of_ref_must_be_an_sdo(make):
    sighting = make.sdo("sighting", sighting_of_ref=make.sco("ipv4-addr", "198.51.100.9")["id"],
                        confidence=60,
                        external_references=[{"source_name": "s", "description": "d"}])
    assert rules(sighting) == {"STIX-SIGHTING"}
    sighting["sighting_of_ref"] = make.new_id("indicator")
    assert p.validate_object(sighting).findings == []


# --- ClearGlass profile rules ------------------------------------------------

def test_vocabulary_outside_the_spec_tables_is_refused(make):
    infra = make.sdo("infrastructure")
    iset = make.sdo("intrusion-set")
    assert rules(make.rel(infra, "targets", iset)) == {"CG-VOCABULARY"}
    assert rules(make.rel(infra, "depends-on", infra)) == {"CG-VOCABULARY"}


def test_every_edge_names_who_asserts_it_and_on_what_evidence(relationship):
    del relationship["created_by_ref"]
    del relationship["external_references"]
    report = p.validate_object(relationship)
    assert [f.rule for f in report.errors] == ["CG-PROVENANCE", "CG-PROVENANCE"]


def test_every_edge_carries_a_confidence(relationship):
    del relationship["confidence"]
    assert rules(relationship) == {"CG-CONFIDENCE"}


def test_single_source_attribution_is_flagged_not_refused(make):
    iset = make.sdo("intrusion-set")
    actor = make.sdo("threat-actor")
    one = make.rel(iset, "attributed-to", actor, sources=("vendor-a", "vendor-a"))
    assert rules(one, p.WARNING) == {"CG-SINGLE-SOURCE"}
    assert rules(one, p.ERROR) == set()
    two = make.rel(iset, "attributed-to", actor, sources=("vendor-a", "vendor-b"))
    assert p.validate_object(two).findings == []


def test_objects_without_a_tlp_marking_are_flagged(relationship):
    del relationship["object_marking_refs"]
    assert rules(relationship, p.WARNING) == {"CG-MARKING"}


def test_random_sco_ids_are_flagged_because_they_stop_merging(make):
    ip = make.sco("ipv4-addr", "198.51.100.8")
    ip["id"] = make.new_id("ipv4-addr")
    report = p.validate_object(ip)
    assert report.rules() == {"CG-SCO-ID"}
    assert o.sco_id("ipv4-addr", "198.51.100.8") in report.findings[0].message


# --- bundles -------------------------------------------------------------------

@pytest.mark.parametrize("bundle", [
    {"type": "report"},
    {"type": "bundle", "id": "report--44298a74-ba52-4f0c-87a3-1824e67d7fad", "objects": []},
    {"type": "bundle", "id": "bundle--44298a74-ba52-4f0c-87a3-1824e67d7fad", "objects": {}},
    [],
])
def test_bundle_structure(bundle):
    assert "STIX-BUNDLE" in p.validate_bundle(bundle).rules()


def test_two_different_objects_cannot_share_a_version(make, relationship):
    changed = dict(relationship, confidence=10)
    report = p.validate_bundle(make.bundle(relationship, changed))
    assert "STIX-VERSION-CONFLICT" in report.rules(p.ERROR)


def test_the_same_object_twice_is_not_a_conflict(make, relationship):
    report = p.validate_bundle(make.bundle(relationship, dict(relationship)))
    assert "STIX-VERSION-CONFLICT" not in report.rules()


def test_unresolved_references_warn_alone_and_fail_against_a_store(make, relationship):
    bundle = make.bundle(relationship)
    assert p.validate_bundle(bundle).rules(p.WARNING) == {"CG-UNRESOLVED-REF"}
    against_store = p.validate_bundle(bundle, is_known=lambda ref: False)
    assert against_store.rules(p.ERROR) == {"CG-UNRESOLVED-REF"}
    assert p.validate_bundle(bundle, is_known=lambda ref: True).findings == []


def test_every_rule_is_documented():
    with open(os.path.join(PKG_ROOT, "docs", "ONTOLOGY.md"), encoding="utf-8") as handle:
        text = handle.read()
    missing = [rule for rule in p.RULES if f"`{rule}`" not in text]
    assert missing == []
