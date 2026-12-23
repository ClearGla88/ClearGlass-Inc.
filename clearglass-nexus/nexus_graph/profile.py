"""ClearGlass NEXUS profile: STIX 2.1 checks plus stricter provenance rules.

Every finding names its rule, and every rule says what it rests on:

* ``STIX-*`` rules restate a MUST from the STIX 2.1 specification and cite
  the section.
* ``CG-*`` rules belong to the ClearGlass profile. They are stricter than
  STIX on purpose: the graph must never hold an edge that nobody can
  account for, so a relationship without a named creator, a source and a
  confidence is refused, even though STIX would accept it.

This module only reads the objects it is given. It never fetches, never
enriches and never fills in a missing value.
"""

from __future__ import annotations

import json
import re
import uuid
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from . import ontology as o

ERROR = "error"
WARNING = "warning"

# rule id -> (default level, basis). docs/ONTOLOGY.md lists the same rules;
# a test keeps the two in step.
RULES: dict[str, tuple[str, str]] = {
    "STIX-OBJECT": (ERROR, "STIX 2.1 §3.2: a STIX object is a JSON object"),
    "STIX-TYPE": (ERROR, "STIX 2.1 §3.2: type is required"),
    "STIX-ID": (ERROR, "STIX 2.1 §2.9: id is object-type--UUID, the prefix equals type"),
    "STIX-SPEC-VERSION": (ERROR, "STIX 2.1 §3.2: spec_version MUST be 2.1; absent means 2.0"),
    "STIX-TIMESTAMPS": (ERROR, ("STIX 2.1 §2.16, §3.2: RFC 3339 UTC, millisecond minimum, modified "
                                "not earlier than created")),
    "STIX-CONFIDENCE": (ERROR, "STIX 2.1 §3.2: confidence is an integer from 0 to 100"),
    "STIX-REVOKED": (ERROR, "STIX 2.1 §3.2: revoked is a boolean"),
    "STIX-CREATED-BY": (ERROR, "STIX 2.1 §3.2: created_by_ref is the id of an identity"),
    "STIX-EXTERNAL-REF": (ERROR, "STIX 2.1 §2.5: source_name plus description, url or external_id"),
    "STIX-MARKING-REF": (ERROR, "STIX 2.1 §3.2: object_marking_refs lists marking-definition ids"),
    "STIX-REL-TYPE": (ERROR, "STIX 2.1 §5.1: relationship_type uses a-z, 0-9 and hyphen"),
    "STIX-REL-ENDPOINTS": (ERROR, ("STIX 2.1 §5.1: source_ref and target_ref reference an SDO or "
                                   "SCO")),
    "STIX-SIGHTING": (ERROR, "STIX 2.1 §5.2: sighting_of_ref references only an SDO"),
    "STIX-BUNDLE": (ERROR, ("STIX 2.1 §8: a bundle has type bundle, a bundle id and a list of "
                            "objects")),
    "STIX-VERSION-CONFLICT": (ERROR, ("STIX 2.1 §3.6: one id and modified pair always has the same "
                                      "properties and values")),
    "STIX-VERSION-CREATOR": (ERROR, ("STIX 2.1 §3.6: only the object creator may create new "
                                     "versions")),
    "STIX-REVOKED-FINAL": (ERROR, "STIX 2.1 §3.6: revocation is permanent; no later versions"),
    "CG-CORE-TYPES": (ERROR, "ClearGlass profile: only the STIX 2.1 core object types"),
    "CG-ID-LOWERCASE": (ERROR, ("ClearGlass profile: identifiers in lowercase (RFC 4122 §3 output "
                                "form), so one object has one key")),
    "CG-TIMESTAMP-PRECISION": (ERROR, ("ClearGlass profile: at most nine fractional digits, so "
                                       "versions order exactly")),
    "CG-VOCABULARY": (ERROR, ("ClearGlass profile: the relationship is listed in the STIX 2.1 "
                              "tables (STIX itself only says SHOULD)")),
    "CG-PROVENANCE": (ERROR, ("ClearGlass profile: every relationship and sighting names its "
                              "creator and at least one external reference")),
    "CG-CONFIDENCE": (ERROR, ("ClearGlass profile: every relationship and sighting carries a "
                              "confidence")),
    "CG-UNRESOLVED-REF": (ERROR, ("ClearGlass profile: graph references resolve to an object in "
                                  "the bundle or the store")),
    "CG-MARKING": (WARNING, "ClearGlass profile: SDOs and SROs carry a data marking (TLP)"),
    "CG-SINGLE-SOURCE": (WARNING, ("ClearGlass profile: attribution rests on two or more distinct "
                                   "sources")),
    "CG-SCO-ID": (WARNING, ("STIX 2.1 §2.9 (SHOULD): SCO ids are deterministic UUIDv5 values; a "
                            "random id stops reports from merging")),
    "CG-SCO-VARIANT": (WARNING, ("ClearGlass profile: SCOs are not versioned (STIX 2.1 §3.6), so "
                                 "the first copy stored is kept and later variants are not")),
}


