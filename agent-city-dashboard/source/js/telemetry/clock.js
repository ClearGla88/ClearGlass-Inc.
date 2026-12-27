import { parseTime } from "../core/freshness.js";
export const DEFAULT_STALE_MS = 30_000;
export class SkewClock {
constructor({ window = 20, maxSkewMs = 24 * 3600_000 } = {}) {
this.samples = [];
this.window = window;
this.maxSkewMs = maxSkewMs;
}
observe(serverTs, localMs) {
const t = parseTime(serverTs);
if (t === null || !Number.isFinite(localMs)) return;
const off = t - localMs;
if (Math.abs(off) > this.maxSkewMs) return;
this.samples.push(off);
if (this.samples.length > this.window) this.samples.shift();
}
get offsetMs() {
return this.samples.length ? Math.max(...this.samples) : 0;
}
serverNow(localMs = Date.now()) {
return localMs + this.offsetMs;
}
}
export function thresholdFor(id, thresholds = {}) {
if (Number.isFinite(thresholds[id])) return thresholds[id];
const prefix = String(id).split(":")[0] + ":";
if (Number.isFinite(thresholds[prefix])) return thresholds[prefix];
return Number.isFinite(thresholds.default) ? thresholds.default : DEFAULT_STALE_MS;
}
export function entityFreshness(env, serverNowMs, thresholds) {
const at = env.kind === "agent" ? env.data.heartbeatAt : env.kind === "source" ? env.data.lastSyncAt : env.ts;
const t = at === null ? null : parseTime(at);
if (t === null) return { state: "never", ageMs: null };
const ageMs = serverNowMs - t;
if (ageMs < -60_000) return { state: "future", ageMs };
return { state: ageMs > thresholdFor(env.id, thresholds) ? "stale" : "fresh", ageMs: Math.max(0, ageMs) };
}
