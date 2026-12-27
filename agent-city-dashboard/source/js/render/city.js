import { ROSTER, SOURCE_KINDS, SOURCE_TITLES, SOURCE_GLYPHS, isSourceNode } from "../core/roster.js";
import { VERDICTS } from "../core/freshness.js";
import { PALETTE, hexToRgb, mix, rgba, desaturate, shade } from "./color.js";
import { SkyClock, lightingAt, windowLit, formatHour } from "../core/environment.js";
import { generateCity } from "../core/cityLayout.js";
let COSA = 1;
let SINA = 0;
const TILT = 0.56;
function setAngle(portrait) {
const angle = ((portrait ? 11 : 22) * Math.PI) / 180;
COSA = Math.cos(angle);
SINA = Math.sin(angle);
}
const ROW_ORDER = [
["ceo", "strategy", "research", "billing", "marketing", "sales", "seo"],
["finance", "support", "ops", "security", "content", "product", "dev"],
];
const ONDEMAND = ["legal", "compliance"];
function hash(str) {
let h = 2166136261;
for (let i = 0; i < str.length; i++) {
h ^= str.charCodeAt(i);
h = Math.imul(h, 16777619);
}
return (h >>> 0) / 4294967295;
}
function hash2(a, b, c) {
let h = Math.imul(a + 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x7f4a7c15, 0xc2b2ae35) ^ Math.imul(c + 0x165667b1, 0x27d4eb2f);
h ^= h >>> 15;
h = Math.imul(h, 0x2c1b3c6d);
h ^= h >>> 12;
return (h >>> 0) / 4294967295;
}
function buildLayout(portrait = false) {
setAngle(portrait);
const towers = {};
const spacing = portrait ? 3.3 : 2.25;
const rowGap = portrait ? 4.4 : 3.1;
const place = (along, across) => (portrait ? { x: across, y: along } : { x: along, y: across });
ROW_ORDER.forEach((row, r) => {
row.forEach((id, i) => {
const base = r === 0 ? 3.5 : 2.7;
const h = id === "ceo" ? 4.7 : base + hash(id) * 0.9;
towers[id] = { id, ...place(i * spacing, r * rowGap), w: 1.25, d: 1.25, h, row: r, col: i };
});
});
ONDEMAND.forEach((id, i) => {
towers[id] = { id, ...place(7 * spacing + 1.5, i * rowGap), w: 1.15, d: 1.15, h: 2.35, row: i, col: 7, onDemand: true };
});
const sources = {};
SOURCE_KINDS.forEach((kind, i) => {
sources[kind] = { kind, ...place(-3.6 - (i % 2) * 1.1, -2.6 + i * 2.25), w: 0.55, d: 0.55, h: 1.25 };
});
const f0 = place(7 * spacing + 0.75, -0.75), f1 = place(7 * spacing + 3.4, rowGap + 1.95);
const fence = { x0: Math.min(f0.x, f1.x), y0: Math.min(f0.y, f1.y), x1: Math.max(f0.x, f1.x), y1: Math.max(f0.y, f1.y) };
const b0 = place(-5.6, -3.6), b1 = place(7 * spacing + 4.2, rowGap + 4.3);
return { portrait, towers, sources, fence,
bounds: { x0: Math.min(b0.x, b1.x), y0: Math.min(b0.y, b1.y), x1: Math.max(b0.x, b1.x), y1: Math.max(b0.y, b1.y) } };
}
export function cityInputsFor(layout) {
const rect = (o) => ({ x0: o.x, y0: o.y, x1: o.x + o.w, y1: o.y + o.d });
const towers = Object.values(layout.towers);
const reserved = [...towers.map(rect), ...Object.values(layout.sources).map(rect),
{ x0: layout.fence.x0, y0: layout.fence.y0, x1: layout.fence.x1, y1: layout.fence.y1 }];
const r0 = towers.filter((t) => t.row === 0 && !t.onDemand).map(rect);
const r1 = towers.filter((t) => t.row === 1 && !t.onDemand).map(rect);
const span = (rs, k) => (k === "min" ? Math.min : Math.max)(...rs.map((r) => (k === "min" ? r.x0 : r.x1)));
const spanY = (rs, k) => (k === "min" ? Math.min : Math.max)(...rs.map((r) => (k === "min" ? r.y0 : r.y1)));
const boulevard = layout.portrait
? { x0: Math.max(...r0.map((r) => r.x1)), x1: Math.min(...r1.map((r) => r.x0)), y0: spanY([...r0, ...r1], "min"), y1: spanY([...r0, ...r1], "max") }
: { x0: span([...r0, ...r1], "min"), x1: span([...r0, ...r1], "max"), y0: Math.max(...r0.map((r) => r.y1)), y1: Math.min(...r1.map((r) => r.y0)) };
return { district: { ...layout.bounds }, boulevard, reserved, frontAxis: layout.portrait ? "x" : "y" };
}
export { buildLayout };
function rawProject(x, y, z = 0) {
return [x * COSA - y * SINA, (x * SINA + y * COSA) * TILT - z];
}
function depthOf(x, y) {
return x * SINA + y * COSA;
}
function convexHull(points) {
const pts = points.map((p) => [p[0], p[1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
const lower = [];
for (const p of pts) { while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), p) <= 0) lower.pop(); lower.push(p); }
const upper = [];
for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), p) <= 0) upper.pop(); upper.push(p); }
upper.pop(); lower.pop();
return lower.concat(upper);
}
export class CityRenderer {
constructor(canvas, { onHover, onSelect, onActivate, onSourceClick, onError, announce }) {
this.canvas = canvas;
this.ctx = canvas.getContext("2d", { alpha: false });
this.cb = { onHover, onSelect, onActivate, onSourceClick, onError, announce };
this.layout = buildLayout();
this.sky = new SkyClock({ mode: "live" });
this.env = lightingAt(this.sky.hour());
this.cityscape = generateCity(cityInputsFor(this.layout));
this.city = null;
this.ui = { layer: "verdict", filter: null, selection: null, hover: null, insets: { top: 0, bottom: 0, left: 0, right: 0 } };
this.cam = { zoom: 1, panX: 0, panY: 0, targetZoom: 1, targetPanX: 0, targetPanY: 0 };
this.parallax = { x: 0, y: 0, tx: 0, ty: 0 };
this.atmo = { frost: 0, neutral: 1, skew: 0 };
this.elev = Object.fromEntries(Object.keys(this.layout.towers).map((id) => [id, 0]));
this.particles = [];
this.hits = [];
this.sourceHits = [];
this.pointers = new Map();
this.drag = null;
this.raf = 0;
this.lastT = 0;
this.time = 0;
this.dpr = 1;
this.w = 0;
this.h = 0;
this.dirty = true;
this.running = false;
this.stopped = false;
this.reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
this.scanPattern = null;
this.onResize = this.onResize.bind(this);
this.frame = this.frame.bind(this);
this.onPointerDown = this.onPointerDown.bind(this);
this.onPointerMove = this.onPointerMove.bind(this);
this.onPointerUp = this.onPointerUp.bind(this);
this.onPointerLeave = this.onPointerLeave.bind(this);
this.onWheel = this.onWheel.bind(this);
this.onKey = this.onKey.bind(this);
this.onVisibility = this.onVisibility.bind(this);
this.onMotionChange = this.onMotionChange.bind(this);
this.ro = new ResizeObserver(this.onResize);
this.ro.observe(canvas);
canvas.addEventListener("pointerdown", this.onPointerDown);
canvas.addEventListener("pointermove", this.onPointerMove);
canvas.addEventListener("pointerup", this.onPointerUp);
canvas.addEventListener("pointercancel", this.onPointerUp);
canvas.addEventListener("pointerleave", this.onPointerLeave);
canvas.addEventListener("wheel", this.onWheel, { passive: false });
canvas.addEventListener("keydown", this.onKey);
document.addEventListener("visibilitychange", this.onVisibility);
this.reducedMotion.addEventListener("change", this.onMotionChange);
this.onResize();
}
start() {
this.stopped = false;
this.schedule();
}
schedule() {
if (this.stopped || this.raf) return;
this.raf = requestAnimationFrame(this.frame);
}
stop() {
this.stopped = true;
if (this.raf) cancelAnimationFrame(this.raf);
this.raf = 0;
}
destroy() {
this.stop();
this.ro.disconnect();
const c = this.canvas;
c.removeEventListener("pointerdown", this.onPointerDown);
c.removeEventListener("pointermove", this.onPointerMove);
c.removeEventListener("pointerup", this.onPointerUp);
c.removeEventListener("pointercancel", this.onPointerUp);
c.removeEventListener("pointerleave", this.onPointerLeave);
c.removeEventListener("wheel", this.onWheel);
c.removeEventListener("keydown", this.onKey);
document.removeEventListener("visibilitychange", this.onVisibility);
this.reducedMotion.removeEventListener("change", this.onMotionChange);
}
invalidate() {
this.dirty = true;
this.schedule();
}
setData(city, ui) {
this.city = city;
this.ui = { ...this.ui, ...ui };
this.invalidate();
}
onVisibility() {
if (document.visibilityState === "visible") this.invalidate();
}
onMotionChange() {
this.particles = [];
this.invalidate();
}
get animating() {
return !this.reducedMotion.matches && document.visibilityState === "visible" && !document.documentElement?.classList?.contains("cg-calm");
}
onResize() {
const rect = this.canvas.getBoundingClientRect();
this.dpr = Math.min(window.devicePixelRatio || 1, 2);
this.w = Math.max(1, rect.width);
this.h = Math.max(1, rect.height);
this.canvas.width = Math.round(this.w * this.dpr);
this.canvas.height = Math.round(this.h * this.dpr);
this.scanPattern = null;
const portrait = this.h > this.w * 1.15;
if (portrait !== this.layout.portrait) {
this.layout = buildLayout(portrait);
this.cityscape = generateCity(cityInputsFor(this.layout));
this.elev = Object.fromEntries(Object.keys(this.layout.towers).map((id) => [id, this.elev?.[id] ?? 0]));
}
this.invalidate();
}
extent() {
const { bounds } = this.layout;
const pts = [];
for (const x of [bounds.x0, bounds.x1]) for (const y of [bounds.y0, bounds.y1]) { pts.push(rawProject(x, y, 0)); pts.push(rawProject(x, y, 6.2)); }
const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
}
baseScale() {
const e = this.extent();
const ins = this.ui.insets;
const availW = Math.max(200, this.w - ins.left - ins.right - 16);
const availH = Math.max(160, this.h - ins.top - ins.bottom - 16);
return Math.min(availW / (e.maxX - e.minX), availH / (e.maxY - e.minY));
}
origin() {
const e = this.extent();
const ins = this.ui.insets;
const s = this.scale;
const midX = ins.left + (this.w - ins.left - ins.right) / 2;
const midY = ins.top + (this.h - ins.top - ins.bottom) / 2;
return { ox: midX - ((e.minX + e.maxX) / 2) * s + this.cam.panX, oy: midY - ((e.minY + e.maxY) / 2) * s + this.cam.panY };
}
project(x, y, z = 0) {
const s = this.scale;
const depth = Math.min(1, z / 5);
const [rx, ry] = rawProject(x, y, z);
return [this.o.ox + rx * s + this.parallax.x * depth * 10, this.o.oy + ry * s + this.parallax.y * depth * 6];
}
resetCamera() {
this.cam.targetZoom = 1;
this.cam.targetPanX = 0;
this.cam.targetPanY = 0;
this.invalidate();
}
zoomBy(f, cx = this.w / 2, cy = this.h / 2) {
const z0 = this.cam.targetZoom;
const z1 = Math.max(0.55, Math.min(2.6, z0 * f));
const k = z1 / z0;
const ox = this.o ? this.o.ox - this.cam.panX : this.w / 2;
const oy = this.o ? this.o.oy - this.cam.panY : this.h / 2;
this.cam.targetPanX = (cx - ox) - ((cx - ox) - this.cam.targetPanX) * k;
this.cam.targetPanY = (cy - oy) - ((cy - oy) - this.cam.targetPanY) * k;
this.cam.targetZoom = z1;
this.invalidate();
}
focusTower(id) {
const t = this.layout.towers[id];
if (!t || !this.o) return;
const [sx, sy] = this.project(t.x + t.w / 2, t.y + t.d / 2, t.h / 2);
const ins = this.ui.insets;
const midX = ins.left + (this.w - ins.left - ins.right) / 2;
const midY = ins.top + (this.h - ins.top - ins.bottom) / 2;
this.cam.targetPanX = this.cam.panX + (midX - sx);
this.cam.targetPanY = this.cam.panY + (midY - sy);
this.invalidate();
}
frame(t) {
this.raf = 0;
try {
const dt = this.lastT ? Math.min(0.05, (t - this.lastT) / 1000) : 0.016;
this.lastT = t;
const anim = this.animating;
if (anim) this.time += dt;
this.sky.tick(dt, !anim);
this.env = lightingAt(this.sky.hour());
const settling = this.step(anim ? dt : 1);
this.draw(anim);
this.dirty = false;
if (anim || settling) this.schedule();
} catch (err) {
this.stop();
this.cb.onError?.(err);
}
}
step(dt) {
const k = 1 - Math.exp(-dt * 7);
const c = this.cam;
let moving = false;
const ease = (cur, target) => {
const next = cur + (target - cur) * k;
if (Math.abs(target - next) > 0.001) moving = true;
return Math.abs(target - next) < 0.0005 ? target : next;
};
c.zoom = ease(c.zoom, c.targetZoom);
c.panX = ease(c.panX, c.targetPanX);
c.panY = ease(c.panY, c.targetPanY);
if (!this.reducedMotion.matches) {
this.parallax.x = ease(this.parallax.x, this.parallax.tx);
this.parallax.y = ease(this.parallax.y, this.parallax.ty);
} else {
this.parallax.x = this.parallax.y = 0;
}
const f = this.city?.snapshotFreshness ?? "not_read";
const targetFrost = f === "stale" ? 1 : f === "aging" ? 0.3 : 0;
const targetNeutral = f === "not_read" ? 1 : 0;
const targetSkew = f === "untrusted" ? 1 : 0;
const ka = 1 - Math.exp(-dt * 2.2);
for (const [key, target] of [["frost", targetFrost], ["neutral", targetNeutral], ["skew", targetSkew]]) {
const cur = this.atmo[key];
const next = cur + (target - cur) * ka;
this.atmo[key] = Math.abs(target - next) < 0.002 ? target : next;
if (this.atmo[key] !== target) moving = true;
}
for (const id of Object.keys(this.elev)) {
const target = id === this.ui.hover || id === this.ui.selection ? 0.28 : 0;
this.elev[id] = ease(this.elev[id], target);
}
this.scale = this.baseScale() * c.zoom;
this.o = this.origin();
return moving;
}
draw(anim) {
const ctx = this.ctx;
ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
this.drawSky(ctx);
this.drawStreets(ctx);
this.drawGround(ctx);
const backdrop = this.ui.layer !== "xray";
const depthKey = (o) => depthOf(o.x + o.w / 2, o.y + o.d / 2);
const fillers = backdrop ? this.cityscape.buildings.map((b) => ({ b, k: depthKey(b) })) : [];
const towers = Object.values(this.layout.towers);
const firstTowerDepth = Math.min(...towers.map(depthKey));
for (const f of fillers) if (f.k < firstTowerDepth) this.drawFiller(ctx, f.b);
this.drawFence(ctx);
const related = this.relatedSet();
this.drawConduits(ctx, related, anim);
this.drawSources(ctx, related);
this.hits = [];
const order = [...towers.map((t) => ({ t, k: depthKey(t) })), ...fillers.filter((f) => f.k >= firstTowerDepth)]
.sort((a, b) => a.k - b.k);
for (const o of order) { if (o.t) this.drawTower(ctx, o.t, related, anim); else this.drawFiller(ctx, o.b); }
const towerOrder = order.filter((o) => o.t).map((o) => o.t);
for (const t of towerOrder) this.drawLabel(ctx, t, related);
this.drawParticles(ctx, anim);
this.drawOverlay(ctx);
}
relatedSet() {
const focus = this.ui.hover ?? this.ui.selection;
if (!focus || !this.city) return null;
const set = new Set([focus]);
for (const e of this.city.edges) {
if (e.from === focus) set.add(e.to);
if (e.to === focus) set.add(e.from);
}
return set;
}
layerDim(id) {
const layer = this.ui.layer;
if (this.ui.filter) {
const a = this.city?.agents?.find((x) => x.id === id);
if (a && a.verdict !== this.ui.filter) return 0.18;
}
if (layer === "ondemand") return ONDEMAND.includes(id) ? 1 : 0.28;
if (layer === "flows") return 0.5;
return 1;
}
drawSky(ctx) {
const { w, h } = this;
const a = this.atmo;
const env = this.env;
const horizonY = this.o.oy + 0.5 * this.scale;
if (this.ui.layer === "xray") {
ctx.fillStyle = PALETTE.obsidian;
ctx.fillRect(0, 0, w, h);
} else {
const hf = Math.max(0.05, Math.min(0.95, horizonY / h));
const sg = ctx.createLinearGradient(0, 0, 0, h);
sg.addColorStop(0, rgba(desaturate(env.skyTop, a.neutral * 0.6)));
sg.addColorStop(hf, rgba(desaturate(env.skyHorizon, a.neutral * 0.6)));
sg.addColorStop(Math.min(1, hf + 0.04), rgba(desaturate(env.ground, a.neutral * 0.6)));
sg.addColorStop(1, rgba(desaturate(env.ground, a.neutral * 0.6)));
ctx.fillStyle = sg;
ctx.fillRect(0, 0, w, h);
this.drawCelestial(ctx, horizonY);
}
const warm = mix(PALETTE.emerald, PALETTE.warm, 0.35);
let glow = mix(warm, PALETTE.frost, a.frost);
glow = desaturate(glow, a.neutral * 0.85);
glow = mix(glow, "#fb923c", a.skew * 0.5);
const g = ctx.createRadialGradient(w / 2, horizonY, 10, w / 2, horizonY, Math.max(w, h) * 0.75);
g.addColorStop(0, rgba(glow, 0.22 - a.neutral * 0.1));
g.addColorStop(0.45, rgba(glow, 0.06));
g.addColorStop(1, rgba(glow, 0));
ctx.fillStyle = g;
ctx.fillRect(0, 0, w, h);
if (this.ui.layer !== "xray") {
const shaft = mix(PALETTE.cyan, PALETTE.frost, a.frost);
for (let i = 0; i < 3; i++) {
const x = w * (0.25 + i * 0.25) + Math.sin(this.time * 0.07 + i) * 30;
const lg = ctx.createLinearGradient(x, 0, x + 120, h);
lg.addColorStop(0, rgba(shaft, 0.045 * (1 - a.neutral * 0.7)));
lg.addColorStop(1, rgba(shaft, 0));
ctx.fillStyle = lg;
ctx.beginPath();
ctx.moveTo(x - 40, 0);
ctx.lineTo(x + 40, 0);
ctx.lineTo(x + 260, h);
ctx.lineTo(x + 80, h);
ctx.closePath();
ctx.fill();
}
}
}
drawCelestial(ctx, horizonY) {
const { w } = this;
const env = this.env;
if (env.starVisibility > 0.01) {
for (let i = 0; i < 140; i++) {
const sx = hash("sx" + i) * w, sy = hash("sy" + i) * horizonY * 0.95;
const tw = this.animating ? 0.75 + 0.25 * Math.sin(this.time * 1.7 + i) : 1;
ctx.fillStyle = `rgba(230,240,255,${(env.starVisibility * (0.25 + 0.6 * hash("sb" + i)) * tw).toFixed(3)})`;
ctx.fillRect(sx, sy, 1.2, 1.2);
}
}
const body = (az, elev, r, core, halo, alpha) => {
if (alpha <= 0.01 || elev < -8) return;
const bx = w * (0.08 + 0.84 * ((((az - 90) % 360) + 360) % 360) / 180);
const by = horizonY - (Math.max(-8, elev) / 62) * horizonY * 0.85;
const g = ctx.createRadialGradient(bx, by, 0, bx, by, r * 5);
g.addColorStop(0, rgba(halo, 0.35 * alpha));
g.addColorStop(1, rgba(halo, 0));
ctx.fillStyle = g;
ctx.beginPath(); ctx.arc(bx, by, r * 5, 0, Math.PI * 2); ctx.fill();
ctx.fillStyle = rgba(core, alpha);
ctx.beginPath(); ctx.arc(bx, by, r, 0, Math.PI * 2); ctx.fill();
};
body(env.sunAzimuth, env.sunElevation, 11, "#fff4d6", "#ffc46b", Math.min(1, (env.sunElevation + 8) / 10));
const moonAz = (env.sunAzimuth + 180) % 360, moonEl = -env.sunElevation * 0.9;
if (moonAz >= 90 && moonAz <= 270) body(moonAz, moonEl, 7, "#e6eefc", "#9fb6e8", env.moonVisibility);
const hz = ctx.createLinearGradient(0, horizonY - 120, 0, horizonY + 40);
hz.addColorStop(0, rgba(env.skyHorizon, 0));
hz.addColorStop(1, rgba(env.skyHorizon, Math.min(0.6, env.fog)));
ctx.fillStyle = hz;
ctx.fillRect(0, horizonY - 120, w, 160);
}
drawStreets(ctx) {
if (this.ui.layer === "xray") return;
const env = this.env;
const n = this.atmo.neutral * 0.7;
const quad = (r, z = 0) => {
const p = [this.project(r.x0, r.y0, z), this.project(r.x1, r.y0, z), this.project(r.x1, r.y1, z), this.project(r.x0, r.y1, z)];
ctx.beginPath(); ctx.moveTo(p[0][0], p[0][1]); for (let i = 1; i < 4; i++) ctx.lineTo(p[i][0], p[i][1]); ctx.closePath();
};
const cs = this.cityscape;
quad(cs.bounds);
ctx.fillStyle = rgba(desaturate(env.ground, n), 0.9);
ctx.fill();
quad(cs.water);
ctx.fillStyle = rgba(desaturate(mix(env.skyTop, [10, 40, 70], 0.5), n), 0.85);
ctx.fill();
for (const pk of cs.parks) {
quad(pk);
ctx.fillStyle = rgba(desaturate(mix([16, 46, 34], [44, 96, 64], env.daylight), n), 0.75);
ctx.fill();
}
for (const r of cs.roads) {
quad(r);
ctx.fillStyle = rgba(mix([10, 14, 22], [44, 52, 64], env.daylight), r.kind === "boulevard" ? 0.55 : 0.75);
ctx.fill();
}
const dist = this.layout.bounds;
quad(dist);
ctx.fillStyle = rgba(desaturate(env.ground, n));
ctx.fill();
const inDistrict = (x, y) => x > dist.x0 - 0.3 && x < dist.x1 + 0.3 && y > dist.y0 - 0.3 && y < dist.y1 + 0.3;
if (env.lampIntensity > 0.02) {
const lamp = hexToRgb(PALETTE.warm);
for (const r of cs.roads) {
const horizontal = r.x1 - r.x0 > r.y1 - r.y0;
const len = horizontal ? r.x1 - r.x0 : r.y1 - r.y0;
for (let t = 1; t < len; t += 1.6) {
const lx = horizontal ? r.x0 + t : r.x0, ly = horizontal ? r.y0 : r.y0 + t;
if (inDistrict(lx, ly)) continue;
const [px, py] = this.project(lx, ly, 0.05);
ctx.fillStyle = rgba(lamp, 0.12 * env.lampIntensity);
ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI * 2); ctx.fill();
ctx.fillStyle = rgba(lamp, 0.8 * env.lampIntensity);
ctx.fillRect(px - 0.8, py - 0.8, 1.6, 1.6);
}
}
}
}
drawFiller(ctx, b) {
const env = this.env;
const P = (px, py, pz) => this.project(px, py, pz);
const { x, y, w, d, h } = b;
const top = [P(x, y, h), P(x + w, y, h), P(x + w, y + d, h), P(x, y + d, h)];
const left = [P(x, y + d, 0), P(x + w, y + d, 0), P(x + w, y + d, h), P(x, y + d, h)];
const right = [P(x + w, y, 0), P(x + w, y + d, 0), P(x + w, y + d, h), P(x + w, y, h)];
const poly = (pts) => { ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < 4; i++) ctx.lineTo(pts[i][0], pts[i][1]); ctx.closePath(); };
const far = Math.min(1, Math.max(0, -depthOf(x, y) / 14));
let base = mix([16, 24, 36], [62, 76, 94], env.daylight * 0.75);
base = mix(base, env.skyHorizon, far * env.fog * 1.6);
base = desaturate(mix(base, PALETTE.frostEdge, this.atmo.frost * 0.4), this.atmo.neutral * 0.6);
poly(left); ctx.fillStyle = rgba(shade(base, 0.7)); ctx.fill();
poly(right); ctx.fillStyle = rgba(base); ctx.fill();
poly(top); ctx.fillStyle = rgba(mix(base, [200, 215, 230], 0.12 + env.daylight * 0.15)); ctx.fill();
ctx.strokeStyle = rgba(mix(base, [255, 255, 255], 0.18), 0.5);
ctx.lineWidth = 0.6;
poly(top); ctx.stroke();
const share = env.windowShare * (1 - this.atmo.neutral * 0.6);
if (h > 0.45 && this.scale * w > 14) {
const rows = Math.min(12, Math.floor(h / 0.26)), cols = Math.max(1, Math.min(5, Math.floor(d / 0.32)));
const lit = mix(PALETTE.warm, [255, 255, 255], 0.3);
for (let r = 0; r < rows; r++) {
for (let c = 0; c < cols; c++) {
const idx = r * 8 + c;
if (!windowLit(b.id, idx, share)) continue;
const u0 = (c + 0.25) / cols, u1 = (c + 0.75) / cols;
const v0 = h * ((r + 0.3) / rows), v1 = h * ((r + 0.7) / rows);
poly([P(x + w, y + u0 * d, v0), P(x + w, y + u1 * d, v0), P(x + w, y + u1 * d, v1), P(x + w, y + u0 * d, v1)]);
ctx.fillStyle = rgba(lit, 0.75 * (1 - env.daylight * 0.6));
ctx.fill();
}
}
}
if (b.district === "downtown" && env.neonIntensity > 0.3 && b.id % 3 === 0) {
ctx.strokeStyle = rgba(b.id % 2 ? PALETTE.cyan : "#ff5c8a", 0.5 * env.neonIntensity * (1 - this.atmo.neutral));
ctx.lineWidth = 1.4;
ctx.beginPath(); ctx.moveTo(top[3][0], top[3][1]); ctx.lineTo(top[2][0], top[2][1]); ctx.lineTo(top[1][0], top[1][1]); ctx.stroke();
}
}
skyTick() {
const label = formatHour(this.sky.hour());
if (label !== this.skyLabel) { this.skyLabel = label; if (!this.animating) this.invalidate(); }
return label;
}
drawGround(ctx) {
const { bounds } = this.layout;
const xray = this.ui.layer === "xray";
const a = this.atmo;
let lineColor = xray ? hexToRgb(PALETTE.blueprint) : mix(PALETTE.cyan, PALETTE.frost, a.frost);
lineColor = desaturate(lineColor, a.neutral * 0.7);
const pad = 3;
const x0 = Math.floor(bounds.x0 - pad), x1 = Math.ceil(bounds.x1 + pad);
const y0 = Math.floor(bounds.y0 - pad), y1 = Math.ceil(bounds.y1 + pad);
ctx.beginPath();
let p = this.project(x0, y0); ctx.moveTo(p[0], p[1]);
p = this.project(x1, y0); ctx.lineTo(p[0], p[1]);
p = this.project(x1, y1); ctx.lineTo(p[0], p[1]);
p = this.project(x0, y1); ctx.lineTo(p[0], p[1]);
ctx.closePath();
const top = this.project((x0 + x1) / 2, y0);
const bot = this.project((x0 + x1) / 2, y1);
const gg = ctx.createLinearGradient(top[0], top[1], bot[0], bot[1]);
gg.addColorStop(0, rgba(lineColor, xray ? 0.03 : 0.015));
gg.addColorStop(1, rgba(lineColor, xray ? 0.07 : 0.05));
ctx.fillStyle = gg;
ctx.fill();
ctx.lineWidth = 1;
const step = xray ? 0.5 : 1;
const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
const maxR = Math.max(x1 - x0, y1 - y0) / 2;
for (let x = x0; x <= x1; x += step) {
const major = Number.isInteger(x) && x % 3 === 0;
const fade = 1 - Math.min(1, Math.abs(x - cx) / maxR);
ctx.strokeStyle = rgba(lineColor, (major ? 0.13 : 0.05) * (0.3 + fade) * (xray ? 1.6 : 1));
ctx.beginPath();
const a0 = this.project(x, y0), a1 = this.project(x, y1);
ctx.moveTo(a0[0], a0[1]); ctx.lineTo(a1[0], a1[1]);
ctx.stroke();
}
for (let y = y0; y <= y1; y += step) {
const major = Number.isInteger(y) && y % 3 === 0;
const fade = 1 - Math.min(1, Math.abs(y - cy) / maxR);
ctx.strokeStyle = rgba(lineColor, (major ? 0.13 : 0.05) * (0.3 + fade) * (xray ? 1.6 : 1));
ctx.beginPath();
const a0 = this.project(x0, y), a1 = this.project(x1, y);
ctx.moveTo(a0[0], a0[1]); ctx.lineTo(a1[0], a1[1]);
ctx.stroke();
}
if (!xray) {
ctx.strokeStyle = rgba(lineColor, 0.08);
for (let x = 0; x <= 15; x += 3) {
for (let y = -1; y <= 5; y += 3) {
const [hx, hy] = this.project(x, y);
const r = this.scale * 0.22;
ctx.beginPath();
for (let i = 0; i < 6; i++) {
const ang = Math.PI / 6 + (i * Math.PI) / 3;
const px = hx + Math.cos(ang) * r, py = hy + Math.sin(ang) * r * 0.58;
if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
}
ctx.closePath();
ctx.stroke();
}
}
}
}
drawFence(ctx) {
const f = this.layout.fence;
const layer = this.ui.layer;
const emphasis = layer === "ondemand" ? 1 : 0.6;
const amber = hexToRgb(PALETTE.amber);
const pulse = this.animating ? 0.5 + 0.5 * Math.sin(this.time * 2.2) : 0.7;
const corners = [[f.x0, f.y0], [f.x1, f.y0], [f.x1, f.y1], [f.x0, f.y1]];
ctx.beginPath();
corners.forEach(([x, y], i) => { const p = this.project(x, y); if (i) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]); });
ctx.closePath();
ctx.fillStyle = rgba(amber, 0.035 * emphasis + 0.02 * pulse * emphasis);
ctx.fill();
for (const z of [0, 0.35]) {
ctx.beginPath();
corners.forEach(([x, y], i) => { const p = this.project(x, y, z); if (i) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]); });
ctx.closePath();
ctx.setLineDash([6, 5]);
ctx.lineDashOffset = this.animating ? -this.time * 14 : 0;
ctx.strokeStyle = rgba(amber, (z ? 0.35 : 0.7) * emphasis);
ctx.lineWidth = z ? 1 : 1.4;
ctx.stroke();
}
ctx.setLineDash([]);
for (const [x, y] of corners) {
const b = this.project(x, y, 0), t = this.project(x, y, 0.6);
ctx.strokeStyle = rgba(amber, 0.8 * emphasis);
ctx.lineWidth = 2;
ctx.beginPath(); ctx.moveTo(b[0], b[1]); ctx.lineTo(t[0], t[1]); ctx.stroke();
ctx.fillStyle = rgba(amber, (0.45 + 0.55 * pulse) * emphasis);
ctx.beginPath(); ctx.arc(t[0], t[1], 2.6, 0, Math.PI * 2); ctx.fill();
ctx.fillStyle = rgba(amber, 0.18 * pulse * emphasis);
ctx.beginPath(); ctx.arc(t[0], t[1], 7, 0, Math.PI * 2); ctx.fill();
}
const lab = this.project(f.x0, f.y1, 0);
ctx.font = "600 9.5px " + monoFont();
ctx.fillStyle = rgba(amber, 0.75 * emphasis);
ctx.textAlign = "left";
ctx.fillText("ON-DEMAND ZONE · NO SCHEDULE", lab[0] - 10, lab[1] + 22);
}
anchor(id) {
if (isSourceNode(id)) {
const s = this.layout.sources[id.slice(4)];
return this.project(s.x + s.w / 2, s.y + s.d / 2, s.h + 0.15);
}
const t = this.layout.towers[id];
return this.project(t.x + t.w / 2, t.y + t.d / 2, t.h * 0.72 + (this.elev[id] ?? 0));
}
drawConduits(ctx, related, anim) {
if (!this.city) return;
const layer = this.ui.layer;
const xray = layer === "xray";
const flows = layer === "flows";
for (const e of this.city.edges) {
const [ax, ay] = this.anchor(e.from);
const [bx, by] = this.anchor(e.to);
const dist = Math.hypot(bx - ax, by - ay);
const cx = (ax + bx) / 2, cy = (ay + by) / 2 - dist * 0.32;
const isRelated = !related || (related.has(e.from) && related.has(e.to));
let alpha = isRelated ? 1 : 0.15;
if (layer === "ondemand" && !(ONDEMAND.includes(e.from) || ONDEMAND.includes(e.to))) alpha *= 0.3;
const baseColor = xray ? hexToRgb(PALETTE.blueprint) : e.active ? mix(PALETTE.cyan, PALETTE.emerald, 0.35) : hexToRgb("#5b6b80");
const color = mix(baseColor, PALETTE.frost, this.atmo.frost * 0.6);
ctx.beginPath();
ctx.moveTo(ax, ay);
ctx.quadraticCurveTo(cx, cy, bx, by);
if (e.active && !xray) {
ctx.strokeStyle = rgba(color, 0.12 * alpha * (flows ? 1.6 : 1));
ctx.lineWidth = flows ? 9 : 6;
ctx.stroke();
ctx.strokeStyle = rgba(color, 0.75 * alpha);
ctx.lineWidth = flows ? 2.2 : 1.6;
ctx.stroke();
} else {
ctx.setLineDash(xray ? [2, 3] : [4, 6]);
ctx.strokeStyle = rgba(color, (xray ? 0.7 : flows ? 0.55 : 0.32) * alpha);
ctx.lineWidth = 1.1;
ctx.stroke();
ctx.setLineDash([]);
}
if (e.bidirectional) {
this.arrowHead(ctx, cx, cy, ax, ay, color, alpha);
}
this.arrowHead(ctx, cx, cy, bx, by, color, alpha);
if (xray || (flows && isRelated)) {
ctx.font = "500 9px " + monoFont();
ctx.fillStyle = rgba(color, 0.85 * alpha);
ctx.textAlign = "center";
const label = `${nodeName(e.from)}→${nodeName(e.to)}${e.active ? "" : " · idle"}`;
ctx.fillText(label, (ax + 2 * cx + bx) / 4, (ay + 2 * cy + by) / 4 - 4);
}
if (e.active && anim && !xray) {
const n = flows ? 4 : 3;
for (let i = 0; i < n; i++) {
const tt = (this.time * 0.32 + i / n + hash(e.from + e.to) ) % 1;
const forward = e.bidirectional && i % 2 ? 1 - tt : tt;
const u = 1 - forward;
const px = u * u * ax + 2 * u * forward * cx + forward * forward * bx;
const py = u * u * ay + 2 * u * forward * cy + forward * forward * by;
ctx.fillStyle = rgba(color, 0.25 * alpha);
ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI * 2); ctx.fill();
ctx.fillStyle = rgba("#eafffb", 0.95 * alpha);
ctx.beginPath(); ctx.arc(px, py, 1.8, 0, Math.PI * 2); ctx.fill();
}
}
}
}
arrowHead(ctx, cx, cy, x, y, color, alpha) {
const ang = Math.atan2(y - cy, x - cx);
const s = 5;
ctx.fillStyle = rgba(color, 0.7 * alpha);
ctx.beginPath();
ctx.moveTo(x, y);
ctx.lineTo(x - Math.cos(ang - 0.45) * s, y - Math.sin(ang - 0.45) * s);
ctx.lineTo(x - Math.cos(ang + 0.45) * s, y - Math.sin(ang + 0.45) * s);
ctx.closePath();
ctx.fill();
}
drawSources(ctx, related) {
this.sourceHits = [];
const xray = this.ui.layer === "xray";
for (const kind of SOURCE_KINDS) {
const s = this.layout.sources[kind];
const pres = this.city?.sourceByKind?.[kind];
const status = pres?.status ?? "not_read";
const fresh = pres?.freshness ?? "not_read";
let color = status === "failed" ? hexToRgb(PALETTE.bad)
: status === "read_ok" ? hexToRgb(PALETTE.freshness[fresh] ?? PALETTE.verdict.unknown)
: status === "reading" ? hexToRgb(PALETTE.cyan) : hexToRgb(PALETTE.verdict.unknown);
if (xray) color = hexToRgb(PALETTE.blueprint);
const alpha = !related || related.has("src:" + kind) ? 1 : 0.3;
const poly = this.drawBox(ctx, s.x, s.y, 0, s.w, s.d, s.h, color, alpha, { glass: 0.5, xray, windows: null });
const top = this.project(s.x + s.w / 2, s.y + s.d / 2, s.h + 0.15);
const pulse = status === "reading" && this.animating ? 0.5 + 0.5 * Math.sin(this.time * 6) : 1;
ctx.fillStyle = rgba(color, 0.9 * alpha * pulse);
ctx.beginPath(); ctx.arc(top[0], top[1], 3.2, 0, Math.PI * 2); ctx.fill();
if (status === "read_ok" && fresh === "live" && !xray) {
ctx.fillStyle = rgba(color, 0.2 * alpha);
ctx.beginPath(); ctx.arc(top[0], top[1], 9, 0, Math.PI * 2); ctx.fill();
}
this.sourceHits.push({ kind, poly });
if (this.layout.portrait) continue;
ctx.textAlign = "right";
ctx.font = "700 10px " + monoFont();
ctx.fillStyle = rgba(PALETTE.ink, 0.9 * alpha);
const base = this.project(s.x, s.y + s.d, 0);
ctx.fillText(`${SOURCE_GLYPHS[kind]} ${SOURCE_TITLES[kind]}`, base[0] - 6, base[1] + 2);
ctx.font = "500 9px " + monoFont();
ctx.fillStyle = rgba(color, 0.95 * alpha);
ctx.fillText(pres ? pres.pill + (pres.modeBadge ? " · " + pres.modeBadge.toLowerCase() : "") : "not read", base[0] - 6, base[1] + 13);
}
}
towerColor(agent) {
const layer = this.ui.layer;
if (!agent) return hexToRgb(PALETTE.verdict.unknown);
if (layer === "freshness") return hexToRgb(PALETTE.freshness[agent.evidenceFreshness] ?? PALETTE.verdict.unknown);
if (layer === "xray") return hexToRgb(PALETTE.blueprint);
return hexToRgb(PALETTE.verdict[agent.verdict] ?? PALETTE.verdict.unknown);
}
windowDensity(agent) {
if (!agent || !this.city?.feed) return 0;
const base = { green: 0.42, amber: 0.3, red: 0.18, grey: 0.12, unknown: 0 }[agent.verdict] ?? 0;
const running = agent.evidence?.run_state === "running" ? 0.18 : 0;
const stale = this.city.snapshotFreshness === "stale" ? 0.4 : this.city.snapshotFreshness === "aging" ? 0.75 : 1;
return Math.min(0.75, (base + (base ? running : 0)) * stale);
}
drawTower(ctx, t, related, anim) {
const agent = this.city?.agents?.find((a) => a.id === t.id) ?? null;
const xray = this.ui.layer === "xray";
let color = this.towerColor(agent);
color = mix(color, PALETTE.frost, this.atmo.frost * 0.55);
color = desaturate(color, this.atmo.neutral * 0.35);
let alpha = this.layerDim(t.id);
if (related && !related.has(t.id)) alpha *= 0.32;
const z0 = this.elev[t.id];
const density = this.windowDensity(agent);
const running = agent?.evidence?.run_state === "running";
const tiers = [
{ h: t.h * 0.56, inset: 0 },
{ h: t.h * 0.27, inset: 0.13 },
{ h: t.h * 0.17, inset: 0.27 },
];
if (!xray) {
const sh = [this.project(t.x + 0.2, t.y + t.d + 0.05), this.project(t.x + t.w + 0.55, t.y + t.d + 0.05),
this.project(t.x + t.w + 0.55, t.y + 0.2), this.project(t.x + t.w, t.y)];
ctx.fillStyle = `rgba(0,0,0,${(0.35 * alpha).toFixed(3)})`;
ctx.beginPath(); ctx.moveTo(sh[0][0], sh[0][1]);
for (let i = 1; i < sh.length; i++) ctx.lineTo(sh[i][0], sh[i][1]);
ctx.closePath(); ctx.fill();
}
if (this.ui.selection === t.id) this.drawReticle(ctx, t, color);
if (agent?.sourceIssues?.length) this.drawIssueRing(ctx, t);
let z = z0;
let hull = null;
tiers.forEach((tier, i) => {
const lobby = i > 0 ? 0.08 : 0;
if (lobby) {
const li = tier.inset + 0.07;
this.drawBox(ctx, t.x + li, t.y + li, z, t.w - li * 2, t.d - li * 2, lobby, shade(color, 0.35), alpha * 0.9,
{ glass: 0.85, xray, windows: null, lobby: true });
z += lobby;
}
const poly = this.drawBox(ctx, t.x + tier.inset, t.y + tier.inset, z, t.w - tier.inset * 2, t.d - tier.inset * 2, tier.h,
color, alpha, { glass: 0.55, xray, windows: { density, seed: t.id + i, running: running && anim, tier: i } });
if (i === 0) hull = poly;
z += tier.h;
});
const topZ = z;
const sp0 = this.project(t.x + t.w / 2, t.y + t.d / 2, topZ);
const sp1 = this.project(t.x + t.w / 2, t.y + t.d / 2, topZ + 0.7);
ctx.strokeStyle = rgba(xray ? PALETTE.blueprint : mix(color, "#ffffff", 0.3), 0.85 * alpha);
ctx.lineWidth = 1.4;
ctx.beginPath(); ctx.moveTo(sp0[0], sp0[1]); ctx.lineTo(sp1[0], sp1[1]); ctx.stroke();
const blink = agent && agent.verdict !== "unknown" && anim ? (Math.sin(this.time * (agent.verdict === "red" ? 7 : 2.4) + hash(t.id) * 6) > 0 ? 1 : 0.35) : 0.7;
if (!xray) {
ctx.fillStyle = rgba(color, 0.22 * alpha * blink);
ctx.beginPath(); ctx.arc(sp1[0], sp1[1], 8, 0, Math.PI * 2); ctx.fill();
}
ctx.fillStyle = rgba(agent?.verdict === "unknown" || !agent ? "#7f8ea3" : color, alpha * (0.5 + 0.5 * blink));
ctx.beginPath(); ctx.arc(sp1[0], sp1[1], 2.6, 0, Math.PI * 2); ctx.fill();
if (t.onDemand) this.drawDiamond(ctx, t, topZ + 1.15, alpha);
if (this.atmo.frost > 0.4 && !xray && anim) this.drawShimmer(ctx, t, topZ, alpha);
const corners = [];
for (const zz of [z0, topZ]) for (const [cx, cy] of [[t.x, t.y], [t.x + t.w, t.y], [t.x + t.w, t.y + t.d], [t.x, t.y + t.d]]) corners.push(this.project(cx, cy, zz));
this.hits.push({ id: t.id, poly: convexHull(corners), depth: depthOf(t.x + t.w / 2, t.y + t.d / 2), label: sp1 });
return hull;
}
drawBox(ctx, x, y, z0, w, d, h, color, alpha, { glass = 0.55, xray = false, windows = null, lobby = false } = {}) {
const z1 = z0 + h;
const P = (px, py, pz) => this.project(px, py, pz);
const top = [P(x, y, z1), P(x + w, y, z1), P(x + w, y + d, z1), P(x, y + d, z1)];
const left = [P(x, y + d, z0), P(x + w, y + d, z0), P(x + w, y + d, z1), P(x, y + d, z1)];
const right = [P(x + w, y, z0), P(x + w, y + d, z0), P(x + w, y + d, z1), P(x + w, y, z1)];
const poly = (pts) => { ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]); ctx.closePath(); };
const frost = this.atmo.frost;
if (!xray) {
const glassTint = mix(shade(color, 0.22), "#0b1622", 0.5);
const frostTint = mix(glassTint, PALETTE.frostEdge, frost * 0.6);
poly(left);
let g = ctx.createLinearGradient(left[3][0], left[3][1], left[0][0], left[0][1]);
g.addColorStop(0, rgba(mix(frostTint, color, 0.25), glass * alpha));
g.addColorStop(1, rgba(shade(frostTint, 0.55), glass * alpha));
ctx.fillStyle = g; ctx.fill();
poly(right);
g = ctx.createLinearGradient(right[3][0], right[3][1], right[0][0], right[0][1]);
g.addColorStop(0, rgba(mix(frostTint, color, 0.38), glass * alpha));
g.addColorStop(1, rgba(shade(frostTint, 0.7), glass * alpha));
ctx.fillStyle = g; ctx.fill();
poly(top);
ctx.fillStyle = rgba(mix(frostTint, color, lobby ? 0.1 : 0.5), (lobby ? 0.6 : 0.7) * alpha);
ctx.fill();
if (!lobby && h > 0.6) {
const r0 = P(x + w, y + d * 0.15, z1 - h * 0.05), r1 = P(x + w, y + d * 0.35, z1 - h * 0.05);
const r2 = P(x + w, y + d * 0.1, z0 + h * 0.1), r3 = P(x + w, y + d * -0.1 + 0.1, z0 + h * 0.1);
ctx.beginPath(); ctx.moveTo(r0[0], r0[1]); ctx.lineTo(r1[0], r1[1]); ctx.lineTo(r2[0], r2[1]); ctx.lineTo(r3[0], r3[1]); ctx.closePath();
ctx.fillStyle = `rgba(255,255,255,${(0.035 * alpha).toFixed(3)})`;
ctx.fill();
}
}
if (windows && h > 0.35) this.drawWindows(ctx, x, y, z0, w, d, h, color, alpha, windows, xray);
const edge = xray ? hexToRgb(PALETTE.blueprint) : mix(color, PALETTE.frostEdge, frost * 0.5);
const edges = [
[top[0], top[1]], [top[1], top[2]], [top[2], top[3]], [top[3], top[0]],
[left[0], left[1]], [right[0], right[1]],
[left[0], left[3]], [left[1], left[2]], [right[0], right[3]],
];
if (!xray && !lobby) {
ctx.strokeStyle = rgba(edge, 0.16 * alpha);
ctx.lineWidth = 3.2;
ctx.beginPath();
for (const [a, b] of edges) { ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); }
ctx.stroke();
}
ctx.strokeStyle = rgba(xray ? edge : mix(edge, "#ffffff", 0.2), (xray ? 0.85 : lobby ? 0.3 : 0.8) * alpha);
ctx.lineWidth = xray ? 1 : 1.1;
ctx.beginPath();
for (const [a, b] of edges) { ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); }
if (xray) {
const hb = [P(x, y, z0), P(x + w, y, z0), P(x, y + d, z0), P(x, y, z1)];
ctx.stroke();
ctx.setLineDash([2, 3]);
ctx.strokeStyle = rgba(edge, 0.35 * alpha);
ctx.beginPath();
ctx.moveTo(hb[0][0], hb[0][1]); ctx.lineTo(hb[1][0], hb[1][1]);
ctx.moveTo(hb[0][0], hb[0][1]); ctx.lineTo(hb[2][0], hb[2][1]);
ctx.moveTo(hb[0][0], hb[0][1]); ctx.lineTo(hb[3][0], hb[3][1]);
ctx.stroke();
ctx.setLineDash([]);
} else {
ctx.stroke();
}
return convexHull([...top, ...left, ...right]);
}
drawWindows(ctx, x, y, z0, w, d, h, color, alpha, { density, seed, running, tier }, xray) {
const rows = Math.max(2, Math.floor(h / 0.24));
const cols = Math.max(2, Math.floor(w / 0.28));
const seedN = Math.floor(hash(seed) * 100000);
const phase = running ? Math.floor(this.time / 1.6) : 0;
const lit = mix(color, "#ffffff", 0.45);
const frost = this.atmo.frost;
const litColor = mix(lit, PALETTE.frost, frost * 0.7);
const faces = [
{ fx: (u) => x + u * w, fy: () => y + d, face: 0 },
{ fx: () => x + w, fy: (u) => y + u * d, face: 1 },
];
for (const f of faces) {
for (let r = 0; r < rows; r++) {
for (let c = 0; c < cols; c++) {
const u0 = (c + 0.22) / cols, u1 = (c + 0.78) / cols;
const v0 = z0 + h * ((r + 0.25) / rows), v1 = z0 + h * ((r + 0.7) / rows);
const rnd = hash2(seedN + f.face * 7919, r * 131 + c, running ? (phase + ((r * 3 + c) % 4 === 0 ? 1 : 0)) : 0);
const on = rnd < density;
const a = this.project(f.fx(u0), f.fy(u0), v0), b = this.project(f.fx(u1), f.fy(u1), v0);
const cc = this.project(f.fx(u1), f.fy(u1), v1), dd = this.project(f.fx(u0), f.fy(u0), v1);
ctx.beginPath();
ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.lineTo(cc[0], cc[1]); ctx.lineTo(dd[0], dd[1]); ctx.closePath();
if (xray) {
ctx.strokeStyle = rgba(PALETTE.blueprint, 0.22 * alpha);
ctx.lineWidth = 0.6;
ctx.stroke();
} else if (on) {
ctx.fillStyle = rgba(litColor, (0.55 + 0.35 * hash2(seedN, r, c)) * alpha * (f.face ? 1 : 0.8));
ctx.fill();
} else {
ctx.fillStyle = `rgba(0,0,0,${(0.22 * alpha).toFixed(3)})`;
ctx.fill();
}
}
}
}
if (running && tier === 0 && !xray) {
const v = z0 + h * ((this.time * 0.25) % 1);
const a = this.project(x + w, y, v), b = this.project(x + w, y + d, v), c = this.project(x, y + d, v);
ctx.strokeStyle = rgba(litColor, 0.55 * alpha);
ctx.lineWidth = 1;
ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.lineTo(c[0], c[1]); ctx.stroke();
}
}
drawReticle(ctx, t, color) {
const cx = t.x + t.w / 2, cy = t.y + t.d / 2;
const r = Math.max(t.w, t.d) * 0.95;
const rot = this.animating ? this.time * 0.8 : 0;
ctx.save();
ctx.lineWidth = 1.6;
for (let ring = 0; ring < 2; ring++) {
const rr = r * (ring ? 1.18 : 1);
ctx.strokeStyle = rgba(ring ? "#ffffff" : color, ring ? 0.35 : 0.9);
ctx.beginPath();
const segs = 8;
for (let s = 0; s < segs; s++) {
const a0 = rot * (ring ? -1 : 1) + (s / segs) * Math.PI * 2;
const a1 = a0 + (Math.PI * 2) / segs * 0.6;
for (let k = 0; k <= 6; k++) {
const a = a0 + ((a1 - a0) * k) / 6;
const [px, py] = this.project(cx + Math.cos(a) * rr, cy + Math.sin(a) * rr, 0.01);
if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
}
}
ctx.stroke();
}
ctx.restore();
}
drawIssueRing(ctx, t) {
const cx = t.x + t.w / 2, cy = t.y + t.d / 2;
const r = Math.max(t.w, t.d) * 0.8;
ctx.setLineDash([3, 4]);
ctx.strokeStyle = rgba(PALETTE.bad, 0.75);
ctx.lineWidth = 1.3;
ctx.beginPath();
for (let k = 0; k <= 40; k++) {
const a = (k / 40) * Math.PI * 2;
const [px, py] = this.project(cx + Math.cos(a) * r, cy + Math.sin(a) * r, 0.02);
if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
}
ctx.stroke();
ctx.setLineDash([]);
}
drawDiamond(ctx, t, z, alpha) {
const [x, y] = this.project(t.x + t.w / 2, t.y + t.d / 2, z + (this.animating ? Math.sin(this.time * 1.6 + hash(t.id) * 4) * 0.08 : 0));
const s = 7;
const spin = this.animating ? Math.cos(this.time * 1.3) : 1;
ctx.fillStyle = rgba(PALETTE.amber, 0.2 * alpha);
ctx.beginPath(); ctx.arc(x, y, 13, 0, Math.PI * 2); ctx.fill();
ctx.fillStyle = rgba(PALETTE.amber, 0.95 * alpha);
ctx.beginPath();
ctx.moveTo(x, y - s * 1.3);
ctx.lineTo(x + s * Math.max(0.25, Math.abs(spin)), y);
ctx.lineTo(x, y + s * 1.3);
ctx.lineTo(x - s * Math.max(0.25, Math.abs(spin)), y);
ctx.closePath();
ctx.fill();
ctx.strokeStyle = rgba("#fff3d6", 0.8 * alpha);
ctx.lineWidth = 1;
ctx.stroke();
}
drawShimmer(ctx, t, topZ, alpha) {
const v = ((this.time * 0.18 + hash(t.id)) % 1.4) - 0.2;
if (v < 0 || v > 1) return;
const z = topZ * (1 - v);
const a = this.project(t.x, t.y + t.d, z), b = this.project(t.x + t.w, t.y + t.d, z), c = this.project(t.x + t.w, t.y, z);
ctx.strokeStyle = rgba("#e8f4ff", 0.5 * alpha * this.atmo.frost);
ctx.lineWidth = 1.2;
ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.lineTo(c[0], c[1]); ctx.stroke();
}
drawLabel(ctx, t, related) {
const agent = this.city?.agents?.find((a) => a.id === t.id);
const hit = this.hits.find((h) => h.id === t.id);
if (!hit) return;
let alpha = this.layerDim(t.id);
if (related && !related.has(t.id)) alpha *= 0.4;
const [sx, sy] = hit.label;
const leftSide = this.layout.portrait && t.row === 0 && !t.onDemand;
ctx.font = "700 10.5px " + monoFont();
const preName = ROSTER.find((r) => r.id === t.id)?.name ?? t.id;
const preW = ctx.measureText(`? ${preName}`).width + 12 + (this.city?.agents?.find((a) => a.id === t.id)?.sourceIssues?.length ? 14 : 0);
const lx = leftSide ? sx - 16 - preW : sx + 16;
const ly = sy - 16 - (t.row % 2 ? 6 : 0);
const color = this.towerColor(agent);
const name = ROSTER.find((r) => r.id === t.id)?.name ?? t.id.toUpperCase();
const glyph = VERDICTS[agent?.verdict ?? "unknown"].glyph;
ctx.strokeStyle = rgba(color, 0.55 * alpha);
ctx.lineWidth = 1;
ctx.beginPath();
if (leftSide) { ctx.moveTo(sx, sy); ctx.lineTo(lx + preW + 2, ly + 4); ctx.lineTo(lx + preW - 4, ly + 4); }
else { ctx.moveTo(sx, sy); ctx.lineTo(lx - 2, ly + 4); ctx.lineTo(lx + 4, ly + 4); }
ctx.stroke();
ctx.font = "700 10.5px " + monoFont();
const text = `${glyph} ${name}`;
const tw = ctx.measureText(text).width;
const issue = agent?.sourceIssues?.length > 0;
const pw = tw + 12 + (issue ? 14 : 0);
ctx.fillStyle = `rgba(4,9,15,${(0.72 * alpha).toFixed(3)})`;
roundRect(ctx, lx, ly - 9, pw, 17, 4);
ctx.fill();
ctx.strokeStyle = rgba(color, 0.6 * alpha);
ctx.stroke();
ctx.fillStyle = rgba(this.ui.selection === t.id ? "#ffffff" : mix(color, "#ffffff", 0.55), alpha);
ctx.textAlign = "left";
ctx.textBaseline = "middle";
ctx.fillText(text, lx + 6, ly);
if (issue) {
const ix = lx + tw + 13, iy = ly;
ctx.fillStyle = rgba(PALETTE.bad, alpha);
ctx.beginPath(); ctx.moveTo(ix, iy - 5); ctx.lineTo(ix + 5.5, iy + 4.5); ctx.lineTo(ix - 5.5, iy + 4.5); ctx.closePath(); ctx.fill();
ctx.fillStyle = `rgba(20,4,4,${alpha.toFixed(3)})`;
ctx.font = "800 8px " + monoFont();
ctx.textAlign = "center";
ctx.fillText("!", ix, iy + 1.2);
}
ctx.textBaseline = "alphabetic";
hit.labelRect = [lx, ly - 9, pw, 17];
}
drawParticles(ctx, anim) {
if (!anim) return;
const want = Math.round(140 * this.atmo.frost) + Math.round(30 * (1 - this.atmo.neutral) * (1 - this.atmo.frost));
while (this.particles.length < want) {
this.particles.push({ x: Math.random() * this.w, y: Math.random() * this.h, vx: (Math.random() - 0.5) * 8,
vy: 6 + Math.random() * 14, r: 0.6 + Math.random() * 1.6, frost: Math.random() < this.atmo.frost });
}
if (this.particles.length > want) this.particles.length = want;
for (const p of this.particles) {
p.x += p.vx * 0.016 + Math.sin(this.time + p.y * 0.01) * 0.15;
p.y += (p.frost ? p.vy : -p.vy * 0.3) * 0.016;
if (p.y > this.h + 4) { p.y = -4; p.x = Math.random() * this.w; }
if (p.y < -4) { p.y = this.h + 4; p.x = Math.random() * this.w; }
if (p.x < -4) p.x = this.w + 4;
if (p.x > this.w + 4) p.x = -4;
ctx.fillStyle = p.frost ? "rgba(214,234,252,0.55)" : "rgba(110,231,183,0.25)";
ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2); ctx.fill();
}
}
drawOverlay(ctx) {
const { w, h } = this;
const fog = ctx.createLinearGradient(0, 0, 0, h);
const fogBase = this.ui.layer === "xray" ? hexToRgb("#04070b") : shade(this.env.skyTop, 0.55);
const fogColor = mix(fogBase, PALETTE.frostEdge, this.atmo.frost * 0.3);
fog.addColorStop(0, rgba(fogColor, 0.55));
fog.addColorStop(0.3, rgba(fogColor, 0));
fog.addColorStop(0.85, rgba(fogColor, 0));
fog.addColorStop(1, rgba(fogColor, 0.6));
ctx.fillStyle = fog;
ctx.fillRect(0, 0, w, h);
if (!this.scanPattern) {
const pc = document.createElement("canvas");
pc.width = 4; pc.height = 3;
const pctx = pc.getContext("2d");
pctx.fillStyle = "rgba(255,255,255,0.025)";
pctx.fillRect(0, 0, 4, 1);
this.scanPattern = ctx.createPattern(pc, "repeat");
}
ctx.fillStyle = this.scanPattern;
ctx.fillRect(0, 0, w, h);
if (this.atmo.neutral > 0.5 || this.atmo.skew > 0.5) {
ctx.font = "700 12px " + monoFont();
ctx.textAlign = "center";
ctx.fillStyle = "rgba(159,176,195,0.55)";
const text = this.atmo.skew > 0.5 ? "CLOCK SKEW · SNAPSHOT DATED IN THE FUTURE · FRESHNESS UNTRUSTED" : "AWAITING LIVE READ · NO AGENT SNAPSHOT YET";
const ins = this.ui.insets;
ctx.fillText(text, ins.left + (w - ins.left - ins.right) / 2, h - ins.bottom - 14);
}
}
pick(x, y) {
for (let i = this.hits.length - 1; i >= 0; i--) {
const h = this.hits[i];
if (h.labelRect && x >= h.labelRect[0] && x <= h.labelRect[0] + h.labelRect[2] && y >= h.labelRect[1] && y <= h.labelRect[1] + h.labelRect[3]) return { type: "tower", id: h.id };
}
const sorted = [...this.hits].sort((a, b) => b.depth - a.depth);
for (const h of sorted) if (pointInPoly(x, y, h.poly)) return { type: "tower", id: h.id };
for (const s of this.sourceHits) if (s.poly && pointInPoly(x, y, s.poly)) return { type: "source", id: s.kind };
return null;
}
local(e) {
const r = this.canvas.getBoundingClientRect();
return [e.clientX - r.left, e.clientY - r.top];
}
onPointerDown(e) {
this.canvas.setPointerCapture?.(e.pointerId);
const [x, y] = this.local(e);
this.pointers.set(e.pointerId, { x, y });
if (this.pointers.size === 1) {
this.drag = { x0: x, y0: y, panX: this.cam.targetPanX, panY: this.cam.targetPanY, moved: false };
} else if (this.pointers.size === 2) {
const [a, b] = [...this.pointers.values()];
this.pinch = { d0: Math.hypot(a.x - b.x, a.y - b.y), z0: this.cam.targetZoom, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
this.drag = null;
}
}
onPointerMove(e) {
const [x, y] = this.local(e);
if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, { x, y });
if (this.pinch && this.pointers.size === 2) {
const [a, b] = [...this.pointers.values()];
const d = Math.hypot(a.x - b.x, a.y - b.y);
const target = this.pinch.z0 * (d / Math.max(1, this.pinch.d0));
this.zoomBy(target / this.cam.targetZoom, this.pinch.cx, this.pinch.cy);
return;
}
if (this.drag) {
const dx = x - this.drag.x0, dy = y - this.drag.y0;
if (!this.drag.moved && Math.hypot(dx, dy) > 5) {
this.drag.moved = true;
this.canvas.classList.add("is-dragging");
}
if (this.drag.moved) {
this.cam.targetPanX = this.drag.panX + dx;
this.cam.targetPanY = this.drag.panY + dy;
this.cam.panX = this.cam.targetPanX;
this.cam.panY = this.cam.targetPanY;
this.invalidate();
return;
}
}
if (e.pointerType === "mouse") {
this.parallax.tx = (x / this.w - 0.5) * 2;
this.parallax.ty = (y / this.h - 0.5) * 2;
const hit = this.pick(x, y);
const id = hit?.type === "tower" ? hit.id : null;
this.canvas.classList.toggle("is-hovering", Boolean(hit));
this.cb.onHover?.(id, hit ? { x, y, source: hit.type === "source" ? hit.id : null } : null);
this.invalidate();
}
}
onPointerUp(e) {
const [x, y] = this.local(e);
const wasDrag = this.drag?.moved;
this.pointers.delete(e.pointerId);
if (this.pointers.size < 2) this.pinch = null;
this.canvas.classList.remove("is-dragging");
if (this.drag && !wasDrag && e.type === "pointerup") {
const hit = this.pick(x, y);
if (hit?.type === "tower") this.cb.onSelect?.(hit.id, { open: true });
else if (hit?.type === "source") this.cb.onSourceClick?.(hit.id, { x, y });
else this.cb.onSelect?.(null, { open: false });
}
this.drag = null;
}
onPointerLeave() {
this.parallax.tx = this.parallax.ty = 0;
this.cb.onHover?.(null, null);
this.canvas.classList.remove("is-hovering");
this.invalidate();
}
onWheel(e) {
e.preventDefault();
const [x, y] = this.local(e);
const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
this.zoomBy(f, x, y);
}
onKey(e) {
const sel = this.ui.selection;
const grid = [...ROW_ORDER.map((r) => [...r]), []];
grid[0].push("legal");
grid[1].push("compliance");
const find = (id) => {
for (let r = 0; r < 2; r++) { const c = grid[r].indexOf(id); if (c >= 0) return [r, c]; }
return null;
};
let pos = sel ? find(sel) : null;
const go = (r, c) => {
r = Math.max(0, Math.min(1, r));
c = Math.max(0, Math.min(grid[r].length - 1, c));
const id = grid[r][c];
this.cb.onSelect?.(id, { open: false, keyboard: true });
this.focusTower(id);
e.preventDefault();
};
switch (e.key) {
case "ArrowRight": pos ? go(pos[0], pos[1] + 1) : go(0, 0); break;
case "ArrowLeft": pos ? go(pos[0], pos[1] - 1) : go(0, 0); break;
case "ArrowDown": pos ? go(pos[0] + 1, pos[1]) : go(0, 0); break;
case "ArrowUp": pos ? go(pos[0] - 1, pos[1]) : go(0, 0); break;
case "Enter":
case " ":
if (sel) { this.cb.onActivate?.(sel); e.preventDefault(); }
break;
case "+": case "=": this.zoomBy(1.15); e.preventDefault(); break;
case "-": case "_": this.zoomBy(1 / 1.15); e.preventDefault(); break;
case "0": this.resetCamera(); e.preventDefault(); break;
default: break;
}
}
}
function pointInPoly(x, y, poly) {
let inside = false;
for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
const [xi, yi] = poly[i], [xj, yj] = poly[j];
if (((yi > y) !== (yj > y)) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
}
return inside;
}
function roundRect(ctx, x, y, w, h, r) {
ctx.beginPath();
ctx.moveTo(x + r, y);
ctx.arcTo(x + w, y, x + w, y + h, r);
ctx.arcTo(x + w, y + h, x, y + h, r);
ctx.arcTo(x, y + h, x, y, r);
ctx.arcTo(x, y, x + w, y, r);
ctx.closePath();
}
function nodeName(id) {
if (isSourceNode(id)) return SOURCE_TITLES[id.slice(4)] ?? id;
return ROSTER.find((r) => r.id === id)?.name ?? id;
}
let monoCache = null;
function monoFont() {
if (!monoCache) monoCache = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || "monospace";
return monoCache;
}
