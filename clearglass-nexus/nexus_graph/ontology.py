"""STIX 2.1 vocabulary for the ClearGlass NEXUS graph.

Every table in this module is transcribed from the STIX Version 2.1 OASIS
Standard (10 June 2021). Section numbers in comments refer to that document.
The relationship table was extracted from the specification's own
"Relationships" tables (sections 4.1.2 to 4.19.2) and compared with the
relationship table in the OASIS stix2-validator 3.3.2 package; the two
differences are recorded next to the table.

Nothing here is a ClearGlass invention. Rules that are stricter than the
specification live in ``profile.py`` and say so.
"""

from __future__ import annotations

import json
import uuid

SPEC_NAME = "STIX Version 2.1, OASIS Standard, 10 June 2021"
SPEC_URL = "https://docs.oasis-open.org/cti/stix/v2.1/os/stix-v2.1-os.html"
SPEC_VERSION = "2.1"

# Section 4: the 19 STIX Domain Objects.
SDO_TYPES: frozenset[str] = frozenset({
    "attack-pattern", "campaign", "course-of-action", "grouping", "identity",
    "incident", "indicator", "infrastructure", "intrusion-set", "location",
    "malware", "malware-analysis", "note", "observed-data", "opinion", "report",
    "threat-actor", "tool", "vulnerability",
})

# Section 6: the 18 STIX Cyber-observable Objects.
SCO_TYPES: frozenset[str] = frozenset({
    "artifact", "autonomous-system", "directory", "domain-name", "email-addr",
    "email-message", "file", "ipv4-addr", "ipv6-addr", "mac-addr", "mutex",
    "network-traffic", "process", "software", "url", "user-account",
    "windows-registry-key", "x509-certificate",
})

# Section 5: STIX Relationship Objects.
SRO_TYPES: frozenset[str] = frozenset({"relationship", "sighting"})

# Section 7: STIX Meta Objects.
META_TYPES: frozenset[str] = frozenset({
    "language-content", "marking-definition", "extension-definition",
})

ALL_TYPES: frozenset[str] = SDO_TYPES | SCO_TYPES | SRO_TYPES | META_TYPES

# Section 5.1: source_ref and target_ref "MUST be an ID reference to an SDO or
# SCO". These are the types that can be nodes in the graph.
NODE_TYPES: frozenset[str] = SDO_TYPES | SCO_TYPES

# Section 7.2.1.4: the four predefined TLP 1.0 marking definitions. Producers
# may reference these ids without shipping the objects.
TLP_MARKINGS: dict[str, str] = {
    "white": "marking-definition--613f2e26-407d-48c7-9eca-b8e91df99dc9",
    "green": "marking-definition--34098fce-860f-48ae-8e50-ebd3cc5e41da",
    "amber": "marking-definition--f88d31f6-486f-44da-b317-01333bde0b82",
    "red": "marking-definition--5e57c739-391a-4eb3-b6be-7d15ca92d5ed",
}

