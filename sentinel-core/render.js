// Sentinel Core · canvas graph renderer.
//
// Draws only when something changes (no idle animation loop, so nothing on
// screen implies activity that is not happening). Shape encodes entity type,
// colour encodes community or type, a dashed outline marks inferred records,
// and glow is reserved for the current selection.

export const PALETTE = ['#3cc4f0', '#2fd4c0', '#9b87ff', '#f2b14a', '#6fa8ff', '#e07ad6', '#7fd67a', '#f08a5d', '#5fd0e6', '#c9a0ff', '#d9c46a', '#a9b7d6'];
export const MUTED = '#56617c';
export const TYPE_COLORS = {
  page: '#3cc4f0', missing_target: '#f2b14a', external_host: '#e07ad6', script: '#9b87ff', stylesheet: '#2fd4c0', file: '#a9b7d6',
};
export const EDGE_COLORS = {
  links_to: '#7f95c9', loads_script: '#9b87ff', loads_stylesheet: '#2fd4c0', embeds: '#f2b14a', script_references: '#c3b6ff',
};
export const SHAPES = { page: 'circle', missing_target: 'ring', external_host: 'square', script: 'diamond', stylesheet: 'triangle', file: 'square-outline' };
const DIFF = { same: 0, added: 1, removed: 2 };
export { DIFF };

