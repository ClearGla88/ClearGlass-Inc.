// Sentinel Core · graph analytics.
//
// Pure functions over a validated graph (see model.js). No DOM, no network,
// no randomness except the seeded PRNG used for sampled betweenness, so
// results are reproducible and testable in Node (tests/sentinel_core/).
//
// Graph model used by every metric (stated in the UI next to each value):
//   directed, simple (parallel relationships between the same ordered pair are
//   merged into one edge, their weights summed), self-loops excluded.
// "Undirected projection" = unordered pairs with at least one directed edge.

export const PARAMS = Object.freeze({
  pagerank: { damping: 0.85, tolerance: 1e-10, maxIterations: 200, weighted: false, dangling: 'uniform redistribution' },
  betweenness: { exactUpTo: 2500, sampleSources: 256, seed: 0x5eed, normalization: '(n-1)(n-2) for directed graphs' },
  louvain: { resolution: 1.0, order: 'entity id ascending', minGain: 1e-12, maxPasses: 100, maxLevels: 20, edgeWeight: 'number of directed links between the pair (1 or 2)' },
  robustZ: { threshold: 3.5, constant: 0.6745, reference: 'Iglewicz & Hoaglin (1993) modified z-score' },
  articulation: { minSeparated: 3 },
});

// ── presence & view compilation ─────────────────────────────────────────────

export function presentIn(seen, from, to = from) {
  for (let i = 0; i < seen.length; i += 1) if (seen[i] >= from && seen[i] <= to) return true;
  return false;
}

/**
 * Compile the current filter into an analysable view.
 * filter: { from, to, entityTypes?:Set, relTypes?:Set, contexts?:Set, statuses?:Set,
 *           minWeight?:number, hideIsolated?:boolean, include?:Set<entityIdx> }
 */
export function compileView(graph, filter) {
  const last = graph.snapshots.length - 1;
  const from = Number.isInteger(filter.from) ? filter.from : last;
  const to = Number.isInteger(filter.to) ? filter.to : from;
  const local = new Int32Array(graph.entities.length).fill(-1);
  let nodes = [];
  for (const e of graph.entities) {
    if (filter.entityTypes && !filter.entityTypes.has(e.type)) continue;
    if (filter.statuses && !filter.statuses.has(e.status)) continue;
    if (filter.include && !filter.include.has(e.idx)) continue;
    if (!presentIn(e.seen, from, to)) continue;
    nodes.push(e.idx);
  }
  for (let i = 0; i < nodes.length; i += 1) local[nodes[i]] = i;
  const rels = [];
  let selfLoops = 0;
  const pair = new Map();
  const src = []; const dst = []; const w = []; const er = [];
  for (const r of graph.relationships) {
    if (local[r.s] < 0 || local[r.t] < 0) continue;
    if (filter.relTypes && !filter.relTypes.has(r.type)) continue;
    if (filter.statuses && !filter.statuses.has(r.status)) continue;
    if (filter.minWeight && r.weight < filter.minWeight) continue;
    if (filter.contexts && r.contexts.length && !r.contexts.some((c) => filter.contexts.has(c))) continue;
    if (!presentIn(r.seen, from, to)) continue;
    rels.push(r.idx);
    if (r.s === r.t) { selfLoops += 1; continue; }
    const a = local[r.s]; const b = local[r.t];
    const key = a * nodes.length + b;
    const at = pair.get(key);
    if (at === undefined) {
      pair.set(key, src.length);
      src.push(a); dst.push(b); w.push(r.weight); er.push([r.idx]);
    } else {
      w[at] += r.weight; er[at].push(r.idx);
    }
  }
  let parallelMerged = rels.length - selfLoops - src.length;
  if (filter.hideIsolated) {
    const touched = new Uint8Array(nodes.length);
    for (let i = 0; i < src.length; i += 1) { touched[src[i]] = 1; touched[dst[i]] = 1; }
    if (touched.some((x) => x === 0)) {
      const keep = nodes.filter((_, i) => touched[i]);
      return compileView(graph, { ...filter, include: new Set(keep), hideIsolated: false });
    }
  }
  parallelMerged = Math.max(0, parallelMerged);
  return {
    from, to, nodes: Int32Array.from(nodes), local, rels,
    src: Int32Array.from(src), dst: Int32Array.from(dst), w: Float64Array.from(w), edgeRels: er,
    selfLoops, parallelMerged,
  };
}

