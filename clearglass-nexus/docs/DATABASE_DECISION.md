# Database decision: SQLite now, no graph database yet

**Status: proposed on 2026-12-10 for the owner's review. Nothing here is
approved until the owner says so.**

## The question

Scale the backend database (Neo4j or Azure Cosmos DB), or design the
ontology for the threat detection engine?

## Proposed decision

1. **Ontology first.** Built and tested in this package: see
   [`ONTOLOGY.md`](ONTOLOGY.md).
2. **Store: SQLite** through Python's standard library. One file,
   append-only, no service to run.
3. **Interchange: STIX 2.1 bundles.** They are the source of truth. Any
   future store is loaded by re-ingesting them, so nothing is locked to
   SQLite.

## Why

- **There was nothing to scale.** When checked on 2026-12-08, before this
  package, nothing in this repository stored or queried graph data. No
  Python, JavaScript, SQL or configuration file mentioned Neo4j, Gremlin,
  Cypher, Cosmos DB, STIX or an ontology. Where HTML pages and Markdown
  plans use those words, it is page copy: the two ClearPulse pages list
  Neo4j or Memgraph as roadmap items and show sample Cypher queries that no
  code runs.
- **The ontology decides the store.** What the store has to answer (which
  questions, how many hops) comes from the competency questions in
  [`ONTOLOGY.md`](ONTOLOGY.md). Both questions built so far run in plain
  Python over SQLite, measured below.
- **Being wrong is cheap.** Moving to another store means re-ingesting STIX
  bundles, not rewriting a data model.

## Measurements

`bench/bench_graph.py`, one run per size, seed 20261208, in the authoring
container on 2026-12-08: Python 3.13.18, SQLite 3.53.1, Linux x86_64,
4 CPUs, about 16 GB of memory. Single runs on shared hardware: indicative,
not a guarantee.

| Assets | Objects | Relationships | Ingest s | DB MB | Load s | Blast radius s (reached) | Trace (paths) | Peak RSS MB |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1,000 | 2,871 | 1,709 | 0.14 | 2.7 | 0.01 | 0.001 (999) | 0.05 ms (1) | 28 |
| 10,000 | 28,710 | 17,099 | 1.42 | 27.2 | 0.09 | 0.014 (9,999) | 0.10 ms (2) | 74 |
| 100,000 | 287,100 | 170,999 | 15.41 | 272.3 | 1.25 | 0.269 (99,999) | 0.15 ms (2) | 544 |
| 1,000,000 | 2,871,000 | 1,709,999 | 159.08 | 2,732.8 | 18.89 | 5.032 (999,999) | 0.34 ms (3) | 5,310 |

How to read it:

- **Ingest** is the whole graph as one bundle: every object validated in
  Python and stored in one transaction, during which no other writer can
  write. Time grows about tenfold per tenfold step.
- **Load** builds the in-memory adjacency from the current objects. A
  command-line run pays it on every invocation.
- **Blast radius** starts at the root of the dependency tree, so it reaches
  every other asset: the worst case.
- **Trace** searches four hops from one address. It stays under a
  millisecond at every size because it only explores that address's
  four-hop neighbourhood, which in this synthetic graph has the same shape
  at every size. A real graph can have hubs, such as a shared-hosting
  address serving thousands of domains, with far larger neighbourhoods;
  none was measured.
- **Peak RSS** covers the whole run: building the synthetic bundle in
  memory, ingesting it, loading the graph and both traversals. Which step
  sets the peak was not measured.
- **Disk** is about 950 bytes per stored object (MB here means 10^6 bytes).

At 1,000,000 assets, the numbers to watch are the 19-second load that each
command-line run pays and the 5.3 GB peak of a whole-graph run. Both have
cheaper fixes to try before a graph database: keep one process running so
the load is paid once, and ingest in smaller bundles.

## What was checked about the two named options

**Azure Cosmos DB for Apache Gremlin** (Microsoft Learn, read 2026-12-08):

- The Gremlin overview and limits pages both open with a notice. It
  recommends Azure Cosmos DB for NoSQL for "high-scale" scenarios, then
  asks: "Are you looking to implement an online analytical processing
  (OLAP) graph or migrate an existing Apache Gremlin application? Consider
  Graph in Microsoft Fabric."
  (<https://learn.microsoft.com/azure/cosmos-db/gremlin/overview>,
  <https://learn.microsoft.com/azure/cosmos-db/gremlin/limits>)
- Documented limits: a `.repeat()` step runs at most 32 iterations, so "any
  traversal is limited to at most 32 hops between vertices"; a 30-second
  traversal timeout; an operator depth of 400; a 64 KB script.
- The limits page calls the engine "an OLTP database with vast majority of
  traversals completing within milliseconds" and sends OLAP queries to
  Apache Spark. A blast radius that reaches every asset is a whole-graph
  query. The hop limit would not bind (the deepest chain in the
  1,000,000-asset benchmark is at most 19 hops), but whether such a query
  finishes inside the 30-second timeout was not tested.
- This is not a retirement notice. Microsoft does point existing Gremlin
  applications to another product, which is a reason not to start a new
  build on it.

**Neo4j** was not evaluated. If a trigger below fires, evaluate it and the
alternatives against the workload that failed.

## Triggers to revisit

Revisit the store when any one of these is true, with evidence:

1. **Writers that cannot take turns.** SQLite "will only allow one writer
   at any instant in time". The same page notes that most write
   transactions take milliseconds, so writers can take turns, and
   recommends a client/server engine when many writers must write at the
   same instant and cannot queue (<https://www.sqlite.org/whentouse.html>).
   Here one bundle is one write transaction, so a large bundle holds off
   every other writer until it commits: 159 seconds at 1,000,000 assets.
2. **Memory.** Traversal holds the current graph in memory. When the
   working graph no longer fits the machine that answers queries, move
   traversal into the database.
3. **Ingest window.** When a day's bundles take longer to validate and store
   than the time available.
4. **Query shape.** When analysts need pattern queries the two traversals
   cannot express, often enough that writing code for each one is the
   bottleneck.
5. **Contract.** When a client contract requires a managed, replicated
   service with a service level agreement.

When one fires: write down the workload or question that broke, measure the
candidates on it, and record the result here before migrating.

## Not decided here

- Where a production store runs, who operates it, backups, encryption at
  rest and access control. All are needed before any real client data is
  stored, and all are owner decisions.
- Terms for holding client asset data (consent, retention, sharing
  markings): owner and counsel.