export class GraphRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.dpr = 1; this.w = 0; this.h = 0;
    this.t = { x: 0, y: 0, k: 1 };
    this.scene = null;
    this.frameTimes = [];
    this.textWidth = new Map();
    this._raf = 0;
    this.state = {};
    this.onAfterDraw = null;
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = Math.max(1, rect.width); this.h = Math.max(1, rect.height);
    this.canvas.width = Math.round(this.w * this.dpr); this.canvas.height = Math.round(this.h * this.dpr);
    this.request();
  }

  /** scene: {n, x, y, r, color, shape, inferred, label(i), priority, edges:{src,dst,w,color,dashed,n}} */
  setScene(scene) { this.scene = scene; this.request(); }
  setState(patch) { Object.assign(this.state, patch); this.request(); }

  request() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this.draw(); });
  }

  toScreen(x, y) { return [x * this.t.k + this.t.x, y * this.t.k + this.t.y]; }
  toWorld(sx, sy) { return [(sx - this.t.x) / this.t.k, (sy - this.t.y) / this.t.k]; }

  fit(indices = null, pad = 48) {
    const s = this.scene;
    if (!s || !s.n) return;
    let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
    const list = indices && indices.length ? indices : null;
    const count = list ? list.length : s.n;
    for (let j = 0; j < count; j += 1) {
      const i = list ? list[j] : j;
      if (s.hidden && s.hidden[i]) continue;
      x0 = Math.min(x0, s.x[i]); y0 = Math.min(y0, s.y[i]); x1 = Math.max(x1, s.x[i]); y1 = Math.max(y1, s.y[i]);
    }
    if (!Number.isFinite(x0)) return;
    const bw = Math.max(x1 - x0, 40); const bh = Math.max(y1 - y0, 40);
    const k = Math.min((this.w - pad * 2) / bw, (this.h - pad * 2) / bh, 4);
    this.t.k = Math.max(0.02, k);
    this.t.x = this.w / 2 - ((x0 + x1) / 2) * this.t.k;
    this.t.y = this.h / 2 - ((y0 + y1) / 2) * this.t.k;
    this.request();
  }

  zoomAt(sx, sy, factor) {
    const k = Math.min(12, Math.max(0.02, this.t.k * factor));
    const [wx, wy] = this.toWorld(sx, sy);
    this.t.k = k; this.t.x = sx - wx * k; this.t.y = sy - wy * k;
    this.request();
  }

  pan(dx, dy) { this.t.x += dx; this.t.y += dy; this.request(); }

  nodeRadius(i) {
    const s = this.scene;
    return Math.max(2.5, Math.min(14, s.r[i] * Math.min(1.6, Math.max(0.7, Math.sqrt(this.t.k)))));
  }

  hitNode(sx, sy, slop = 6) {
    const s = this.scene; if (!s) return -1;
    let best = -1; let bestD = Infinity;
    for (let i = 0; i < s.n; i += 1) {
      if (s.hidden && s.hidden[i]) continue;
      const [px, py] = this.toScreen(s.x[i], s.y[i]);
      const d = Math.hypot(px - sx, py - sy);
      if (d <= this.nodeRadius(i) + slop && d < bestD) { best = i; bestD = d; }
    }
    return best;
  }

  hitEdge(sx, sy, slop = 4) {
    const s = this.scene; if (!s) return -1;
    const e = s.edges; let best = -1; let bestD = slop;
    for (let k = 0; k < e.n; k += 1) {
      const a = e.src[k]; const b = e.dst[k];
      if (s.hidden && (s.hidden[a] || s.hidden[b])) continue;
      const [ax, ay] = this.toScreen(s.x[a], s.y[a]); const [bx, by] = this.toScreen(s.x[b], s.y[b]);
      const d = segDist(sx, sy, ax, ay, bx, by);
      if (d < bestD) { best = k; bestD = d; }
    }
    return best;
  }

  draw() {
    const t0 = performance.now();
    const { ctx } = this; const s = this.scene; const st = this.state;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    if (!s || !s.n) { this._finish(t0); return; }
    const k = this.t.k;

    // range rings: only in core view, where radius = hop distance
    if (st.rings) {
      ctx.save();
      ctx.font = '500 11px Inter, system-ui, sans-serif';
      for (const ring of st.rings) {
        const [cx, cy] = this.toScreen(ring.cx, ring.cy);
        ctx.beginPath(); ctx.arc(cx, cy, ring.r * k, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(140,160,220,0.16)'; ctx.setLineDash(ring.dashed ? [3, 5] : []); ctx.lineWidth = 1; ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(165,175,200,0.75)';
        ctx.fillText(ring.label, cx + 6, cy - ring.r * k - 6);
      }
      ctx.restore();
    }

    const dim = st.dim || null;            // Uint8Array: 1 = de-emphasised
    const hiN = st.highlightNodes || null; // Uint8Array
    const hiE = st.highlightEdges || null; // Uint8Array
    const diffN = st.diffNodes || null; const diffE = st.diffEdges || null;
    const arrows = k > 1.4 || s.edges.n < 400;

    // edges: background pass then highlighted pass
    const e = s.edges;
    for (let pass = 0; pass < 2; pass += 1) {
      for (let j = 0; j < e.n; j += 1) {
        const a = e.src[j]; const b = e.dst[j];
        if (s.hidden && (s.hidden[a] || s.hidden[b])) continue;
        const hl = hiE && hiE[j];
        if ((pass === 1) !== Boolean(hl)) continue;
        const [ax, ay] = this.toScreen(s.x[a], s.y[a]); const [bx, by] = this.toScreen(s.x[b], s.y[b]);
        if (Math.max(ax, bx) < -20 || Math.min(ax, bx) > this.w + 20 || Math.max(ay, by) < -20 || Math.min(ay, by) > this.h + 20) continue;
        let alpha = hl ? 0.95 : Math.min(0.42, 0.1 + 0.05 * k);
        if (dim && (dim[a] || dim[b]) && !hl) alpha = 0.035;
        let color = e.color[j];
        let dash = e.dashed[j] ? [4, 4] : null;
        if (diffE) {
          if (diffE[j] === DIFF.added) { color = '#2fd4c0'; alpha = Math.max(alpha, 0.7); }
          else if (diffE[j] === DIFF.removed) { color = '#f2b14a'; alpha = Math.max(alpha, 0.7); dash = [5, 4]; }
          else alpha = Math.min(alpha, 0.08);
        }
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = color;
        ctx.lineWidth = hl ? 1.8 : Math.min(2.4, 0.6 + Math.log2(1 + e.w[j]) * 0.25);
        ctx.setLineDash(dash || []);
        ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
        if ((arrows || hl) && alpha > 0.05) {
          const rb = this.nodeRadius(b) + 2;
          const ang = Math.atan2(by - ay, bx - ax);
          const tx = bx - Math.cos(ang) * rb; const ty = by - Math.sin(ang) * rb;
          const size = hl ? 7 : 5;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(tx, ty);
          ctx.lineTo(tx - Math.cos(ang - 0.42) * size, ty - Math.sin(ang - 0.42) * size);
          ctx.lineTo(tx - Math.cos(ang + 0.42) * size, ty - Math.sin(ang + 0.42) * size);
          ctx.closePath(); ctx.fillStyle = color; ctx.fill();
        }
      }
    }
    ctx.setLineDash([]); ctx.globalAlpha = 1;

    // nodes
    for (let pass = 0; pass < 2; pass += 1) {
      for (let i = 0; i < s.n; i += 1) {
        if (s.hidden && s.hidden[i]) continue;
        const hl = hiN && hiN[i];
        if ((pass === 1) !== Boolean(hl)) continue;
        const [px, py] = this.toScreen(s.x[i], s.y[i]);
        const r = this.nodeRadius(i);
        if (px < -r || px > this.w + r || py < -r || py > this.h + r) continue;
        let alpha = dim && dim[i] && !hl ? 0.14 : 1;
        let color = s.color[i];
        if (diffN) {
          if (diffN[i] === DIFF.added) color = '#2fd4c0';
          else if (diffN[i] === DIFF.removed) color = '#f2b14a';
          else alpha = Math.min(alpha, 0.35);
        }
        ctx.globalAlpha = alpha;
        drawShape(ctx, s.shape[i], px, py, r, color, s.inferred[i], diffN && diffN[i] === DIFF.removed);
      }
    }
    ctx.globalAlpha = 1;

    // selection & focal emblem (the only glow on the canvas)
    const sel = st.selected || [];
    for (const i of sel) {
      if (i < 0 || i >= s.n) continue;
      const [px, py] = this.toScreen(s.x[i], s.y[i]);
      const r = this.nodeRadius(i);
      ctx.save();
      ctx.shadowColor = 'rgba(60,196,240,0.75)'; ctx.shadowBlur = 14;
      ctx.beginPath(); ctx.arc(px, py, r + 4, 0, Math.PI * 2);
      ctx.strokeStyle = '#e6f6ff'; ctx.lineWidth = 2; ctx.stroke();
      ctx.restore();
    }
    if (st.focal !== undefined && st.focal !== null && st.focal >= 0 && st.focal < s.n) {
      const [px, py] = this.toScreen(s.x[st.focal], s.y[st.focal]);
      const r = this.nodeRadius(st.focal);
      ctx.beginPath(); ctx.arc(px, py, r + 9, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(155,135,255,0.8)'; ctx.lineWidth = 1; ctx.setLineDash([2, 3]); ctx.stroke(); ctx.setLineDash([]);
      ctx.beginPath(); ctx.arc(px, py, r + 14, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(60,196,240,0.45)'; ctx.lineWidth = 1; ctx.stroke();
    }
    if (st.hover >= 0 && st.hover < s.n && !sel.includes(st.hover)) {
      const [px, py] = this.toScreen(s.x[st.hover], s.y[st.hover]);
      ctx.beginPath(); ctx.arc(px, py, this.nodeRadius(st.hover) + 3, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(230,235,247,0.7)'; ctx.lineWidth = 1.2; ctx.stroke();
    }

    this.drawLabels();
    this._finish(t0);
  }

  drawLabels() {
    const { ctx } = this; const s = this.scene; const st = this.state;
    const k = this.t.k;
    const budget = Math.round(Math.min(420, Math.max(6, 14 + (k - 0.5) * 60)) * (st.labelDensity || 1));
    const forced = new Set([...(st.selected || []), ...(st.forceLabels || [])]);
    if (st.hover >= 0) forced.add(st.hover);
    if (st.focal !== undefined && st.focal !== null && st.focal >= 0) forced.add(st.focal);
    const order = s.labelOrder; // indices sorted by priority desc
    const placed = [];
    const cell = 96; const grid = new Map();
    const collides = (x0, y0, x1, y1) => {
      for (let gx = Math.floor(x0 / cell); gx <= Math.floor(x1 / cell); gx += 1) {
        for (let gy = Math.floor(y0 / cell); gy <= Math.floor(y1 / cell); gy += 1) {
          const list = grid.get(`${gx},${gy}`);
          if (!list) continue;
          for (const r of list) if (x0 < r[2] && x1 > r[0] && y0 < r[3] && y1 > r[1]) return true;
        }
      }
      return false;
    };
    const occupy = (rect) => {
      for (let gx = Math.floor(rect[0] / cell); gx <= Math.floor(rect[2] / cell); gx += 1) {
        for (let gy = Math.floor(rect[1] / cell); gy <= Math.floor(rect[3] / cell); gy += 1) {
          const key = `${gx},${gy}`;
          if (!grid.has(key)) grid.set(key, []);
          grid.get(key).push(rect);
        }
      }
    };
    // reserve node discs of forced/visible top nodes so labels avoid covering them
    ctx.font = '500 11.5px Inter, system-ui, sans-serif';
    const candidates = [...forced, ...order];
    const seen = new Set();
    let count = 0;
    for (const i of candidates) {
      if (seen.has(i)) continue;
      seen.add(i);
      if (i < 0 || i >= s.n || (s.hidden && s.hidden[i])) continue;
      const isForced = forced.has(i);
      if (!isForced && count >= budget) break;
      if (!isForced && st.dim && st.dim[i]) continue;
      const [px, py] = this.toScreen(s.x[i], s.y[i]);
      if (px < 0 || px > this.w || py < 0 || py > this.h) continue;
      const text = s.label(i);
      if (!text) continue;
      let tw = this.textWidth.get(text);
      if (tw === undefined) { tw = ctx.measureText(text).width; this.textWidth.set(text, tw); }
      const r = this.nodeRadius(i);
      const options = [[px + r + 5, py - 8], [px - r - 5 - tw - 8, py - 8], [px - (tw + 8) / 2, py - r - 21], [px - (tw + 8) / 2, py + r + 4]];
      let rect = null;
      for (const [x, y] of options) {
        const cand = [x, y, x + tw + 8, y + 17];
        if (cand[0] < 2 || cand[2] > this.w - 2 || cand[1] < 2 || cand[3] > this.h - 2) continue;
        if (!collides(...cand)) { rect = cand; break; }
      }
      if (!rect && isForced) rect = [Math.min(Math.max(2, options[0][0]), this.w - tw - 10), Math.max(2, options[0][1]), 0, 0];
      if (!rect) continue;
      rect[2] = rect[0] + tw + 8; rect[3] = rect[1] + 17;
      occupy(rect); placed.push([rect, text, isForced]);
      count += 1;
    }
    for (const [rect, text, isForced] of placed) {
      ctx.globalAlpha = 1;
      ctx.fillStyle = isForced ? 'rgba(13,22,44,0.94)' : 'rgba(7,10,20,0.78)';
      roundRect(ctx, rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1], 4); ctx.fill();
      if (isForced) { ctx.strokeStyle = 'rgba(60,196,240,0.55)'; ctx.lineWidth = 1; ctx.stroke(); }
      ctx.fillStyle = isForced ? '#f2f6ff' : '#cdd5ea';
      ctx.fillText(text, rect[0] + 4, rect[1] + 12.5);
    }
    this.labelCount = placed.length;
  }

  _finish(t0) {
    const dt = performance.now() - t0;
    this.frameTimes.push(dt);
    if (this.frameTimes.length > 30) this.frameTimes.shift();
    if (this.onAfterDraw) this.onAfterDraw(dt);
  }

  frameStats() {
    const f = this.frameTimes;
    if (!f.length) return null;
    const sorted = [...f].sort((a, b) => a - b);
    return { frames: f.length, mean: f.reduce((s, x) => s + x, 0) / f.length, p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))], max: sorted[sorted.length - 1] };
  }

  /** Render the current view into a new canvas with a provenance footer (for PNG export). */
  exportCanvas(footerLines, scale = 2) {
    const out = document.createElement('canvas');
    const footer = 18 * footerLines.length + 16;
    out.width = Math.round(this.w * scale); out.height = Math.round((this.h + footer) * scale);
    const c = out.getContext('2d');
    c.fillStyle = '#05070f'; c.fillRect(0, 0, out.width, out.height);
    c.drawImage(this.canvas, 0, 0, this.canvas.width, this.canvas.height, 0, 0, this.w * scale, this.h * scale);
    c.setTransform(scale, 0, 0, scale, 0, 0);
    c.fillStyle = '#0b1122'; c.fillRect(0, this.h, this.w, footer);
    c.fillStyle = '#a5afc8'; c.font = '500 11px Inter, system-ui, sans-serif';
    footerLines.forEach((line, i) => c.fillText(line, 12, this.h + 20 + i * 18));
    return out;
  }
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax; const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y); ctx.closePath();
}

