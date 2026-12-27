export const DEFAULT_SEED = 3917;
export function mulberry32(seed) {
let a = seed >>> 0;
return () => {
a = (a + 0x6d2b79f5) >>> 0;
let t = a;
t = Math.imul(t ^ (t >>> 15), t | 1);
t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
}
export const rectsOverlap = (a, b, pad = 0) =>
a.x0 < b.x1 + pad && a.x1 > b.x0 - pad && a.y0 < b.y1 + pad && a.y1 > b.y0 - pad;
const rectOf = (o) => ({ x0: o.x, y0: o.y, x1: o.x + o.w, y1: o.y + o.d });
function distToRect(x, y, r) {
const dx = Math.max(r.x0 - x, 0, x - r.x1);
const dy = Math.max(r.y0 - y, 0, y - r.y1);
return Math.hypot(dx, dy);
}
export function generateCity({ district, boulevard, reserved = [], frontAxis = "y", seed = DEFAULT_SEED, margin = 13, block = 4.6, road = 0.55 }) {
const rnd = mulberry32(seed);
const city = { x0: district.x0 - margin, y0: district.y0 - margin, x1: district.x1 + margin, y1: district.y1 + margin * 0.75 };
const along = boulevard.x1 - boulevard.x0 >= boulevard.y1 - boulevard.y0 ? "x" : "y";
const bvd = along === "x"
? { x0: city.x0, x1: city.x1, y0: boulevard.y0, y1: boulevard.y1 }
: { x0: boulevard.x0, x1: boulevard.x1, y0: city.y0, y1: city.y1 };
const backAxis = frontAxis;
const water = backAxis === "y"
? { x0: city.x0 - 4, x1: city.x1 + 4, y0: city.y0 - 5, y1: city.y0 + 1.2 }
: { x0: city.x0 - 5, x1: city.x0 + 1.2, y0: city.y0 - 4, y1: city.y1 + 4 };
const landStart = { x: backAxis === "x" ? water.x1 + 0.6 : city.x0, y: backAxis === "y" ? water.y1 + 0.6 : city.y0 };
const roads = [{ ...bvd, kind: "boulevard" }];
const mid = along === "x" ? (bvd.y0 + bvd.y1) / 2 : (bvd.x0 + bvd.x1) / 2;
const crossLines = [], parallelLines = [];
for (let v = mid + block; v < (along === "x" ? city.y1 : city.x1); v += block) parallelLines.push(v);
for (let v = mid - block; v > (along === "x" ? landStart.y : landStart.x); v -= block) parallelLines.push(v);
const startCross = along === "x" ? city.x0 : city.y0, endCross = along === "x" ? city.x1 : city.y1;
for (let v = startCross + block * 0.5; v < endCross; v += block) crossLines.push(v);
for (const v of parallelLines) roads.push(along === "x"
? { x0: city.x0, x1: city.x1, y0: v - road / 2, y1: v + road / 2, kind: "street" }
: { x0: v - road / 2, x1: v + road / 2, y0: city.y0, y1: city.y1, kind: "street" });
for (const v of crossLines) roads.push(along === "x"
? { x0: v - road / 2, x1: v + road / 2, y0: landStart.y, y1: city.y1, kind: "street" }
: { x0: landStart.x, x1: city.x1, y0: v - road / 2, y1: v + road / 2, kind: "street" });
const aLines = [...parallelLines, along === "x" ? bvd.y0 : bvd.x0, along === "x" ? bvd.y1 : bvd.x1].sort((a, b) => a - b);
const aEdges = [along === "x" ? landStart.y : landStart.x, ...aLines, along === "x" ? city.y1 : city.x1];
const cEdges = [startCross, ...crossLines, endCross];
const blocks = [];
for (let i = 0; i < aEdges.length - 1; i++) {
let a0 = aEdges[i] + road / 2, a1 = aEdges[i + 1] - road / 2;
if (a1 - a0 < 1.2) continue;
for (let j = 0; j < cEdges.length - 1; j++) {
const c0 = cEdges[j] + road / 2, c1 = cEdges[j + 1] - road / 2;
if (c1 - c0 < 1.2) continue;
const r = along === "x" ? { x0: c0, x1: c1, y0: a0, y1: a1 } : { x0: a0, x1: a1, y0: c0, y1: c1 };
if (rectsOverlap(r, bvd)) continue;
blocks.push(r);
}
}
const forbidden = [district, bvd, water, ...reserved];
const parks = [];
const buildings = [];
const frontEdge = frontAxis === "y" ? district.y1 : district.x1;
for (const b of blocks) {
const touchesDistrict = rectsOverlap(b, district, 0.4);
if (!touchesDistrict && rnd() < 0.09) { parks.push({ ...b }); continue; }
const lots = 3;
const lw = (b.x1 - b.x0) / lots, ld = (b.y1 - b.y0) / lots;
for (let i = 0; i < lots; i++) {
for (let j = 0; j < lots; j++) {
const fill = 0.62 + rnd() * 0.3;
const w = lw * fill, d = ld * fill;
const x = b.x0 + i * lw + (lw - w) * rnd(), y = b.y0 + j * ld + (ld - d) * rnd();
const r = { x0: x, y0: y, x1: x + w, y1: y + d };
const roll = rnd();
if (forbidden.some((f) => rectsOverlap(r, f, 0.45))) continue;
if (roll < 0.12) continue;
const cx = x + w / 2, cy = y + d / 2;
const dist = distToRect(cx, cy, district);
const inFront = (frontAxis === "y" ? cy : cx) > frontEdge;
let district_ = dist < 3.2 ? "downtown" : dist < 8.5 ? "midtown" : "residential";
if (inFront && district_ !== "residential") district_ = dist < 4 ? "midtown" : "residential";
const range = { downtown: [1.7, 3.1], midtown: [0.85, 1.8], residential: [0.28, 0.75] }[district_];
let h = range[0] + (range[1] - range[0]) * rnd() ** 1.3;
if (inFront) h = Math.min(h, 0.9);
buildings.push({ id: buildings.length, x, y, w, d, h, district: district_ });
}
}
}
return { seed, bounds: city, water, roads, parks, buildings };
}
export function districtCounts(layout) {
const out = { downtown: 0, midtown: 0, residential: 0 };
for (const b of layout.buildings) out[b.district]++;
return out;
}
export { rectOf };