// ── adjacency ───────────────────────────────────────────────────────────────

export function buildCSR(n, src, dst) {
  const outOff = new Int32Array(n + 1); const inOff = new Int32Array(n + 1);
  for (let i = 0; i < src.length; i += 1) { outOff[src[i] + 1] += 1; inOff[dst[i] + 1] += 1; }
  for (let i = 0; i < n; i += 1) { outOff[i + 1] += outOff[i]; inOff[i + 1] += inOff[i]; }
  const outAdj = new Int32Array(src.length); const inAdj = new Int32Array(src.length);
  const outEdge = new Int32Array(src.length); const inEdge = new Int32Array(src.length);
  const oc = outOff.slice(0, n); const ic = inOff.slice(0, n);
  for (let e = 0; e < src.length; e += 1) {
    const o = oc[src[e]]++; outAdj[o] = dst[e]; outEdge[o] = e;
    const k = ic[dst[e]]++; inAdj[k] = src[e]; inEdge[k] = e;
  }
  return { n, outOff, outAdj, outEdge, inOff, inAdj, inEdge };
}

/** Undirected simple projection: unique neighbours, weight = directed links in the pair. */
export function undirected(n, src, dst) {
  const pairs = new Map();
  for (let e = 0; e < src.length; e += 1) {
    const a = Math.min(src[e], dst[e]); const b = Math.max(src[e], dst[e]);
    if (a === b) continue;
    const key = a * n + b;
    pairs.set(key, (pairs.get(key) || 0) + 1);
  }
  const deg = new Int32Array(n);
  for (const key of pairs.keys()) { deg[Math.floor(key / n)] += 1; deg[key % n] += 1; }
  const off = new Int32Array(n + 1);
  for (let i = 0; i < n; i += 1) off[i + 1] = off[i] + deg[i];
  const adj = new Int32Array(off[n]); const wt = new Float64Array(off[n]);
  const cur = off.slice(0, n);
  const keys = [...pairs.keys()].sort((x, y) => x - y);
  for (const key of keys) {
    const a = Math.floor(key / n); const b = key % n; const wv = pairs.get(key);
    adj[cur[a]] = b; wt[cur[a]++] = wv;
    adj[cur[b]] = a; wt[cur[b]++] = wv;
  }
  // neighbour lists sorted for determinism
  for (let i = 0; i < n; i += 1) {
    const s = off[i]; const e = off[i + 1];
    if (e - s > 1) {
      const idx = Array.from({ length: e - s }, (_, k) => s + k).sort((p, q) => adj[p] - adj[q]);
      const a2 = idx.map((k) => adj[k]); const w2 = idx.map((k) => wt[k]);
      for (let k = 0; k < idx.length; k += 1) { adj[s + k] = a2[k]; wt[s + k] = w2[k]; }
    }
  }
  return { n, off, adj, wt, pairs: pairs.size };
}

// ── basic metrics ───────────────────────────────────────────────────────────

export function counts(view) {
  const n = view.nodes.length; const m = view.src.length;
  const set = new Set();
  let reciprocal = 0;
  for (let e = 0; e < m; e += 1) set.add(view.src[e] * n + view.dst[e]);
  const unordered = new Set();
  for (let e = 0; e < m; e += 1) {
    if (set.has(view.dst[e] * n + view.src[e])) reciprocal += 1;
    unordered.add(Math.min(view.src[e], view.dst[e]) * n + Math.max(view.src[e], view.dst[e]));
  }
  const mu = unordered.size;
  return {
    n, m, mUndirected: mu, selfLoops: view.selfLoops, parallelMerged: view.parallelMerged,
    relationships: view.rels.length,
    density: n > 1 ? m / (n * (n - 1)) : null,
    densityUndirected: n > 1 ? mu / ((n * (n - 1)) / 2) : null,
    reciprocity: m > 0 ? reciprocal / m : null,
    reciprocalEdges: reciprocal,
  };
}

export function degrees(view) {
  const n = view.nodes.length;
  const inDeg = new Int32Array(n); const outDeg = new Int32Array(n);
  const wIn = new Float64Array(n); const wOut = new Float64Array(n);
  for (let e = 0; e < view.src.length; e += 1) {
    outDeg[view.src[e]] += 1; inDeg[view.dst[e]] += 1;
    wOut[view.src[e]] += view.w[e]; wIn[view.dst[e]] += view.w[e];
  }
  return { inDeg, outDeg, wIn, wOut };
}

