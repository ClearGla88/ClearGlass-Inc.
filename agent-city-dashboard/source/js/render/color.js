const cache = new Map();
export function hexToRgb(hex) {
let v = cache.get(hex);
if (v) return v;
const h = hex.replace("#", "");
const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
v = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
cache.set(hex, v);
return v;
}
export function mix(a, b, t) {
const A = typeof a === "string" ? hexToRgb(a) : a;
const B = typeof b === "string" ? hexToRgb(b) : b;
const k = Math.max(0, Math.min(1, t));
return [A[0] + (B[0] - A[0]) * k, A[1] + (B[1] - A[1]) * k, A[2] + (B[2] - A[2]) * k];
}
export function rgba(c, alpha = 1) {
const C = typeof c === "string" ? hexToRgb(c) : c;
return `rgba(${C[0] | 0},${C[1] | 0},${C[2] | 0},${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;
}
export function desaturate(c, t) {
const C = typeof c === "string" ? hexToRgb(c) : c;
const g = C[0] * 0.3 + C[1] * 0.59 + C[2] * 0.11;
return mix(C, [g, g, g], t);
}
export function shade(c, f) {
const C = typeof c === "string" ? hexToRgb(c) : c;
return [C[0] * f, C[1] * f, C[2] * f];
}
export const PALETTE = Object.freeze({
obsidian: "#04070b",
verdict: { green: "#34d399", red: "#f87171", amber: "#f59e0b", grey: "#a3b5c7", unknown: "#7f8ea3" },
freshness: { live: "#34d399", aging: "#facc15", stale: "#8fb8d8", not_read: "#7f8ea3", untrusted: "#fb923c" },
frost: "#8fb8d8",
frostEdge: "#4a6b82",
cyan: "#22d3ee",
emerald: "#10b981",
amber: "#f59e0b",
blueprint: "#5fb4ff",
warm: "#f8c471",
ink: "#e6edf5",
inkDim: "#9fb0c3",
bad: "#f87171",
});
