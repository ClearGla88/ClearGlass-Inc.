// Sentinel Core · metric definitions shown next to every value in the UI and
// copied into exports and briefs. Wording avoids claims of real-world power,
// authority, traffic or intent: these are properties of a hyperlink graph.

export const GRAPH_MODEL = 'Directed simple graph: one edge per ordered pair of entities (parallel relationships of different types are merged and their weights summed); self-loops excluded. "Undirected projection" counts each unordered pair once.';

export const METRICS = Object.freeze({
  nodes: {
    name: 'Entities (n)', unit: 'count',
    definition: 'Entities in the current view after type, snapshot, status and isolation filters.',
    limitations: 'Entities with no relationship in the view are hidden when “Hide isolated” is on; the count reflects that.',
  },
  edges: {
    name: 'Edges (m)', unit: 'count',
    definition: 'Ordered pairs (u, v), u ≠ v, with at least one relationship in the view.',
    formula: 'm = |{(u,v) : u ≠ v, ∃ relationship u→v}|',
    limitations: 'Repeat anchors and parallel relationship types collapse into one edge; see “relationships” for the raw count.',
  },
  density: {
    name: 'Density (directed)', unit: 'ratio 0–1',
    definition: 'Share of possible ordered pairs that have an edge.',
    formula: 'D = m / (n(n−1)), simple directed graph, self-loops excluded',
    limitations: 'Undefined for n < 2. Sensitive to n: sparse is normal for large site graphs.',
  },
  densityUndirected: {
    name: 'Density (undirected projection)', unit: 'ratio 0–1',
    definition: 'Share of possible unordered pairs connected in either direction.',
    formula: 'Dᵤ = mᵤ / (n(n−1)/2)',
    limitations: 'Undefined for n < 2.',
  },
  reciprocity: {
    name: 'Reciprocity', unit: 'ratio 0–1',
    definition: 'Share of directed edges whose reverse edge also exists.',
    formula: 'r = |{(u,v) : (v,u) also present}| / m',
    limitations: 'Mutual links are not independent corroboration: both directions come from the same repository and often from shared navigation.',
  },
  inDegree: {
    name: 'In-degree', unit: 'distinct entities',
    definition: 'Number of distinct entities in the view with an edge to this entity.',
  },
  outDegree: {
    name: 'Out-degree', unit: 'distinct entities',
    definition: 'Number of distinct entities in the view this entity has an edge to.',
  },
  weightedIn: {
    name: 'Weighted in-degree', unit: 'occurrences',
    definition: 'Sum of occurrence counts (anchors or tags) on inbound relationships.',
    limitations: 'Repeat anchors on one page are counted, but they are not independent evidence.',
  },
  weightedOut: {
    name: 'Weighted out-degree', unit: 'occurrences',
    definition: 'Sum of occurrence counts on outbound relationships.',
  },
  pagerank: {
    name: 'PageRank', unit: 'probability (all entities sum to 1)',
    definition: 'Stationary probability of a random walk that follows edges, jumping to a uniformly random entity with probability 1−d.',
    algorithm: 'Power iteration, unweighted edges, dangling entities redistribute uniformly.',
    params: 'd = 0.85, tolerance 1e-10 (L1), at most 200 iterations',
    limitations: 'A property of static link structure. It is not visitor traffic, importance, authority or search ranking.',
  },
  betweenness: {
    name: 'Betweenness', unit: 'normalised share 0–1',
    definition: 'Share of shortest directed paths between other entity pairs that pass through this entity.',
    algorithm: 'Brandes (2001), unweighted, directed.',
    params: 'Exact up to 2,500 entities; above that, 256 sampled sources (seed 0x5eed), scaled by n/k. Normalised by (n−1)(n−2).',
    limitations: 'Counts only shortest paths in this view. It describes routing in the link graph, not influence or control.',
  },
  community: {
    name: 'Community', unit: 'label',
    definition: 'Group found by maximising modularity on the undirected projection.',
    algorithm: 'Louvain (Blondel et al. 2008).',
    params: 'resolution γ = 1.0; edge weight = directed links in the pair (1 or 2); nodes visited in entity-id order (deterministic).',
    limitations: 'Louvain finds a local optimum; another visiting order can give a different partition. Labels are renumbered by size and carry no meaning across views.',
  },
  modularity: {
    name: 'Modularity (Q)', unit: 'score, −0.5 to 1',
    definition: 'How much more weight falls inside communities than expected for a random graph with the same degrees.',
    formula: 'Q = Σ_c [ Σin_c / 2W − γ (Σtot_c / 2W)² ]',
    limitations: 'Comparable only between partitions of the same graph.',
  },
  topicAgreement: {
    name: 'Agreement with declared topics', unit: 'Adjusted Rand Index, −1 to 1 (0 = chance)',
    definition: 'Agreement between detected communities and the topic hub each page declares in its generated “Continue exploring” breadcrumb.',
    algorithm: 'Adjusted Rand Index (Hubert & Arabie 1985) over pages that declare a topic.',
    limitations: 'Only pages with a cg-related breadcrumb take part; most pages may lack one.',
  },
  weak: {
    name: 'Weakly connected components', unit: 'count',
    definition: 'Groups of entities connected when edge direction is ignored.',
    algorithm: 'Union–find.',
  },
  strong: {
    name: 'Strongly connected components', unit: 'count',
    definition: 'Maximal groups where every entity can reach every other following edge direction.',
    algorithm: 'Tarjan (1972), iterative.',
  },
  articulation: {
    name: 'Cut entities (articulation points)', unit: 'count',
    definition: 'Entities whose removal splits their weakly connected component. “Separated” is the number of entities cut off from the largest remaining piece.',
    algorithm: 'Hopcroft–Tarjan DFS on the undirected projection.',
    limitations: 'Includes entities that are the only link to a single leaf (separated = 1).',
  },
  bridges: {
    name: 'Bridge edges', unit: 'count',
    definition: 'Edges whose removal splits their component (undirected projection).',
    limitations: 'Most bridges in a site graph attach a single leaf page; see “smaller side”.',
  },
  persistence: {
    name: 'Persistence', unit: 'snapshots',
    definition: 'Snapshots in which the record was observed, out of snapshots in which its source entity was present.',
    limitations: 'Snapshot dates are git commit (upload) dates.',
  },
});

export const EVIDENCE_QUALITY = Object.freeze({
  sourceReliability: 'Where the record comes from and how directly.',
  extraction: 'How the record was extracted and how certain that step is.',
  corroboration: 'Whether independent sources confirm it. Reported as counts with criteria, never as a blended score.',
  persistence: 'How consistently the record appears across snapshots.',
  freshness: 'How recent the underlying source is.',
  review: 'Analyst review state recorded in this browser.',
  modelUncertainty: 'Uncertainty from a statistical model, when one is involved.',
});