@dataclass(frozen=True)
class Finding:
    level: str
    rule: str
    object_id: str | None
    message: str
    basis: str

    def as_dict(self) -> dict[str, str | None]:
        return {
            "level": self.level,
            "rule": self.rule,
            "object_id": self.object_id,
            "message": self.message,
            "basis": self.basis,
        }

    def __str__(self) -> str:
        where = self.object_id or "-"
        return f"{self.level.upper():7} {self.rule:22} {where}: {self.message}"


@dataclass
class Report:
    findings: list[Finding] = field(default_factory=list)

    @property
    def errors(self) -> list[Finding]:
        return [f for f in self.findings if f.level == ERROR]

    @property
    def warnings(self) -> list[Finding]:
        return [f for f in self.findings if f.level == WARNING]

    @property
    def ok(self) -> bool:
        return not self.errors

    def add(self, rule: str, object_id: str | None, message: str, level: str | None = None):
        default_level, basis = RULES[rule]
        self.findings.append(Finding(level or default_level, rule, object_id, message, basis))

    def rules(self, level: str | None = None) -> set[str]:
        return {f.rule for f in self.findings if level is None or f.level == level}


# --- identifiers -----------------------------------------------------------

_ID_RE = re.compile(r"^([a-z][a-z0-9-]*)--([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-"
                    r"[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})$")


def parse_identifier(value: Any) -> tuple[str, uuid.UUID] | None:
    """Split ``object-type--UUID``; None unless the UUID is an RFC 4122 UUID."""
    if not isinstance(value, str):
        return None
    match = _ID_RE.match(value)
    if match is None:
        return None
    parsed = uuid.UUID(match.group(2))
    if parsed.variant != uuid.RFC_4122:
        return None
    return match.group(1), parsed


def id_type(value: Any) -> str | None:
    parsed = parse_identifier(value)
    return parsed[0] if parsed else None


# --- timestamps ------------------------------------------------------------

_TS_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$")
_MAX_FRACTION_DIGITS = 9

# Versioned with created and modified: SDOs, SROs, language-content (§7.1.1)
# and extension-definition (§7.3.1). marking-definition has created only
# (§7.2.1.1 lists modified as not applicable). SCOs are not versioned (§3.6).
VERSIONED_TYPES: frozenset[str] = (
    o.SDO_TYPES | o.SRO_TYPES | frozenset({"language-content", "extension-definition"})
)
CREATED_ONLY_TYPES: frozenset[str] = frozenset({"marking-definition"})


def timestamp_key(value: str) -> str:
    """Sortable form of a valid timestamp: the fraction padded to nine digits.

    STIX allows any number of fractional digits, so ``...27.1Z`` and
    ``...27.100Z`` are the same instant but sort differently as text. Keys
    built here compare correctly as plain strings.
    """
    match = _TS_RE.match(value)
    if match is None:
        raise ValueError(f"not a STIX timestamp: {value!r}")
    fraction = (match.group(3) or "").ljust(_MAX_FRACTION_DIGITS, "0")
    if len(fraction) > _MAX_FRACTION_DIGITS:
        raise ValueError(f"more than {_MAX_FRACTION_DIGITS} fractional digits: {value!r}")
    return f"{match.group(1)}T{match.group(2)}.{fraction}Z"