# Sections 4.1.2 to 4.19.2 and the SCO relationship tables in section 6:
# every (source type, relationship type, target type) the specification
# defines, 137 in all. "<All STIX Cyber-observable Objects>" in the
# infrastructure consists-of row is expanded to the 18 SCO types.
#
# Differences from the stix2-validator 3.3.2 table, settled by the spec text:
# * The validator lists vulnerability "impacts" infrastructure and "tools".
#   The word "impacts" does not occur in the specification, and "tools" is
#   not a STIX type. Both entries are left out.
# * The specification lists malware "targets" vulnerability (section 4.11.2);
#   the validator omits it. It is included.
# * The malware-analysis table (section 4.12.2) and the relationship summary
#   name "analysis-of"; one reverse-relationship table in section 4.11.2
#   says "av-analysis-of". The defining table wins.
SPEC_RELATIONSHIPS_BY_SOURCE: dict[str, dict[str, tuple[str, ...]]] = {
    "attack-pattern": {
        "delivers": ("malware",),
        "targets": ("identity", "location", "vulnerability"),
        "uses": ("malware", "tool"),
    },
    "campaign": {
        "attributed-to": ("intrusion-set", "threat-actor"),
        "compromises": ("infrastructure",),
        "originates-from": ("location",),
        "targets": ("identity", "location", "vulnerability"),
        "uses": ("attack-pattern", "infrastructure", "malware", "tool"),
    },
    "course-of-action": {
        "investigates": ("indicator",),
        "mitigates": ("attack-pattern", "indicator", "malware", "tool", "vulnerability"),
        "remediates": ("malware", "vulnerability"),
    },
    "domain-name": {
        "resolves-to": ("domain-name", "ipv4-addr", "ipv6-addr"),
    },
    "identity": {
        "located-at": ("location",),
    },
    "indicator": {
        "based-on": ("observed-data",),
        "indicates": (
            "attack-pattern", "campaign", "infrastructure", "intrusion-set", "malware",
            "threat-actor", "tool",
        ),
    },
    "infrastructure": {
        "communicates-with": ("domain-name", "infrastructure", "ipv4-addr", "ipv6-addr", "url"),
        "consists-of": (
            "artifact", "autonomous-system", "directory", "domain-name", "email-addr",
            "email-message", "file", "infrastructure", "ipv4-addr", "ipv6-addr", "mac-addr",
            "mutex", "network-traffic", "observed-data", "process", "software", "url",
            "user-account", "windows-registry-key", "x509-certificate",
        ),
        "controls": ("infrastructure", "malware"),
        "delivers": ("malware",),
        "has": ("vulnerability",),
        "hosts": ("malware", "tool"),
        "located-at": ("location",),
        "uses": ("infrastructure",),
    },
    "intrusion-set": {
        "attributed-to": ("threat-actor",),
        "compromises": ("infrastructure",),
        "hosts": ("infrastructure",),
        "originates-from": ("location",),
        "owns": ("infrastructure",),
        "targets": ("identity", "location", "vulnerability"),
        "uses": ("attack-pattern", "infrastructure", "malware", "tool"),
    },
    "ipv4-addr": {
        "belongs-to": ("autonomous-system",),
        "resolves-to": ("mac-addr",),
    },
    "ipv6-addr": {
        "belongs-to": ("autonomous-system",),
        "resolves-to": ("mac-addr",),
    },
    "malware": {
        "authored-by": ("intrusion-set", "threat-actor"),
        "beacons-to": ("infrastructure",),
        "communicates-with": ("domain-name", "ipv4-addr", "ipv6-addr", "url"),
        "controls": ("malware",),
        "downloads": ("file", "malware", "tool"),
        "drops": ("file", "malware", "tool"),
        "exfiltrates-to": ("infrastructure",),
        "exploits": ("vulnerability",),
        "originates-from": ("location",),
        "targets": ("identity", "infrastructure", "location", "vulnerability"),
        "uses": ("attack-pattern", "infrastructure", "malware", "tool"),
        "variant-of": ("malware",),
    },
    "malware-analysis": {
        "analysis-of": ("malware",),
        "characterizes": ("malware",),
        "dynamic-analysis-of": ("malware",),
        "static-analysis-of": ("malware",),
    },
    "threat-actor": {
        "attributed-to": ("identity",),
        "compromises": ("infrastructure",),
        "hosts": ("infrastructure",),
        "impersonates": ("identity",),
        "located-at": ("location",),
        "owns": ("infrastructure",),
        "targets": ("identity", "location", "vulnerability"),
        "uses": ("attack-pattern", "infrastructure", "malware", "tool"),
    },
    "tool": {
        "delivers": ("malware",),
        "drops": ("malware",),
        "has": ("vulnerability",),
        "targets": ("identity", "infrastructure", "location", "vulnerability"),
        "uses": ("infrastructure",),
    },
}

SPEC_RELATIONSHIPS: frozenset[tuple[str, str, str]] = frozenset(
    (source, relationship, target)
    for source, relationships in SPEC_RELATIONSHIPS_BY_SOURCE.items()
    for relationship, targets in relationships.items()
    for target in targets
)

# Section 3.7: common relationships, defined for all SDOs and SCOs.
# derived-from and duplicate-of join objects "of same type"; related-to joins
# objects "of any type".
SAME_TYPE_RELATIONSHIPS: frozenset[str] = frozenset({"derived-from", "duplicate-of"})
ANY_TYPE_RELATIONSHIPS: frozenset[str] = frozenset({"related-to"})
COMMON_RELATIONSHIPS: frozenset[str] = SAME_TYPE_RELATIONSHIPS | ANY_TYPE_RELATIONSHIPS


