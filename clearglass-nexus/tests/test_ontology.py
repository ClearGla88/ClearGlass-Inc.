"""The vocabulary matches the STIX 2.1 specification, and the deterministic
SCO identifiers follow section 2.9."""

import re
import uuid

import pytest
from nexus_graph import ontology as o


def test_type_counts_match_the_specification():
    assert len(o.SDO_TYPES) == 19
    assert len(o.SCO_TYPES) == 18
    assert o.SDO_TYPES.isdisjoint(o.SCO_TYPES)
    assert o.NODE_TYPES == o.SDO_TYPES | o.SCO_TYPES


def test_relationship_table_has_every_spec_row_and_only_known_types():
    assert len(o.SPEC_RELATIONSHIPS) == 137
    for source, relationship, target in o.SPEC_RELATIONSHIPS:
        assert source in o.NODE_TYPES
        assert target in o.NODE_TYPES
        assert re.fullmatch(r"[a-z0-9-]+", relationship)


def test_validator_only_rows_are_left_out():
    # stix2-validator 3.3.2 lists vulnerability "impacts" infrastructure and
    # "tools"; neither occurs in the specification.
    assert not any(rel == "impacts" for _, rel, _ in o.SPEC_RELATIONSHIPS)
    assert "tools" not in {target for _, _, target in o.SPEC_RELATIONSHIPS}


def test_spec_row_missing_from_the_validator_is_included():
    assert ("malware", "targets", "vulnerability") in o.SPEC_RELATIONSHIPS


def test_malware_analysis_uses_the_name_from_its_defining_table():
    assert ("malware-analysis", "analysis-of", "malware") in o.SPEC_RELATIONSHIPS
    assert not any(rel == "av-analysis-of" for _, rel, _ in o.SPEC_RELATIONSHIPS)


@pytest.mark.parametrize("triple", [
    ("intrusion-set", "uses", "infrastructure"),
    ("infrastructure", "consists-of", "ipv4-addr"),
    ("infrastructure", "consists-of", "x509-certificate"),
    ("domain-name", "resolves-to", "ipv4-addr"),
    ("malware", "beacons-to", "infrastructure"),
    ("indicator", "indicates", "threat-actor"),
    ("campaign", "attributed-to", "intrusion-set"),
    ("ipv4-addr", "belongs-to", "autonomous-system"),
])
def test_spot_checks_against_the_spec_tables(triple):
    assert o.is_spec_relationship(*triple)


@pytest.mark.parametrize("triple", [
    ("infrastructure", "uses", "intrusion-set"),           # reversed
    ("infrastructure", "depends-on", "infrastructure"),    # invented
    ("ipv4-addr", "resolves-to", "domain-name"),           # reversed
    ("relationship", "related-to", "malware"),             # an SRO is not a node
])
def test_reversed_or_invented_relationships_are_not_spec(triple):
    assert not o.is_spec_relationship(*triple)


def test_common_relationships_follow_section_3_7():
    assert o.is_spec_relationship("malware", "related-to", "tool")
    assert o.is_spec_relationship("campaign", "duplicate-of", "campaign")
    assert o.is_spec_relationship("indicator", "derived-from", "indicator")
    assert not o.is_spec_relationship("campaign", "duplicate-of", "intrusion-set")
    assert not o.is_spec_relationship("indicator", "derived-from", "malware")


def test_blast_radius_edges_are_spec_relationships():
    assert all(o.is_spec_relationship(*triple) for triple in o.IMPACT_PROPAGATION)


def test_pivot_types_are_node_types():
    assert o.INFRASTRUCTURE_PIVOTS <= o.NODE_TYPES


def test_tlp_ids_are_the_predefined_marking_definitions():
    assert o.TLP_MARKINGS == {
        "white": "marking-definition--613f2e26-407d-48c7-9eca-b8e91df99dc9",
        "green": "marking-definition--34098fce-860f-48ae-8e50-ebd3cc5e41da",
        "amber": "marking-definition--f88d31f6-486f-44da-b317-01333bde0b82",
        "red": "marking-definition--5e57c739-391a-4eb3-b6be-7d15ca92d5ed",
    }


class TestScoId:
    NAMESPACE = uuid.UUID("00abedb4-aa42-466c-9c01-fed23315a9b7")

    def test_namespace_and_name_follow_section_2_9(self):
        expected = uuid.uuid5(self.NAMESPACE, '{"value":"198.51.100.23"}')
        assert o.sco_id("ipv4-addr", "198.51.100.23") == f"ipv4-addr--{expected}"

    def test_identifier_is_an_rfc_4122_version_5_uuid(self):
        value = uuid.UUID(o.sco_id("domain-name", "update-check.example").split("--")[1])
        assert value.version == 5
        assert value.variant == uuid.RFC_4122

    def test_same_value_same_id_and_different_value_different_id(self):
        assert o.sco_id("url", "https://a.example/") == o.sco_id("url", "https://a.example/")
        assert o.sco_id("url", "https://a.example/") != o.sco_id("url", "https://b.example/")
        assert o.sco_id("ipv4-addr", "198.51.100.1") != o.sco_id("ipv6-addr", "198.51.100.1")

    def test_integer_identified_type(self):
        # 64496 is reserved for documentation (RFC 5398).
        expected = uuid.uuid5(self.NAMESPACE, '{"number":64496}')
        assert o.sco_id("autonomous-system", 64496) == f"autonomous-system--{expected}"

    def test_rfc_8785_text_for_non_ascii_and_control_characters(self):
        assert o.canonical_json({"value": "bücher.example"}) == '{"value":"bücher.example"}'
        assert o.canonical_json({"value": "a\x1fb"}) == '{"value":"a\\u001fb"}'
        assert o.canonical_json({"b": "2", "a": "1"}) == '{"a":"1","b":"2"}'

    @pytest.mark.parametrize("sco_type, value, error", [
        ("ipv4-addr", 3232235777, TypeError),
        ("autonomous-system", "64496", TypeError),
        ("autonomous-system", True, TypeError),
        ("file", "a.txt", ValueError),
        ("domain-name", "bad\ud800.example", ValueError),
        ("autonomous-system", 2**60, ValueError),
    ])
    def test_refuses_inputs_it_cannot_identify_exactly(self, sco_type, value, error):
        with pytest.raises(error):
            o.sco_id(sco_type, value)
