# ClearGlass NEXUS graph core

**Design reference. It holds no threat intelligence, reads no live feed and contacts nothing.**

This package is the ontology and graph core for the NEXUS entity graph: the
schema for what a node and an edge are, a validator that refuses any edge
nobody can account for, an append-only store, and the two graph questions
NEXUS is described as answering (shared infrastructure and blast radius),
each answered with a provenance trail for every hop.

It is not the NEXUS dashboards. Several `*nexus*.html` pages at the
repository root fetch public feeds (NVD, USGS and GDELT, among others) in
the browser; this package shares no code with them. When checked on
2026-12-08, before this package, nothing in the repository stored or
queried graph data: "ontology", Neo4j and Cypher appear only in page copy
and plans. It is not a threat-intelligence feed, a monitoring service or a
platform anyone can sign in to.

## Why the ontology came first

The question was whether to scale a graph database (Neo4j, Azure Cosmos DB)
or design the ontology. There was no graph data to scale, and the shape of
the data decides the store, not the other way round. So the ontology is
built and tested, and the store is SQLite until a measured trigger says
otherwise. The evidence and the triggers are in
[`docs/DATABASE_DECISION.md`](docs/DATABASE_DECISION.md).

The ontology is STIX 2.1, the OASIS standard for exchanging cyber threat
intelligence, not a home-grown schema: anything stored here can be exported
as a STIX bundle to tools that speak STIX. The schema, every rule, and the
reasons are in [`docs/ONTOLOGY.md`](docs/ONTOLOGY.md).

## Capability states

| Capability | State | Evidence |
|---|---|---|
| STIX 2.1 vocabulary: 19 SDO and 18 SCO types, 137 relationships plus the 3 common ones | VERIFIED against the specification text | `tests/test_ontology.py` |
| Deterministic SCO identifiers (§2.9) | VERIFIED against the normative text; not cross-checked against a reference implementation | `tests/test_ontology.py::TestScoId` |
| Profile validator (STIX MUSTs plus provenance, confidence and vocabulary rules) | VERIFIED | `tests/test_profile.py` |
| Append-only, versioned store; one transaction per bundle | VERIFIED | `tests/test_store.py` |
| CQ1 shared-infrastructure trace with per-hop provenance | VERIFIED on synthetic data | `tests/test_analysis.py` |
| CQ2 blast radius with dependency chains | VERIFIED on synthetic data | `tests/test_analysis.py` |
| Zero-trust identity mapping | NOT BUILT (needs directory data; see `docs/ONTOLOGY.md`) | none |
| Agent drift monitoring | OUT OF SCOPE (internal telemetry, not threat intelligence) | none |
| Live feeds, enrichment, user interface, multiple writers | NOT BUILT | none |

VERIFIED means unit-tested. Nothing has run on real data, and no capability
here is deployed.

## What the code enforces

- **Vocabulary.** Only relationships the STIX 2.1 tables define. The table
  was extracted from the specification text and differs from the OASIS
  validator's table in two places, both settled by the specification.
- **Provenance.** Every relationship names its creator (an identity), at
  least one external reference and a confidence. Without them it is refused.
- **History.** Rows are never updated or deleted (SQLite triggers). A new
  version must come from the object's creator, nothing follows a revocation,
  and a bundle is stored whole or not at all.
- **Honest answers.** A path reports its weakest hop, not an invented
  combined probability. Traces pass only through infrastructure and
  observables, so two groups are not linked because they share a country,
  a hosting provider or a technique.

## Quick start

Standard library only; Python 3.11 or later.

```bash
cd clearglass-nexus
python3 -m nexus_graph validate examples/sample_bundle.json
python3 -m nexus_graph trace --bundle examples/sample_bundle.json "$(python3 -m nexus_graph sco-id ipv4-addr 203.0.113.50)"
python3 -m nexus_graph blast-radius --bundle examples/sample_bundle.json infrastructure--a7b202ab-a508-4235-9c97-c25799782590
python3 -m pytest tests -q
python3 bench/bench_graph.py --sizes 1000 10000
```

`--db PATH` keeps the store in a SQLite file between runs; `--json` prints
machine-readable output. The sample bundle is synthetic: addresses from the
documentation ranges (RFC 5737), domains under `.example` (RFC 2606), and
groups named `EXAMPLE-*`.

## Layout

| Path | Contents |
|---|---|
| `nexus_graph/ontology.py` | STIX 2.1 types, the relationship table, dependency and pivot sets, deterministic SCO ids |
| `nexus_graph/profile.py` | The rules (`RULES`), object and bundle validation, version keys |
| `nexus_graph/store.py` | Append-only SQLite store and ingest |
| `nexus_graph/analysis.py` | `trace` (CQ1) and `blast_radius` (CQ2) |
| `nexus_graph/cli.py` | `validate`, `trace`, `blast-radius`, `sco-id` |
| `examples/sample_bundle.json` | Synthetic fixture: 21 objects, 0 findings |
| `bench/bench_graph.py` | Synthetic benchmark behind `docs/DATABASE_DECISION.md` |
| `tests/` | 124 tests; Baseline CI runs them through the root `pytest` |

## Known limits

- Deterministic SCO ids cover seven types (single string or integer
  identifiers). They follow the normative text of §2.9 but were not compared
  with the OASIS `stix2` library, because installing it was blocked in the
  authoring session.
- STIX ids are case-sensitive: lowercase domain names before creating
  objects, or the same domain becomes two nodes.
- Sightings are validated and stored but are not traversed.
- Only the predefined TLP 1.0 markings of STIX 2.1 are known by id.
- One writer at a time: SQLite allows a single writer per database file.

## Rules for agents

- Keep it standard-library only and keep `docs/ONTOLOGY.md` in step with
  `profile.RULES` (a test enforces it).
- Never relax `CG-PROVENANCE`, `CG-CONFIDENCE` or `CG-VOCABULARY`, and never
  add a custom relationship or object type without the owner's decision.
- Never commit real intelligence, client asset data or anything that is not
  synthetic: the repository is public.
- Never add code that fetches feeds, scans, or contacts any system.
- Don't describe this package as a platform, a monitoring service, or a
  source of threat intelligence.