def is_spec_relationship(source_type: str, relationship_type: str, target_type: str) -> bool:
    """True when the specification defines this relationship between these types."""
    if source_type not in NODE_TYPES or target_type not in NODE_TYPES:
        return False
    if relationship_type in ANY_TYPE_RELATIONSHIPS:
        return True
    if relationship_type in SAME_TYPE_RELATIONSHIPS:
        return source_type == target_type
    return (source_type, relationship_type, target_type) in SPEC_RELATIONSHIPS


# Dependency edges for blast-radius analysis, chosen from the specification's
# own vocabulary rather than a custom "depends-on". Section 4.8 says the
# Infrastructure object covers "device or server that are part of defense"
# and "database servers targeted by an attack", so it can model a client's
# own systems. In both edges below, harm to the target reaches the source:
# "uses" is "this infrastructure uses this other infrastructure to achieve its
# objectives" and "consists-of" lists "the objects that are used to make up an
# infrastructure instance" (section 4.8.2).
IMPACT_PROPAGATION: frozenset[tuple[str, str, str]] = frozenset({
    ("infrastructure", "uses", "infrastructure"),
    ("infrastructure", "consists-of", "infrastructure"),
})

# Node types a "shared infrastructure" search may pass through. This is an
# allowlist so that a new or unexpected type never links two objects by
# accident. Locations, identities, autonomous systems, attack patterns,
# vulnerabilities, tools and malware families are shared by unrelated
# actors, so passing through them produces false links; pass a wider set
# explicitly when an analyst wants that.
INFRASTRUCTURE_PIVOTS: frozenset[str] = frozenset({
    "infrastructure", "ipv4-addr", "ipv6-addr", "domain-name", "url",
    "x509-certificate", "email-addr",
})

# Section 2.9: the namespace for deterministic (UUIDv5) SCO identifiers.
SCO_NAMESPACE = uuid.UUID("00abedb4-aa42-466c-9c01-fed23315a9b7")

# Section 6: the ID contributing property of each SCO that sco_id() supports.
# Only SCOs identified by a single string or integer are listed, because the
# canonical form used below is exact (RFC 8785) for those values only.
ID_CONTRIBUTING_PROPERTY: dict[str, str] = {
    "autonomous-system": "number",
    "domain-name": "value",
    "email-addr": "value",
    "ipv4-addr": "value",
    "ipv6-addr": "value",
    "mac-addr": "value",
    "url": "value",
}

_MAX_EXACT_INTEGER = 2**53  # RFC 8785 serializes numbers as IEEE 754 doubles


def canonical_json(value: dict[str, str | int]) -> str:
    """RFC 8785 (JCS) serialization of a flat object of strings and integers.

    For such objects Python's encoder with sorted keys, no whitespace and
    ``ensure_ascii=False`` produces the JCS form: the same short escapes,
    lowercase ``\\u00xx`` for other control characters, and UTF-8 text for
    everything else. Wider inputs are refused rather than approximated.
    """
    for key, item in value.items():
        if not isinstance(key, str):
            raise TypeError("canonical_json keys must be strings")
        if isinstance(item, bool) or not isinstance(item, (str, int)):
            raise TypeError("canonical_json supports string and integer values only")
        if isinstance(item, int) and not -_MAX_EXACT_INTEGER < item < _MAX_EXACT_INTEGER:
            raise ValueError("integer is outside the range RFC 8785 represents exactly")
        if isinstance(item, str):
            try:
                item.encode("utf-8")
            except UnicodeEncodeError as exc:
                raise ValueError("string contains an unpaired surrogate") from exc
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sco_id(sco_type: str, value: str | int) -> str:
    """Deterministic identifier for an SCO, following section 2.9.

    The UUIDv5 name is the RFC 8785 serialization of the object's ID
    contributing properties, in the namespace above. Two producers that
    describe the same IP address, domain or URL get the same identifier,
    which is what lets reports from different sources merge on one node.
    """
    prop = ID_CONTRIBUTING_PROPERTY.get(sco_type)
    if prop is None:
        supported = ", ".join(sorted(ID_CONTRIBUTING_PROPERTY))
        raise ValueError(f"sco_id supports {supported}; got {sco_type!r}")
    if prop == "number":
        if isinstance(value, bool) or not isinstance(value, int):
            raise TypeError(f"{sco_type} is identified by an integer 'number'")
    elif not isinstance(value, str):
        raise TypeError(f"{sco_type} is identified by a string 'value'")
    name = canonical_json({prop: value})
    return f"{sco_type}--{uuid.uuid5(SCO_NAMESPACE, name)}"