export function pagerank(csr, opts = {}) {
  const { damping = 0.85, tolerance = 1e-10, maxIterations = 200 } = opts;
  const n = csr.n;
  if (n === 0) return { scores: new Float64Array(0), iterations: 0, converged: true, residual: 0 };
  let pr = new Float64Array(n).fill(1 / n);
  let next = new Float64Array(n);
  let iterations = 0; let residual = Infinity;
  while (iterations < maxIterations) {
    iterations += 1;
    let dangling = 0;
    for (let u = 0; u < n; u += 1) if (csr.outOff[u + 1] === csr.outOff[u]) dangling += pr[u];
    const base = (1 - damping) / n + (damping * dangling) / n;
    next.fill(base);
    for (let u = 0; u < n; u += 1) {
      const deg = csr.outOff[u + 1] - csr.outOff[u];
      if (!deg) continue;
      const share = (damping * pr[u]) / deg;
      for (let k = csr.outOff[u]; k < csr.outOff[u + 1]; k += 1) next[csr.outAdj[k]] += share;
    }
    residual = 0;
    for (let i = 0; i < n; i += 1) residual += Math.abs(next[i] - pr[i]);
    [pr, next] = [next, pr];
    if (residual < tolerance) break;
  }
  return { scores: pr, iterations, converged: residual < tolerance, residual };
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Brandes (2001) betweenness on the directed, unweighted graph. */
export function betweenness(csr, opts = {}) {
  const { exactUpTo = PARAMS.betweenness.exactUpTo, sampleSources = PARAMS.betweenness.sampleSources, seed = PARAMS.betweenness.seed } = opts;
  const n = csr.n;
  const cb = new Float64Array(n);
  if (n < 3) return { scores: cb, exact: true, sources: n };
  let sources = Array.from({ length: n }, (_, i) => i);
  let exact = true;
  if (n > exactUpTo) {
    exact = false;
    const rnd = mulberry32(seed);
    for (let i = n - 1; i > 0; i -= 1) { const j = Math.floor(rnd() * (i + 1)); [sources[i], sources[j]] = [sources[j], sources[i]]; }
    sources = sources.slice(0, sampleSources);
  }
  const sigma = new Float64Array(n); const dist = new Int32Array(n); const delta = new Float64Array(n);
  const order = new Int32Array(n); const queue = new Int32Array(n);
  for (const s of sources) {
    sigma.fill(0); dist.fill(-1); delta.fill(0);
    sigma[s] = 1; dist[s] = 0;
    let qh = 0; let qt = 0; let oc = 0;
    queue[qt++] = s;
    while (qh < qt) {
      const v = queue[qh++]; order[oc++] = v;
      for (let k = csr.outOff[v]; k < csr.outOff[v + 1]; k += 1) {
        const x = csr.outAdj[k];
        if (dist[x] < 0) { dist[x] = dist[v] + 1; queue[qt++] = x; }
        if (dist[x] === dist[v] + 1) sigma[x] += sigma[v];
      }
    }
    for (let i = oc - 1; i >= 0; i -= 1) {
      const x = order[i];
      for (let k = csr.inOff[x]; k < csr.inOff[x + 1]; k += 1) {
        const v = csr.inAdj[k];
        if (dist[v] >= 0 && dist[v] === dist[x] - 1) delta[v] += (sigma[v] / sigma[x]) * (1 + delta[x]);
      }
      if (x !== s) cb[x] += delta[x];
    }
  }
  const scale = (exact ? 1 : n / sources.length) / ((n - 1) * (n - 2));
  for (let i = 0; i < n; i += 1) cb[i] *= scale;
  return { scores: cb, exact, sources: sources.length };
}

// ── communities (Louvain) ───────────────────────────────────────────────────

/**
 * Louvain modularity optimisation (Blondel et al. 2008) on the undirected
 * weighted projection. Deterministic: nodes are visited in index order.
 */
export function louvain(und, opts = {}) {
  const { resolution = 1.0, minGain = 1e-12, maxPasses = 100, maxLevels = 20 } = opts;
  const n0 = und.n;
  let membership = Int32Array.from({ length: n0 }, (_, i) => i);
  // level graph
  let n = n0;
  let off = und.off; let adj = und.adj; let wt = und.wt;
  let selfW = new Float64Array(n);
  let m2 = 0;
  for (let i = 0; i < wt.length; i += 1) m2 += wt[i];
  if (m2 === 0) return { membership, count: n0, modularity: null, levels: 0 };
  let levels = 0;
  while (levels < maxLevels) {
    const k = new Float64Array(n);
    for (let i = 0; i < n; i += 1) { let s = selfW[i]; for (let j = off[i]; j < off[i + 1]; j += 1) s += wt[j]; k[i] = s; }
    const comm = Int32Array.from({ length: n }, (_, i) => i);
    const tot = Float64Array.from(k);
    const neighW = new Float64Array(n); const touched = new Int32Array(n); let tc = 0;
    let moved = 0; let pass = 0; let anyMove = false;
    do {
      moved = 0; pass += 1;
      for (let i = 0; i < n; i += 1) {
        const ci = comm[i];
        tc = 0;
        for (let j = off[i]; j < off[i + 1]; j += 1) {
          const c = comm[adj[j]];
          if (neighW[c] === 0) touched[tc++] = c;
          neighW[c] += wt[j];
        }
        tot[ci] -= k[i];
        let best = ci;
        let bestGain = neighW[ci] - (resolution * tot[ci] * k[i]) / m2;
        for (let t = 0; t < tc; t += 1) {
          const c = touched[t];
          const gain = neighW[c] - (resolution * tot[c] * k[i]) / m2;
          if (gain > bestGain + minGain) { best = c; bestGain = gain; }
        }
        tot[best] += k[i];
        if (best !== ci) { comm[i] = best; moved += 1; anyMove = true; }
        for (let t = 0; t < tc; t += 1) neighW[touched[t]] = 0;
        neighW[ci] = 0;
      }
    } while (moved > 0 && pass < maxPasses);
    if (!anyMove) break;
    // renumber
    const remap = new Int32Array(n).fill(-1); let nc = 0;
    for (let i = 0; i < n; i += 1) if (remap[comm[i]] < 0) remap[comm[i]] = nc++;
    for (let i = 0; i < n0; i += 1) membership[i] = remap[comm[membership[i]]];
    // aggregate
    const newSelf = new Float64Array(nc);
    const pairW = new Map();
    for (let i = 0; i < n; i += 1) {
      const a = remap[comm[i]];
      newSelf[a] += selfW[i];
      for (let j = off[i]; j < off[i + 1]; j += 1) {
        const b = remap[comm[adj[j]]];
        if (a === b) newSelf[a] += wt[j];
        else pairW.set(a * nc + b, (pairW.get(a * nc + b) || 0) + wt[j]);
      }
    }
    const deg = new Int32Array(nc);
    for (const key of pairW.keys()) deg[Math.floor(key / nc)] += 1;
    const nOff = new Int32Array(nc + 1);
    for (let i = 0; i < nc; i += 1) nOff[i + 1] = nOff[i] + deg[i];
    const nAdj = new Int32Array(nOff[nc]); const nWt = new Float64Array(nOff[nc]);
    const cur = nOff.slice(0, nc);
    for (const key of [...pairW.keys()].sort((x, y) => x - y)) {
      const a = Math.floor(key / nc); const b = key % nc;
      nAdj[cur[a]] = b; nWt[cur[a]++] = pairW.get(key);
    }
    n = nc; off = nOff; adj = nAdj; wt = nWt; selfW = newSelf;
    levels += 1;
  }
  const relabeled = relabelBySize(membership);
  return { membership: relabeled.membership, count: relabeled.count, modularity: modularity(und, relabeled.membership, resolution), levels };
}

function relabelBySize(membership) {
  const size = new Map(); const first = new Map();
  membership.forEach((c, i) => { size.set(c, (size.get(c) || 0) + 1); if (!first.has(c)) first.set(c, i); });
  const order = [...size.keys()].sort((a, b) => size.get(b) - size.get(a) || first.get(a) - first.get(b));
  const map = new Map(order.map((c, i) => [c, i]));
  return { membership: Int32Array.from(membership, (c) => map.get(c)), count: order.length };
}

/** Newman–Girvan modularity of a partition on the undirected weighted projection. */
export function modularity(und, membership, resolution = 1.0) {
  let m2 = 0;
  for (let i = 0; i < und.wt.length; i += 1) m2 += und.wt[i];
  if (m2 === 0) return null;
  const inW = new Map(); const tot = new Map();
  for (let i = 0; i < und.n; i += 1) {
    const c = membership[i];
    for (let j = und.off[i]; j < und.off[i + 1]; j += 1) {
      tot.set(c, (tot.get(c) || 0) + und.wt[j]);
      if (membership[und.adj[j]] === c) inW.set(c, (inW.get(c) || 0) + und.wt[j]);
    }
  }
  let q = 0;
  for (const [c, t] of tot) q += (inW.get(c) || 0) / m2 - resolution * (t / m2) ** 2;
  return q;
}

/** Adjusted Rand Index (Hubert & Arabie 1985) between two labelings of the same items. */
export function adjustedRandIndex(a, b) {
  const n = a.length;
  if (n < 2) return null;
  const choose2 = (x) => (x * (x - 1)) / 2;
  const table = new Map(); const ra = new Map(); const rb = new Map();
  for (let i = 0; i < n; i += 1) {
    const key = `${a[i]}\u0000${b[i]}`;
    table.set(key, (table.get(key) || 0) + 1);
    ra.set(a[i], (ra.get(a[i]) || 0) + 1); rb.set(b[i], (rb.get(b[i]) || 0) + 1);
  }
  let index = 0; for (const v of table.values()) index += choose2(v);
  let sa = 0; for (const v of ra.values()) sa += choose2(v);
  let sb = 0; for (const v of rb.values()) sb += choose2(v);
  const expected = (sa * sb) / choose2(n);
  const max = (sa + sb) / 2;
  if (max === expected) return null;
  return (index - expected) / (max - expected);
}

// ── components & cut structure ─────────────────────────────────────────────

export function weakComponents(n, src, dst) {
  const parent = Int32Array.from({ length: n }, (_, i) => i);
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (let e = 0; e < src.length; e += 1) {
    const a = find(src[e]); const b = find(dst[e]);
    if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
  }
  const roots = Int32Array.from({ length: n }, (_, i) => find(i));
  const r = relabelBySize(roots);
  const sizes = new Array(r.count).fill(0);
  r.membership.forEach((c) => { sizes[c] += 1; });
  return { membership: r.membership, count: r.count, sizes };
}

/** Tarjan strongly connected components (iterative). */
export function strongComponents(csr) {
  const n = csr.n;
  const index = new Int32Array(n).fill(-1); const low = new Int32Array(n); const onStack = new Uint8Array(n);
  const comp = new Int32Array(n).fill(-1);
  const stack = []; const call = [];
  let idx = 0; let count = 0;
  for (let root = 0; root < n; root += 1) {
    if (index[root] >= 0) continue;
    call.push([root, csr.outOff[root]]);
    index[root] = low[root] = idx++; stack.push(root); onStack[root] = 1;
    while (call.length) {
      const frame = call[call.length - 1];
      const v = frame[0];
      if (frame[1] < csr.outOff[v + 1]) {
        const w = csr.outAdj[frame[1]++];
        if (index[w] < 0) {
          index[w] = low[w] = idx++; stack.push(w); onStack[w] = 1;
          call.push([w, csr.outOff[w]]);
        } else if (onStack[w]) low[v] = Math.min(low[v], index[w]);
      } else {
        call.pop();
        if (call.length) { const p = call[call.length - 1][0]; low[p] = Math.min(low[p], low[v]); }
        if (low[v] === index[v]) {
          let w;
          do { w = stack.pop(); onStack[w] = 0; comp[w] = count; } while (w !== v);
          count += 1;
        }
      }
    }
  }
  const r = relabelBySize(comp);
  const sizes = new Array(r.count).fill(0);
  r.membership.forEach((c) => { sizes[c] += 1; });
  return { membership: r.membership, count: r.count, sizes };
}

/**
 * Articulation points and bridges of the undirected simple projection.
 * separated(v) = nodes cut off from the largest remaining piece if v is removed.
 */
export function cutStructure(und) {
  const n = und.n;
  const disc = new Int32Array(n).fill(-1); const low = new Int32Array(n); const size = new Int32Array(n);
  const parent = new Int32Array(n).fill(-1); const root = new Int32Array(n);
  const children = new Int32Array(n);
  const pieces = Array.from({ length: n }, () => []);
  const bridges = [];
  let time = 0;
  for (let r = 0; r < n; r += 1) {
    if (disc[r] >= 0) continue;
    const stack = [[r, und.off[r]]];
    disc[r] = low[r] = time++; size[r] = 1; root[r] = r;
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const v = frame[0];
      if (frame[1] < und.off[v + 1]) {
        const u = und.adj[frame[1]++];
        if (disc[u] < 0) {
          parent[u] = v; root[u] = r; disc[u] = low[u] = time++; size[u] = 1; children[v] += 1;
          stack.push([u, und.off[u]]);
        } else if (u !== parent[v]) low[v] = Math.min(low[v], disc[u]);
      } else {
        stack.pop();
        const p = parent[v];
        if (p >= 0) {
          low[p] = Math.min(low[p], low[v]);
          size[p] += size[v];
          if (low[v] >= disc[p]) pieces[p].push(size[v]);
          if (low[v] > disc[p]) bridges.push({ a: p, b: v, childSide: size[v] });
        }
      }
    }
  }
  const points = [];
  for (let v = 0; v < n; v += 1) {
    const isRoot = root[v] === v;
    if (isRoot ? children[v] < 2 : pieces[v].length === 0) continue;
    const comp = size[root[v]];
    const cut = pieces[v].reduce((s, x) => s + x, 0);
    const rest = isRoot ? 0 : comp - 1 - cut;
    const largest = Math.max(rest, ...pieces[v]);
    points.push({ node: v, separated: comp - 1 - largest, pieces: pieces[v].length + (rest > 0 ? 1 : 0) });
  }
  for (const b of bridges) b.smallerSide = Math.min(b.childSide, size[root[b.a]] - b.childSide);
  return { points, bridges };
}