def version_key(obj: Mapping[str, Any]) -> str:
    """The version part of an object's (id, version) key; '' if unversioned.

    Call only on an object that passed validation.
    """
    if obj.get("type") in VERSIONED_TYPES:
        return timestamp_key(obj["modified"])
    return ""


def canonical_body(obj: Mapping[str, Any]) -> str:
    """Stable JSON text of an object, for comparing two copies of a version."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _check_timestamp(report: Report, oid: str | None, name: str, value: Any) -> str | None:
    if value is None:
        report.add("STIX-TIMESTAMPS", oid, f"{name} is required")
        return None
    if not isinstance(value, str):
        report.add("STIX-TIMESTAMPS", oid, f"{name} must be a string timestamp")
        return None
    match = _TS_RE.match(value)
    if match is None:
        report.add("STIX-TIMESTAMPS", oid,
                   f"{name} {value!r} is not YYYY-MM-DDTHH:mm:ss[.s+]Z in UTC")
        return None
    fraction = match.group(3) or ""
    if len(fraction) < 3:
        report.add("STIX-TIMESTAMPS", oid,
                   f"{name} {value!r} needs at least millisecond precision (three digits)")
        return None
    if len(fraction) > _MAX_FRACTION_DIGITS:
        report.add("CG-TIMESTAMP-PRECISION", oid,
                   f"{name} {value!r} has more than {_MAX_FRACTION_DIGITS} fractional digits")
        return None
    try:
        datetime.strptime(f"{match.group(1)}T{match.group(2)}", "%Y-%m-%dT%H:%M:%S").replace(tzinfo=UTC)
    except ValueError:
        report.add("STIX-TIMESTAMPS", oid, f"{name} {value!r} is not a real date and time")
        return None
    return timestamp_key(value)


def _check_timestamps(report: Report, obj: Mapping[str, Any], typ: str, oid: str | None):
    if typ in VERSIONED_TYPES:
        created = _check_timestamp(report, oid, "created", obj.get("created"))
        modified = _check_timestamp(report, oid, "modified", obj.get("modified"))
        if created and modified and modified < created:
            report.add("STIX-TIMESTAMPS", oid, "modified is earlier than created")
    elif typ in CREATED_ONLY_TYPES:
        _check_timestamp(report, oid, "created", obj.get("created"))


# --- per-object checks -----------------------------------------------------

_REL_TYPE_RE = re.compile(r"^[a-z0-9-]+$")


def _external_sources(obj: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    refs = obj.get("external_references")
    return [r for r in refs if isinstance(r, Mapping)] if isinstance(refs, list) else []


def _check_external_references(report: Report, obj: Mapping[str, Any], oid: str | None):
    if "external_references" not in obj:
        return
    refs = obj["external_references"]
    if not isinstance(refs, list):
        report.add("STIX-EXTERNAL-REF", oid, "external_references must be a list")
        return
    for index, ref in enumerate(refs):
        if not isinstance(ref, Mapping):
            report.add("STIX-EXTERNAL-REF", oid, f"external_references[{index}] is not an object")
            continue
        name = ref.get("source_name")
        if not isinstance(name, str) or not name.strip():
            report.add("STIX-EXTERNAL-REF", oid,
                       f"external_references[{index}] needs a non-empty source_name")
        if not any(isinstance(ref.get(k), str) and ref.get(k).strip()
                   for k in ("description", "url", "external_id")):
            report.add("STIX-EXTERNAL-REF", oid,
                       f"external_references[{index}] needs a description, url or external_id")


def _check_provenance(report: Report, obj: Mapping[str, Any], oid: str | None, kind: str):
    if not obj.get("created_by_ref"):
        report.add("CG-PROVENANCE", oid, f"{kind} has no created_by_ref: nobody asserts it")
    if not _external_sources(obj):
        report.add("CG-PROVENANCE", oid, f"{kind} has no external reference: no evidence")
    if "confidence" not in obj:
        report.add("CG-CONFIDENCE", oid, f"{kind} has no confidence")


def _check_relationship(report: Report, obj: Mapping[str, Any], oid: str | None):
    rel = obj.get("relationship_type")
    rel_ok = isinstance(rel, str) and _REL_TYPE_RE.match(rel) is not None
    if not rel_ok:
        report.add("STIX-REL-TYPE", oid, f"relationship_type {rel!r} is missing or malformed")
    endpoint_types = []
    for name in ("source_ref", "target_ref"):
        ref_type = id_type(obj.get(name))
        if ref_type is None:
            report.add("STIX-REL-ENDPOINTS", oid, f"{name} is missing or not an identifier")
        elif ref_type not in o.NODE_TYPES:
            report.add("STIX-REL-ENDPOINTS", oid,
                       f"{name} points to a {ref_type}, not an SDO or SCO")
        else:
            endpoint_types.append(ref_type)
    if rel_ok and len(endpoint_types) == 2:
        source_type, target_type = endpoint_types
        if not o.is_spec_relationship(source_type, rel, target_type):
            report.add("CG-VOCABULARY", oid,
                       f"{source_type} {rel} {target_type} is not a STIX 2.1 relationship")
    _check_provenance(report, obj, oid, "relationship")
    if rel == "attributed-to":
        names = {r.get("source_name") for r in _external_sources(obj)
                 if isinstance(r.get("source_name"), str)}
        if len(names) < 2:
            report.add("CG-SINGLE-SOURCE", oid,
                       f"attribution rests on {len(names)} distinct source(s)")


def _check_sighting(report: Report, obj: Mapping[str, Any], oid: str | None):
    ref_type = id_type(obj.get("sighting_of_ref"))
    if ref_type is None:
        report.add("STIX-SIGHTING", oid, "sighting_of_ref is missing or not an identifier")
    elif ref_type not in o.SDO_TYPES:
        report.add("STIX-SIGHTING", oid, f"sighting_of_ref points to a {ref_type}, not an SDO")
    _check_provenance(report, obj, oid, "sighting")


def _check_sco_id(report: Report, obj: Mapping[str, Any], typ: str, oid: str | None):
    prop = o.ID_CONTRIBUTING_PROPERTY.get(typ)
    if prop is None or prop not in obj or oid is None:
        return
    try:
        expected = o.sco_id(typ, obj[prop])
    except (TypeError, ValueError):
        return
    if oid != expected:
        report.add("CG-SCO-ID", oid, f"the deterministic id for this {typ} is {expected}")


def validate_object(obj: Any, report: Report | None = None) -> Report:
    """Check one STIX object against the specification and the profile."""
    report = report if report is not None else Report()
    if not isinstance(obj, Mapping):
        report.add("STIX-OBJECT", None, "not a JSON object")
        return report
    raw_id = obj.get("id")
    oid = raw_id if isinstance(raw_id, str) else None
    typ = obj.get("type")
    if not isinstance(typ, str) or not typ:
        report.add("STIX-TYPE", oid, "type is missing or not a string")
        return report
    if typ not in o.ALL_TYPES:
        report.add("CG-CORE-TYPES", oid, f"{typ!r} is not a STIX 2.1 core object type")
        return report

    parsed = parse_identifier(raw_id)
    if parsed is None:
        report.add("STIX-ID", oid, f"id {raw_id!r} is not {typ}--<RFC 4122 UUID>")
    elif parsed[0] != typ:
        report.add("STIX-ID", oid, f"id prefix {parsed[0]!r} does not match type {typ!r}")
    elif raw_id != raw_id.lower():
        report.add("CG-ID-LOWERCASE", oid, "write the UUID in lowercase")

    spec_version = obj.get("spec_version")
    if typ in o.SCO_TYPES:
        if spec_version is not None and spec_version != o.SPEC_VERSION:
            report.add("STIX-SPEC-VERSION", oid, f"spec_version {spec_version!r} is not 2.1")
    elif spec_version != o.SPEC_VERSION:
        shown = "absent (which means 2.0)" if spec_version is None else repr(spec_version)
        report.add("STIX-SPEC-VERSION", oid, f"spec_version is {shown}, not 2.1")

    _check_timestamps(report, obj, typ, oid)

    if "confidence" in obj:
        value = obj["confidence"]
        if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= 100:
            report.add("STIX-CONFIDENCE", oid, f"confidence {value!r} is not an integer 0-100")
    if "revoked" in obj and not isinstance(obj["revoked"], bool):
        report.add("STIX-REVOKED", oid, "revoked must be true or false")
    if "created_by_ref" in obj and id_type(obj["created_by_ref"]) != "identity":
        report.add("STIX-CREATED-BY", oid, "created_by_ref must be the id of an identity")
    _check_external_references(report, obj, oid)
    if "object_marking_refs" in obj:
        refs = obj["object_marking_refs"]
        if not isinstance(refs, list) or any(id_type(r) != "marking-definition" for r in refs):
            report.add("STIX-MARKING-REF", oid,
                       "object_marking_refs must list marking-definition ids")

    if typ == "relationship":
        _check_relationship(report, obj, oid)
    elif typ == "sighting":
        _check_sighting(report, obj, oid)
    elif typ in o.SCO_TYPES:
        _check_sco_id(report, obj, typ, oid)

    if (typ in o.SDO_TYPES or typ in o.SRO_TYPES) and not obj.get("object_marking_refs"):
        report.add("CG-MARKING", oid, "no object_marking_refs (TLP)")
    return report


def graph_references(obj: Mapping[str, Any]) -> Iterator[tuple[str, str]]:
    """(property, id) pairs that must resolve for the object to sit in the graph.

    Marking references are left out: the four TLP definitions are predefined
    (STIX 2.1 §7.2.1.4) and are commonly referenced without being shipped.
    """
    names = ["created_by_ref"]
    if obj.get("type") == "relationship":
        names += ["source_ref", "target_ref"]
    elif obj.get("type") == "sighting":
        names.append("sighting_of_ref")
    for name in names:
        value = obj.get(name)
        if parse_identifier(value) is not None:
            yield name, value


def validate_bundle(bundle: Any, *, is_known: Callable[[str], bool] | None = None) -> Report:
    """Check a bundle and every object in it.

    With ``is_known`` (the store's lookup), references that resolve neither
    inside the bundle nor in the store are errors. Without it, the bundle is
    checked on its own and such references are reported as warnings.
    """
    report = Report()
    if not isinstance(bundle, Mapping) or bundle.get("type") != "bundle":
        report.add("STIX-BUNDLE", None, "top level is not an object with type 'bundle'")
        return report
    if id_type(bundle.get("id")) != "bundle":
        report.add("STIX-BUNDLE", None, f"bundle id {bundle.get('id')!r} is not bundle--<UUID>")
    objects = bundle.get("objects", [])
    if not isinstance(objects, list):
        report.add("STIX-BUNDLE", None, "objects must be a list")
        return report

    versions: dict[tuple[str, str], str] = {}
    present: set[str] = set()
    for obj in objects:
        own = validate_object(obj)
        report.findings.extend(own.findings)
        if not isinstance(obj, Mapping) or not isinstance(obj.get("id"), str):
            continue
        present.add(obj["id"])
        if own.errors:
            continue  # its version key may not be computable; already reported
        key = (obj["id"], version_key(obj))
        body = canonical_body(obj)
        if versions.setdefault(key, body) != body:
            report.add("STIX-VERSION-CONFLICT", obj["id"],
                       "two different objects share this id and modified timestamp")

    level = ERROR if is_known is not None else WARNING
    for obj in objects:
        if not isinstance(obj, Mapping):
            continue
        for name, ref in graph_references(obj):
            if ref not in present and not (is_known is not None and is_known(ref)):
                report.add("CG-UNRESOLVED-REF", obj.get("id"),
                           f"{name} {ref} is not in this bundle"
                           + (" or the store" if is_known is not None else ""), level=level)
    return report
