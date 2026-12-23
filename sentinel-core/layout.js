// Sentinel Core · deterministic force-directed layout.
//
// Fruchterman–Reingold forces with a Barnes–Hut quadtree for repulsion
// (O(n log n) per iteration), seeded initial placement grouped by community,
// and fixed (pinned) nodes. Implemented as a generator so the caller can yield
// to the event loop and cancel between chunks.

import { mulberry32 } from './analytics.js';

export const LAYOUT_PARAMS = Object.freeze({ theta: 0.9, iterations: 260, communityGravity: 0.6, centerGravity: 1.2, chunk: 20 });

function buildTree(xs, ys, n) {
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (let i = 0; i < n; i += 1) {
    if (xs[i] < minX) minX = xs[i]; if (xs[i] > maxX) maxX = xs[i];
    if (ys[i] < minY) minY = ys[i]; if (ys[i] > maxY) maxY = ys[i];
  }
  const size = Math.max(maxX - minX, maxY - minY, 1) + 1;
  const root = { x0: minX - 0.5, y0: minY - 0.5, size, mass: 0, cx: 0, cy: 0, body: -1, kids: null };
  const insert = (node, i, depth) => {
    if (node.mass === 0) { node.body = i; node.mass = 1; node.cx = xs[i]; node.cy = ys[i]; return; }
    node.cx = (node.cx * node.mass + xs[i]) / (node.mass + 1);
    node.cy = (node.cy * node.mass + ys[i]) / (node.mass + 1);
    node.mass += 1;
    if (depth > 28) return; // coincident points: keep as an aggregate leaf
    if (node.kids === null) {
      node.kids = [null, null, null, null];
      if (node.body >= 0) { const b = node.body; node.body = -1; insert(child(node, b), b, depth + 1); }
    }
    insert(child(node, i), i, depth + 1);
  };
  const child = (node, i) => {
    const half = node.size / 2;
    const qx = xs[i] >= node.x0 + half ? 1 : 0; const qy = ys[i] >= node.y0 + half ? 1 : 0;
    const q = qx + 2 * qy;
    if (!node.kids[q]) node.kids[q] = { x0: node.x0 + qx * half, y0: node.y0 + qy * half, size: half, mass: 0, cx: 0, cy: 0, body: -1, kids: null };
    return node.kids[q];
  };
  for (let i = 0; i < n; i += 1) insert(root, i, 0);
  return root;
}

/**
 * @param {{n:number, src:Int32Array, dst:Int32Array, community?:Int32Array,
 *          init?:Float32Array|null, pinned?:Float32Array|null, seed?:number, iterations?:number}} p
 * pinned: [x0,y0,x1,y1,…] with NaN for free nodes.
 */