// ── statistics ──────────────────────────────────────────────────────────────

export function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Modified z-score; falls back to mean absolute deviation when MAD = 0. */
export function robustZ(values, threshold = PARAMS.robustZ.threshold) {
  if (values.length < 3) return { median: null, mad: null, scale: null, method: 'insufficient data (n < 3)', z: values.map(() => null), threshold };
  const med = median(values);
  const mad = median(values.map((v) => Math.abs(v - med)));
  let method = 'MAD'; let scale;
  if (mad > 0) scale = mad / PARAMS.robustZ.constant;
  else {
    const meanAD = values.reduce((s, v) => s + Math.abs(v - med), 0) / values.length;
    if (meanAD === 0) return { median: med, mad, scale: 0, method: 'no variation', z: values.map(() => 0), threshold };
    scale = meanAD * 1.253314; method = 'MeanAD fallback (MAD = 0)';
  }
  return { median: med, mad, scale, method, z: values.map((v) => (v - med) / scale), threshold };
}

// ── traversal ───────────────────────────────────────────────────────────────

/** BFS distances from `start` (local index). mode: 'out' | 'in' | 'both'. */
export function bfs(csr, start, mode = 'both', maxDepth = Infinity) {
  const dist = new Int32Array(csr.n).fill(-1);
  const via = new Int32Array(csr.n).fill(-1); // edge index used to reach the node
  const prev = new Int32Array(csr.n).fill(-1);
  if (start < 0 || start >= csr.n) return { dist, via, prev };
  const queue = [start]; dist[start] = 0;
  for (let h = 0; h < queue.length; h += 1) {
    const v = queue[h];
    if (dist[v] >= maxDepth) continue;
    if (mode !== 'in') {
      for (let k = csr.outOff[v]; k < csr.outOff[v + 1]; k += 1) {
        const x = csr.outAdj[k];
        if (dist[x] < 0) { dist[x] = dist[v] + 1; via[x] = csr.outEdge[k]; prev[x] = v; queue.push(x); }
      }
    }
    if (mode !== 'out') {
      for (let k = csr.inOff[v]; k < csr.inOff[v + 1]; k += 1) {
        const x = csr.inAdj[k];
        if (dist[x] < 0) { dist[x] = dist[v] + 1; via[x] = csr.inEdge[k]; prev[x] = v; queue.push(x); }
      }
    }
  }
  return { dist, via, prev };
}

