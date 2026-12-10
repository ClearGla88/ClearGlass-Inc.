# NEXUS ontology, version 0.1

The schema for the NEXUS entity graph: what a node is, what an edge is, and
what every edge must carry before it is stored.

**Source.** The vocabulary is the STIX Version 2.1 OASIS Standard, 10 June 2021
(<https://docs.oasis-open.org/cti/stix/v2.1/os/stix-v2.1-os.html>). Section
numbers (§) refer to it. Nothing in the vocabulary is a ClearGlass invention.
Rules that go further than STIX are marked `CG-` and say why.

## Method: competency questions

An ontology is specified by the questions it must answer and tested by
answering them (Grüninger and Fox, "Methodology for the Design and
Evaluation of Ontologies", IJCAI-95 workshop, 1995). The three questions
below come from the NEXUS description. Each one is a test in
`tests/test_analysis.py`, run against the synthetic fixture in
`examples/sample_bundle.json`.

| | Question | Answered by |
|---|---|---|
| CQ1 | Does a newly seen address, domain or URL connect, through infrastructure only, to a known intrusion set, threat actor or campaign? Through which assertions? | `analysis.trace` |
| CQ2 | If one asset fails or is breached, which assets depend on it, directly or through others, and along which chain? | `analysis.blast_radius` |
| CQ3 | For every hop in every answer: which relationship, asserted by whom, on what evidence, at what confidence? | the profile (refuses edges without it) and `analysis.Hop` |

Two items from the NEXUS description are out of scope, on purpose:

- **Zero-trust identity mapping.** It needs directory data (users, groups,
  role assignments, sessions) and a different vocabulary; STIX describes
  threats, not an organization's access model. Attack-path tools built for
  directory data already exist and should be evaluated before building one.
- **Agent drift monitoring** ("agent EXECUTES optimizer"). That is internal
  telemetry, not threat intelligence. It belongs in the append-only audit
  tables of `clearglass-agent-office/`, not in this graph.

## Nodes

A node is a current, unrevoked STIX Domain Object (19 types, §4) or STIX
Cyber-observable Object (18 types, §6), as §5.1 requires of relationship
endpoints. The types v0.1 exercises:

| Modelling need | STIX type | Notes |
|---|---|---|
| A client's own system (parser, dashboard, portal) | `infrastructure` | §4.8 covers "device or server that are part of defense" and "database servers targeted by an attack" |
| Attacker infrastructure (C2 cluster) | `infrastructure` | `infrastructure_types` from the open vocabulary, for example `command-and-control` |
| A tracked group | `intrusion-set`, `threat-actor`, `campaign` | attribution between them is a relationship, never a property |
| An observable | `ipv4-addr`, `ipv6-addr`, `domain-name`, `url`, `email-addr`, `x509-certificate` | identified deterministically, see below |
| Who said it | `identity` | referenced by `created_by_ref` |

**Deterministic identifiers.** An SCO's id is a UUIDv5 in the namespace
`00abedb4-aa42-466c-9c01-fed23315a9b7`, named by the RFC 8785 serialization of
its ID contributing properties (§2.9). Two reports that mention 198.51.100.23
therefore name the same node, which is how reports from different sources
merge. `ontology.sco_id` implements this for the seven SCO types identified
by a single string or integer. The spec's own example identifiers cannot be
used as test vectors: the same address appears in them under three different
ids, two of them random version-4 UUIDs. The implementation follows the
normative text and is tested for it (`tests/test_ontology.py::TestScoId`); it
has not been cross-checked against the OASIS reference library.

STIX does not normalize case, so `Example.COM` and `example.com` get different
ids. Write domain values in lowercase before creating objects (DNS names are
case-insensitive, RFC 4343).

## Edges

An edge is a current, unrevoked `relationship` (§5.1) between two nodes. Only
relationships the specification defines are accepted:

- the 137 (source type, relationship type, target type) rows of the
  specification's relationship tables (§4.1.2 to §4.19.2, and the SCO tables
  in §6), in `nexus_graph/ontology.py`;
- the common relationships of §3.7: `related-to` between any two nodes,
  `derived-from` and `duplicate-of` between nodes of the same type.

The table was extracted from the specification text by script and compared
with the table in the OASIS `stix2-validator` 3.3.2 package. Two differences,
settled by the specification:

- the validator lists vulnerability `impacts` infrastructure and "tools";
  the word "impacts" does not occur in the specification and "tools" is not a
  type, so neither is accepted;
- the specification lists malware `targets` vulnerability (§4.11.2); the
  validator omits it, and it is accepted here.

One editorial slip in the specification is resolved in favour of the
defining table: the malware-analysis table (§4.12.2) and the relationship
summary name `analysis-of`; one reverse table in §4.11.2 says `av-analysis-of`.

**Dependency edges (CQ2).** Blast radius follows `infrastructure uses
infrastructure` and `infrastructure consists-of infrastructure`, both from
§4.8.2, so no custom `depends-on` is needed. In both, harm to the target
reaches the source. `communicates-with` is deliberately not a dependency.

**Linking edges (CQ1).** A trace may pass only through `infrastructure`,
`ipv4-addr`, `ipv6-addr`, `domain-name`, `url`, `x509-certificate` and
`email-addr` (an allowlist, `ontology.INFRASTRUCTURE_PIVOTS`). Locations,
identities, autonomous systems, attack patterns, vulnerabilities, tools and
malware families are shared by unrelated actors; passing through them would
link groups that only share a country, a hosting provider or a technique.
`tests/test_analysis.py` shows the shared-location case refused by default
and found only when an analyst widens the set.

**Confidence.** A path reports its weakest hop. No combined probability is
computed: stored confidences are analyst judgements on a 0 to 100 scale
(§3.2), not independent probabilities, and multiplying them would invent
precision.

## What every edge must carry

| On | Property | Rule | Why |
|---|---|---|---|
| relationship, sighting | `created_by_ref` (an identity) | `CG-PROVENANCE` | §3.2: when it is omitted, "the source of this information is undefined" |
| relationship, sighting | at least one `external_references` entry | `CG-PROVENANCE` | the evidence the assertion rests on |
| relationship, sighting | `confidence`, 0 to 100 | `CG-CONFIDENCE` | without it, a guess and a confirmed fact look the same |
| SDO, SRO | `object_marking_refs` (TLP) | `CG-MARKING` (warning) | who the assertion may be shared with |
| `attributed-to` | two or more distinct source names | `CG-SINGLE-SOURCE` (warning) | attribution on one source is flagged for review, not refused |

## Rules

`STIX-` rules restate a MUST of the specification. `CG-` rules are the
ClearGlass profile. Errors refuse the bundle; warnings are reported and the
bundle is stored.

| Rule | Level | Basis |
|---|---|---|
| `STIX-OBJECT` | error | §3.2: a STIX object is a JSON object |
| `STIX-TYPE` | error | §3.2: `type` is required |
| `STIX-ID` | error | §2.9: `object-type--UUID`, RFC 4122 UUID, prefix equals `type` |
| `STIX-SPEC-VERSION` | error | §3.2: `spec_version` MUST be 2.1; absent means 2.0 for everything but SCOs |
| `STIX-TIMESTAMPS` | error | §2.16, §3.2: RFC 3339 in UTC, at least millisecond precision, `modified` not before `created` |
| `STIX-CONFIDENCE` | error | §3.2: integer from 0 to 100 |
| `STIX-REVOKED` | error | §3.2: boolean |
| `STIX-CREATED-BY` | error | §3.2: the id of an identity |
| `STIX-EXTERNAL-REF` | error | §2.5: `source_name` plus `description`, `url` or `external_id` |
| `STIX-MARKING-REF` | error | §3.2: `object_marking_refs` lists marking-definition ids |
| `STIX-REL-TYPE` | error | §5.1: a-z, 0-9 and hyphen |
| `STIX-REL-ENDPOINTS` | error | §5.1: `source_ref` and `target_ref` reference an SDO or SCO |
| `STIX-SIGHTING` | error | §5.2: `sighting_of_ref` references only an SDO |
| `STIX-BUNDLE` | error | §8: type `bundle`, a bundle id, a list of objects |
| `STIX-VERSION-CONFLICT` | error | §3.6: one id and `modified` pair always has the same properties and values |
| `STIX-VERSION-CREATOR` | error | §3.6: only the object creator may create new versions |
| `STIX-REVOKED-FINAL` | error | §3.6: revocation is permanent; no later versions |
| `CG-CORE-TYPES` | error | only the STIX 2.1 core object types; custom objects need an owner decision |
| `CG-ID-LOWERCASE` | error | one object, one key: identifiers in lowercase (the RFC 4122 output form) |
| `CG-TIMESTAMP-PRECISION` | error | at most nine fractional digits, so versions order exactly |
| `CG-VOCABULARY` | error | the relationship is in the specification's tables (§5.1 itself only says SHOULD) |
| `CG-PROVENANCE` | error | every relationship and sighting names its creator and at least one external reference |
| `CG-CONFIDENCE` | error | every relationship and sighting carries a confidence |
| `CG-UNRESOLVED-REF` | error at ingest, warning in `validate` | creator, endpoints and sighted object resolve in the bundle or the store |
| `CG-MARKING` | warning | SDOs and SROs carry a TLP marking |
| `CG-SINGLE-SOURCE` | warning | attribution rests on two or more distinct sources |
| `CG-SCO-ID` | warning | §2.9 SHOULD: deterministic SCO ids; a random id stops reports from merging |
| `CG-SCO-VARIANT` | warning | SCOs are not versioned (§3.6): the first copy stored is kept |

`tests/test_profile.py` fails if a rule in `profile.RULES` is missing here.

## History

A version is an (`id`, `modified`) pair (§3.6). The store keeps every version
in an append-only table; triggers refuse UPDATE and DELETE. The current state
of an object is its version with the latest `modified`; a revoked current
version removes the object and its edges from the graph. A new version must
come from the object's creator, and nothing may follow a revocation. SCOs and
marking definitions are not versioned: an SCO seen again with different
properties keeps its first copy (`CG-SCO-VARIANT`), and a changed marking
definition is a conflict. Each bundle is ingested in one transaction.

## Changing the ontology

STIX allows any relationship name (§5.1, "MAY be any string"); this profile
does not. A custom relationship or object type is an owner decision. If one
is approved, add it to an explicit extension table in `ontology.py` with the
reason, extend `is_spec_relationship` to consult it, document it here and add
the test that shows which competency question needs it.