function drawShape(ctx, shape, x, y, r, color, inferred, removed) {
  ctx.beginPath();
  switch (shape) {
    case 'square': ctx.rect(x - r * 0.85, y - r * 0.85, r * 1.7, r * 1.7); break;
    case 'square-outline': ctx.rect(x - r * 0.8, y - r * 0.8, r * 1.6, r * 1.6); break;
    case 'diamond': ctx.moveTo(x, y - r * 1.1); ctx.lineTo(x + r * 1.1, y); ctx.lineTo(x, y + r * 1.1); ctx.lineTo(x - r * 1.1, y); ctx.closePath(); break;
    case 'triangle': ctx.moveTo(x, y - r * 1.1); ctx.lineTo(x + r, y + r * 0.8); ctx.lineTo(x - r, y + r * 0.8); ctx.closePath(); break;
    default: ctx.arc(x, y, r, 0, Math.PI * 2);
  }
  const hollow = shape === 'ring' || shape === 'square-outline' || inferred || removed;
  if (hollow) {
    ctx.fillStyle = 'rgba(5,7,15,0.9)'; ctx.fill();
    ctx.setLineDash(inferred || removed ? [2.5, 2] : []);
    ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.stroke(); ctx.setLineDash([]);
  } else {
    ctx.fillStyle = color; ctx.fill();
    ctx.strokeStyle = 'rgba(5,7,15,0.85)'; ctx.lineWidth = 1; ctx.stroke();
  }
}