/** Shortest path (fewest edges). Returns {nodes, edges} in local indices, or null. */
export function shortestPath(csr, a, b, directed = true) {
  if (a === b) return { nodes: [a], edges: [] };
  const { dist, via, prev } = bfs(csr, a, directed ? 'out' : 'both');
  if (dist[b] < 0) return null;
  const nodes = [b]; const edges = [];
  for (let x = b; x !== a; x = prev[x]) { edges.push(via[x]); nodes.push(prev[x]); }
  return { nodes: nodes.reverse(), edges: edges.reverse() };
}

// ── full analysis of a view ─────────────────────────────────────────────────

export function analyzeView(view, opts = {}) {
  const timings = [];
  const time = (name, fn) => { const t0 = now(); const r = fn(); timings.push({ name, ms: now() - t0 }); return r; };
  const n = view.nodes.length;
  const csr = time('adjacency', () => buildCSR(n, view.src, view.dst));
  const und = time('undirected projection', () => undirected(n, view.src, view.dst));
  const c = time('counts & density', () => counts(view));
  const deg = time('degree', () => degrees(view));
  const pr = time('PageRank', () => pagerank(csr, PARAMS.pagerank));
  const bc = opts.skipBetweenness ? null : time('betweenness', () => betweenness(csr, PARAMS.betweenness));
  const comm = time('Louvain communities', () => louvain(und, PARAMS.louvain));
  const weak = time('weak components', () => weakComponents(n, view.src, view.dst));
  const strong = time('strong components', () => strongComponents(csr));
  const cut = time('articulation points & bridges', () => cutStructure(und));
  return { counts: c, degrees: deg, pagerank: pr, betweenness: bc, communities: comm, weak, strong, cut, und, timings };
}

