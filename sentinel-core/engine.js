// Sentinel Core · compute engine.
//
// Runs inside worker.js (preferred) or, when workers are unavailable, on the
// main thread through the same interface. Every result carries measured
// timings; nothing reports a duration it did not measure.

import { compileView, analyzeView, adjustedRandIndex, diffSnapshots, compareCommunities, louvain, undirected, PARAMS } from './analytics.js';
import { computeFindings } from './findings.js';
import { forceLayout, LAYOUT_PARAMS } from './layout.js';

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function toSets(filter) {
  const f = { ...filter };
  for (const key of ['entityTypes', 'relTypes', 'contexts', 'statuses', 'include']) {
    if (Array.isArray(f[key])) f[key] = new Set(f[key]);
  }
  return f;
}

export function createEngine() {
  let graph = null;
  let layoutGeneration = 0;

  const handlers = {
    init({ graph: g }) {
      graph = g;
      return { entities: g.entities.length, relationships: g.relationships.length };
    },

    analyze({ filter }) {
      const t0 = now();
      const view = compileView(graph, toSets(filter));
      const tView = now() - t0;
      const a = analyzeView(view);
      // agreement between detected communities and declared topic hubs (pages only)
      const labelsA = []; const labelsB = [];
      for (let i = 0; i < view.nodes.length; i += 1) {
        const e = graph.entities[view.nodes[i]];
        const topic = e.type === 'page' ? e.attrs.declared_topic : null;
        if (topic) { labelsA.push(a.communities.membership[i]); labelsB.push(topic); }
      }
      const ari = labelsA.length >= 2 ? adjustedRandIndex(labelsA, labelsB) : null;
      const bridgeEdges = a.cut.bridges.map((b) => ({ a: b.a, b: b.b, smallerSide: b.smallerSide }));
      return {
        view: { from: view.from, to: view.to, nodes: view.nodes, src: view.src, dst: view.dst, w: view.w, edgeRels: view.edgeRels, rels: view.rels },
        counts: a.counts,
        degrees: a.degrees,
        pagerank: { scores: a.pagerank.scores, iterations: a.pagerank.iterations, converged: a.pagerank.converged, residual: a.pagerank.residual },
        betweenness: a.betweenness,
        communities: { membership: a.communities.membership, count: a.communities.count, modularity: a.communities.modularity, levels: a.communities.levels },
        weak: a.weak, strong: { count: a.strong.count, sizes: a.strong.sizes.slice(0, 10), membership: a.strong.membership },
        cut: { points: a.cut.points, bridges: bridgeEdges },
        topicAgreement: { ari, pages: labelsA.length, topics: new Set(labelsB).size },
        params: PARAMS,
        computedAt: new Date().toISOString(),
        timings: [{ name: 'compile view', ms: tView }, ...a.timings],
      };
    },

    findings({ snapshot }) {
      const t0 = now();
      const list = computeFindings(graph, snapshot);
      return { snapshot, findings: list, computedAt: new Date().toISOString(), timings: [{ name: 'findings rules', ms: now() - t0 }] };
    },

    diff({ a, b, entityTypes, relTypes }) {
      const t0 = now();
      const d = diffSnapshots(graph, a, b, { entityTypes: entityTypes ? new Set(entityTypes) : null, relTypes: relTypes ? new Set(relTypes) : null });
      const tDiff = now() - t0;
      const t1 = now();
      const part = (s) => {
        const v = compileView(graph, { from: s, to: s, entityTypes: new Set(['page']), relTypes: new Set(['links_to']) });
        const c = louvain(undirected(v.nodes.length, v.src, v.dst), PARAMS.louvain);
        return { ids: Array.from(v.nodes, (i) => graph.entities[i].id), membership: c.membership, count: c.count, modularity: c.modularity };
      };
      const pa = part(a); const pb = part(b);
      const cmp = compareCommunities(pa.ids, pa.membership, pb.ids, pb.membership);
      return {
        ...d,
        communities: { a: { count: pa.count, modularity: pa.modularity, pages: pa.ids.length }, b: { count: pb.count, modularity: pb.modularity, pages: pb.ids.length }, ...cmp },
        timings: [{ name: 'snapshot diff', ms: tDiff }, { name: 'community comparison', ms: now() - t1 }],
      };
    },

    async layout({ n, src, dst, community, init, pinned, seed, iterations }, onProgress) {
      layoutGeneration += 1;
      const gen = layoutGeneration;
      const t0 = now();
      const it = forceLayout({ n, src, dst, community, init, pinned, seed, iterations });
      let step = it.next();
      while (!step.done) {
        if (onProgress) onProgress(step.value.progress);
        await tick();
        if (gen !== layoutGeneration) return { cancelled: true, timings: [{ name: 'layout (cancelled)', ms: now() - t0 }] };
        step = it.next();
      }
      return { positions: step.value, params: { ...LAYOUT_PARAMS, iterations: iterations || LAYOUT_PARAMS.iterations, seed }, timings: [{ name: `force layout (${n} nodes)`, ms: now() - t0 }] };
    },
  };

  return {
    async handle(msg, onProgress) {
      const fn = handlers[msg.type];
      if (!fn) throw new Error(`unknown request ${msg.type}`);
      if (msg.type !== 'init' && !graph) throw new Error('engine not initialised');
      return fn(msg.payload || {}, onProgress);
    },
  };
}
