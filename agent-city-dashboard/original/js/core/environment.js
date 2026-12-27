import { PALETTE } from "../render/color.js";
export const READABILITY_FLOOR = 3;
export const DEFAULT_DAY_SECONDS = 240;
export const CITY_TIME_ZONE = "America/Toronto";
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const smooth = (e0, e1, x) => { const t = clamp01((x - e0) / (e1 - e0)); return t * t * (3 - 2 * t); };
const wrapHour = (h) => ((h % 24) + 24) % 24;
function hexRgb(hex) {
const n = parseInt(hex.replace("#", ""), 16);
return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const lerp = (a, b, t) => a + (b - a) * t;
const mixRgb = (A, B, t) => [lerp(A[0], B[0], t), lerp(A[1], B[1], t), lerp(A[2], B[2], t)];
export function luminance([r, g, b]) {
const ch = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}
export function contrast(a, b) {
const la = luminance(a), lb = luminance(b);
return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
export const STATUS_COLOURS = Object.freeze([
...Object.values(PALETTE.verdict), ...Object.values(PALETTE.freshness),
].map(hexRgb));
export function enforceFloor(bg, floor = READABILITY_FLOOR) {
let c = bg.slice();
for (let i = 0; i < 40; i++) {
if (STATUS_COLOURS.every((s) => contrast(s, c) >= floor)) return c;
c = c.map((v) => v * 0.9);
}
return c;
}
const SKY = [
[0, "#03060c", "#081321"],
[4.5, "#04080f", "#0c1a2c"],
[5.6, "#1a2140", "#7a4a52"],
[6.6, "#2a4a74", "#c98a5e"],
[8, "#2f5c8c", "#6e9cc4"],
[16.5, "#2f5c8c", "#6e9cc4"],
[17.8, "#2a3f6a", "#d07a4e"],
[18.8, "#141a36", "#5a3448"],
[20, "#05090f", "#0b1726"],
[24, "#03060c", "#081321"],
].map(([h, t, z]) => [h, hexRgb(t), hexRgb(z)]);
function skyAt(hour) {
for (let i = 0; i < SKY.length - 1; i++) {
const [h0, t0, z0] = SKY[i], [h1, t1, z1] = SKY[i + 1];
if (hour >= h0 && hour <= h1) {
const k = smooth(0, 1, (hour - h0) / (h1 - h0));
return { top: mixRgb(t0, t1, k), horizon: mixRgb(z0, z1, k) };
}
}
return { top: SKY[0][1], horizon: SKY[0][2] };
}
export function sunPosition(hour) {
const h = wrapHour(hour);
const elevation = 62 * Math.sin(((h - 6) / 12) * Math.PI);
const azimuth = (((90 + ((h - 6) / 12) * 180) % 360) + 360) % 360;
return { elevation, azimuth };
}
export function lightingAt(hour) {
const h = wrapHour(hour);
const sun = sunPosition(h);
const daylight = smooth(-6, 10, sun.elevation);
const night = 1 - daylight;
const sky = skyAt(h);
const top = enforceFloor(sky.top);
const horizon = enforceFloor(sky.horizon);
const ground = enforceFloor(mixRgb(hexRgb("#04070b"), hexRgb("#1a2838"), daylight));
const moonElevation = 55 * Math.sin(((wrapHour(h + 12) - 6) / 12) * Math.PI);
const windowShare = 0.08 + 0.62 * smooth(0.15, 0.85, night);
const phase = sun.elevation > 10 ? "day" : sun.elevation > -6 ? (h < 12 ? "dawn" : "dusk") : "night";
return {
hour: h,
phase,
sunElevation: sun.elevation,
sunAzimuth: sun.azimuth,
daylight,
skyTop: top,
skyHorizon: horizon,
ground,
moonVisibility: clamp01(moonElevation / 20) * night,
starVisibility: smooth(0.55, 0.95, night),
fog: 0.12 + 0.22 * smooth(4.5, 6.5, h) * (1 - smooth(8, 10, h)) + 0.08 * night,
windowShare,
lampIntensity: smooth(0.35, 0.75, night),
neonIntensity: 0.25 + 0.75 * smooth(0.3, 0.8, night),
};
}
export function windowThreshold(buildingIndex, windowIndex) {
let x = Math.imul(buildingIndex + 0x9e3779b9, 0x85ebca6b) ^ Math.imul(windowIndex + 0x632be5ab, 0xc2b2ae35);
x ^= x >>> 15; x = Math.imul(x, 0x2c1b3c6d); x ^= x >>> 12;
return (x >>> 0) / 4294967295;
}
export function windowLit(buildingIndex, windowIndex, share) {
return windowThreshold(buildingIndex, windowIndex) < share;
}
export function localHour(date = new Date(), timeZone = CITY_TIME_ZONE) {
const parts = new Intl.DateTimeFormat("en-CA", { timeZone, hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23" })
.formatToParts(date);
const get = (t) => Number(parts.find((p) => p.type === t)?.value ?? 0);
return get("hour") + get("minute") / 60 + get("second") / 3600;
}
export class SkyClock {
constructor({ mode = "live", hour = 12, daySeconds = DEFAULT_DAY_SECONDS } = {}) {
this.mode = mode;
this.manualHour = wrapHour(hour);
this.autoHour = wrapHour(hour);
this.daySeconds = daySeconds;
this.paused = false;
}
setMode(mode, now = new Date()) {
if (mode === "auto" && this.mode !== "auto") this.autoHour = this.hour(now);
if (mode === "manual" && this.mode !== "manual") this.manualHour = this.hour(now);
this.mode = mode;
}
setHour(h) { this.manualHour = wrapHour(h); this.mode = "manual"; }
tick(dt, frozen = false) {
if (this.mode === "auto" && !frozen && !this.paused) this.autoHour = wrapHour(this.autoHour + (dt / this.daySeconds) * 24);
}
hour(now = new Date()) {
if (this.mode === "manual") return this.manualHour;
if (this.mode === "auto") return this.autoHour;
return localHour(now);
}
}
export function formatHour(h) {
const m = Math.floor(wrapHour(h) * 60);
return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}