function now() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

// ── temporal ────────────────────────────────────────────────────────────────

export function diffSnapshots(graph, a, b, filter = {}) {
  const keepE = (e) => !filter.entityTypes || filter.entityTypes.has(e.type);
  const keepR = (r) => (!filter.relTypes || filter.relTypes.has(r.type)) && keepE(graph.entities[r.s]) && keepE(graph.entities[r.t]);
  const out = { a, b, entitiesAdded: [], entitiesRemoved: [], relationshipsAdded: [], relationshipsRemoved: [], entitiesA: 0, entitiesB: 0, relationshipsA: 0, relationshipsB: 0 };
  for (const e of graph.entities) {
    if (!keepE(e)) continue;
    const inA = e.seen.includes(a); const inB = e.seen.includes(b);
    out.entitiesA += inA; out.entitiesB += inB;
    if (inB && !inA) out.entitiesAdded.push(e.idx);
    if (inA && !inB) out.entitiesRemoved.push(e.idx);
  }
  for (const r of graph.relationships) {
    if (!keepR(r)) continue;
    const inA = r.seen.includes(a); const inB = r.seen.includes(b);
    out.relationshipsA += inA; out.relationshipsB += inB;
    if (inB && !inA) out.relationshipsAdded.push(r.idx);
    if (inA && !inB) out.relationshipsRemoved.push(r.idx);
  }
  return out;
}

