import { mulberry32 } from "../core/cityLayout.js";
const STATUSES = ["healthy", "healthy", "healthy", "degraded", "down"];
export function mockTransport({ ids, seed = 7, intervalMs = 1000, faults = {}, now = () => Date.now(), timers = globalThis } = {}) {
const rnd = mulberry32(seed);
const f = { duplicateRate: 0, reorderRate: 0, dropRate: 0, badRate: 0, skewMs: 0, burst: null, disconnectEveryMs: 0, snapshotFailRate: 0, ...faults };
const serverNow = () => new Date(now() + f.skewMs).toISOString();
let seq = 0;
const state = new Map(ids.map((id) => [id, { status: "healthy", heartbeatAt: serverNow() }]));
const stats = { sent: 0, duplicated: 0, reordered: 0, dropped: 0, bad: 0, disconnects: 0 };
const envFor = (id) => ({ v: 1, seq, id, ts: serverNow(), kind: "agent", data: { ...state.get(id) } });
const step = () => {
const id = ids[Math.floor(rnd() * ids.length)];
const s = state.get(id);
if (rnd() < 0.15) s.status = STATUSES[Math.floor(rnd() * STATUSES.length)];
s.heartbeatAt = serverNow();
seq += 1;
return envFor(id);
};
return {
name: "mock",
origin: "mock",
simulated: true,
stats,
async fetchSnapshot() {
if (rnd() < f.snapshotFailRate) throw new Error("snapshot HTTP 503 (injected)");
return { v: 1, seq, ts: serverNow(), entities: ids.map((id) => envFor(id)) };
},
open({ onOpen, onEvent, onError }) {
let held = null;
let closed = false;
const emit = (env) => {
if (closed) return;
if (rnd() < f.dropRate) { stats.dropped += 1; return; }
if (rnd() < f.badRate) {
stats.bad += 1;
onEvent(rnd() < 0.5 ? "{not json" : JSON.stringify({ ...env, data: { status: "on fire" } }));
return;
}
const text = JSON.stringify(env);
if (held === null && rnd() < f.reorderRate) { held = text; stats.reordered += 1; return; }
onEvent(text);
stats.sent += 1;
if (held !== null) { onEvent(held); held = null; }
if (rnd() < f.duplicateRate) { onEvent(text); stats.duplicated += 1; }
};
const tick = timers.setInterval(() => emit(step()), intervalMs);
const burst = f.burst ? timers.setInterval(() => { for (let i = 0; i < f.burst.size; i++) emit(step()); }, f.burst.everyMs) : null;
const cut = f.disconnectEveryMs ? timers.setInterval(() => { stats.disconnects += 1; onError("server closed the stream (injected)"); }, f.disconnectEveryMs) : null;
timers.setTimeout(() => { if (!closed) onOpen(); }, 0);
return {
close() {
closed = true;
timers.clearInterval(tick);
if (burst) timers.clearInterval(burst);
if (cut) timers.clearInterval(cut);
},
};
},
_step: step,
};
}