export function* forceLayout(p) {
  const n = p.n;
  const iterations = p.iterations || LAYOUT_PARAMS.iterations;
  const rnd = mulberry32(p.seed || 1);
  const area = 1000 * 1000;
  const k = Math.sqrt(area / Math.max(n, 1));
  const k2 = k * k;
  const xs = new Float64Array(n); const ys = new Float64Array(n);
  const comm = p.community || new Int32Array(n);
  let nComm = 0; for (let i = 0; i < n; i += 1) if (comm[i] + 1 > nComm) nComm = comm[i] + 1;
  if (p.init && p.init.length === n * 2) {
    for (let i = 0; i < n; i += 1) { xs[i] = p.init[2 * i]; ys[i] = p.init[2 * i + 1]; }
  } else {
    const R = Math.sqrt(area) * 0.42;
    for (let i = 0; i < n; i += 1) {
      const a = (2 * Math.PI * comm[i]) / Math.max(nComm, 1);
      const r = nComm > 1 ? R * (0.35 + 0.65 * Math.min(1, comm[i] / 8 + 0.4)) : 0;
      xs[i] = Math.cos(a) * r + (rnd() - 0.5) * k * 3;
      ys[i] = Math.sin(a) * r + (rnd() - 0.5) * k * 3;
    }
  }
  const pinned = p.pinned && p.pinned.length === n * 2 ? p.pinned : null;
  if (pinned) for (let i = 0; i < n; i += 1) if (!Number.isNaN(pinned[2 * i])) { xs[i] = pinned[2 * i]; ys[i] = pinned[2 * i + 1]; }
  const dx = new Float64Array(n); const dy = new Float64Array(n);
  const cxs = new Float64Array(nComm); const cys = new Float64Array(nComm); const ccount = new Int32Array(nComm);
  const theta2 = LAYOUT_PARAMS.theta * LAYOUT_PARAMS.theta;
  let temp = Math.sqrt(area) / 10;
  const cool = temp / (iterations + 1);
  for (let it = 0; it < iterations; it += 1) {
    dx.fill(0); dy.fill(0);
    const root = buildTree(xs, ys, n);
    for (let i = 0; i < n; i += 1) {
      const stack = [root];
      while (stack.length) {
        const node = stack.pop();
        if (!node || node.mass === 0) continue;
        const ddx = xs[i] - node.cx; const ddy = ys[i] - node.cy;
        let d2 = ddx * ddx + ddy * ddy;
        if (node.kids === null || (node.size * node.size) / (d2 || 1e-9) < theta2) {
          if (node.kids === null && node.body === i && node.mass === 1) continue;
          if (d2 < 1e-4) { d2 = 1e-4; }
          const f = (k2 * (node.body === i ? node.mass - 1 : node.mass)) / d2;
          dx[i] += (ddx || (rnd() - 0.5)) * f; dy[i] += (ddy || (rnd() - 0.5)) * f;
        } else {
          for (const kid of node.kids) if (kid) stack.push(kid);
        }
      }
    }
    for (let e = 0; e < p.src.length; e += 1) {
      const a = p.src[e]; const b = p.dst[e];
      if (a === b) continue;
      const ddx = xs[a] - xs[b]; const ddy = ys[a] - ys[b];
      const d = Math.sqrt(ddx * ddx + ddy * ddy) || 0.01;
      const f = d / k; // (d²/k)/d
      dx[a] -= ddx * f; dy[a] -= ddy * f; dx[b] += ddx * f; dy[b] += ddy * f;
    }
    cxs.fill(0); cys.fill(0); ccount.fill(0);
    for (let i = 0; i < n; i += 1) { cxs[comm[i]] += xs[i]; cys[comm[i]] += ys[i]; ccount[comm[i]] += 1; }
    for (let c = 0; c < nComm; c += 1) if (ccount[c]) { cxs[c] /= ccount[c]; cys[c] /= ccount[c]; }
    for (let i = 0; i < n; i += 1) {
      const c = comm[i];
      // linear gravity: toward the community centroid and toward the origin
      dx[i] -= (xs[i] - cxs[c]) * LAYOUT_PARAMS.communityGravity + xs[i] * LAYOUT_PARAMS.centerGravity;
      dy[i] -= (ys[i] - cys[c]) * LAYOUT_PARAMS.communityGravity + ys[i] * LAYOUT_PARAMS.centerGravity;
      if (pinned && !Number.isNaN(pinned[2 * i])) continue;
      const len = Math.sqrt(dx[i] * dx[i] + dy[i] * dy[i]) || 1;
      const step = Math.min(len, temp);
      xs[i] += (dx[i] / len) * step; ys[i] += (dy[i] / len) * step;
    }
    temp = Math.max(temp - cool, 0.5);
    if ((it + 1) % LAYOUT_PARAMS.chunk === 0 && it + 1 < iterations) yield { progress: (it + 1) / iterations };
  }
  const out = new Float32Array(n * 2);
  for (let i = 0; i < n; i += 1) { out[2 * i] = xs[i]; out[2 * i + 1] = ys[i]; }
  return out;
}

/** Run the generator to completion synchronously (tests, small graphs). */
export function forceLayoutSync(p) {
  const gen = forceLayout(p);
  let step = gen.next();
  while (!step.done) step = gen.next();
  return step.value;
}