/** Match communities of snapshot B to A by largest overlap; report entities that changed group. */
export function compareCommunities(entityIdsA, membershipA, entityIdsB, membershipB) {
  const a = new Map(); entityIdsA.forEach((id, i) => a.set(id, membershipA[i]));
  const overlap = new Map();
  entityIdsB.forEach((id, i) => {
    if (!a.has(id)) return;
    const key = `${membershipB[i]}|${a.get(id)}`;
    overlap.set(key, (overlap.get(key) || 0) + 1);
  });
  const bestMatch = new Map();
  for (const [key, count] of overlap) {
    const [cb, ca] = key.split('|').map(Number);
    const cur = bestMatch.get(cb);
    if (!cur || count > cur.count || (count === cur.count && ca < cur.ca)) bestMatch.set(cb, { ca, count });
  }
  const moved = []; let common = 0;
  entityIdsB.forEach((id, i) => {
    if (!a.has(id)) return;
    common += 1;
    const m = bestMatch.get(membershipB[i]);
    if (!m || m.ca !== a.get(id)) moved.push(id);
  });
  const labelsA = []; const labelsB = [];
  entityIdsB.forEach((id, i) => { if (a.has(id)) { labelsA.push(a.get(id)); labelsB.push(membershipB[i]); } });
  return { common, moved, ari: adjustedRandIndex(labelsA, labelsB) };
}
