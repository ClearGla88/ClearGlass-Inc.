import { validateSnapshot, parseEventData, Sequencer } from "./envelope.js";
import { initialConnection, transition, DEFAULTS } from "./connection.js";
import { SkewClock } from "./clock.js";
export class TelemetryClient {
constructor({ transport, store, now = () => Date.now(), rnd = Math.random, timers = globalThis, opts = {}, onChange = () => {} }) {
this.t = transport;
this.store = store;
this.now = now;
this.rnd = rnd;
this.timers = timers;
this.opts = { ...DEFAULTS, ...opts };
this.onChange = onChange;
this.conn = initialConnection();
this.seq = new Sequencer();
this.clock = new SkewClock();
this.handle = null;
this.retryTimer = null;
this.tickTimer = null;
this.gen = 0;
this.metrics = { reconnects: 0, resyncs: 0, applied: 0, duplicates: 0, old: 0, gaps: 0, invalid: 0, lagMs: [] };
}
dispatch(ev) {
const before = this.conn.state;
const { c, effects } = transition(this.conn, { now: this.now(), ...ev }, { rnd: this.rnd, opts: this.opts });
this.conn = c;
for (const e of effects) this.run(e);
if (c.state !== before) this.onChange(this.status());
}
run(e) {
if (e.type === "close") this.closeHandle();
else if (e.type === "schedule") {
this.metrics.reconnects += 1;
this.timers.clearTimeout(this.retryTimer);
this.retryTimer = this.timers.setTimeout(() => this.dispatch({ type: "fire" }), e.delay);
} else if (e.type === "connect") this.connect();
else if (e.type === "resync") this.connect(true);
}
start() {
this.tickTimer = this.timers.setInterval(() => this.dispatch({ type: "tick" }), 1000);
this.dispatch({ type: "start" });
}
stop() {
this.timers.clearInterval(this.tickTimer);
this.timers.clearTimeout(this.retryTimer);
this.dispatch({ type: "stop" });
}
closeHandle() {
this.gen += 1;
try { this.handle?.close(); } catch {   }
this.handle = null;
}
async connect(resync = false) {
this.closeHandle();
const gen = this.gen;
if (resync) this.metrics.resyncs += 1;
try {
const raw = await this.t.fetchSnapshot();
if (gen !== this.gen) return;
const r = validateSnapshot(raw);
if (!r.ok) throw new Error("bad snapshot");
this.metrics.invalid += r.rejected.length;
const at = this.now();
this.clock.observe(r.snapshot.ts, at);
this.seq.reset(r.snapshot.seq);
this.store.replaceOrigin(this.t.origin, r.snapshot.entities, at);
this.handle = this.t.open({
lastSeq: r.snapshot.seq,
onOpen: () => { if (gen === this.gen) this.dispatch({ type: "open" }); },
onEvent: (text) => { if (gen === this.gen) this.receive(text); },
onError: (reason) => { if (gen === this.gen) this.dispatch({ type: "error", reason }); },
onResync: () => { if (gen === this.gen) this.connect(true); },
});
} catch (err) {
if (gen === this.gen) this.dispatch({ type: "error", reason: err?.message ? String(err.message).slice(0, 80) : "snapshot failed" });
}
}
receive(text) {
const at = this.now();
const r = parseEventData(text);
if (!r.ok) { this.metrics.invalid += 1; return; }
const verdict = this.seq.check(r.env.seq);
if (verdict === "duplicate") { this.metrics.duplicates += 1; return; }
if (verdict === "old") { this.metrics.old += 1; return; }
if (verdict === "gap" || verdict === "no_snapshot") { this.metrics.gaps += 1; this.dispatch({ type: "gap" }); return; }
this.clock.observe(r.env.ts, at);
const lag = this.clock.serverNow(at) - Date.parse(r.env.ts);
if (Number.isFinite(lag)) { this.metrics.lagMs.push(Math.max(0, lag)); if (this.metrics.lagMs.length > 500) this.metrics.lagMs.shift(); }
this.store.put(r.env, { origin: this.t.origin, receivedAt: at });
this.metrics.applied += 1;
this.dispatch({ type: "message" });
}
status() {
const lag = [...this.metrics.lagMs].sort((a, b) => a - b);
const p95 = lag.length ? lag[Math.min(lag.length - 1, Math.floor(lag.length * 0.95))] : null;
return { state: this.conn.state, reason: this.conn.reason, attempt: this.conn.attempt, transport: this.t.name,
origin: this.t.origin, skewMs: this.clock.offsetMs, lagP95Ms: p95,
metrics: { ...this.metrics, lagMs: undefined, dropped: this.metrics.duplicates + this.metrics.old + this.metrics.invalid } };
}
}
export function sseTransport({ streamUrl, snapshotUrl, fetchImpl = globalThis.fetch, ES = globalThis.EventSource }) {
return {
name: "sse",
origin: "stream",
async fetchSnapshot() {
const res = await fetchImpl(snapshotUrl, { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } });
if (res.status === 401 || res.status === 403) throw new Error(res.status === 401 ? "auth_expired" : "permission_denied");
if (!res.ok) throw new Error(`snapshot HTTP ${res.status}`);
return res.json();
},
open({ lastSeq, onOpen, onEvent, onError }) {
const u = new URL(streamUrl, globalThis.location?.href);
u.searchParams.set("lastEventId", String(lastSeq));
const es = new ES(u.toString(), { withCredentials: false });
es.onopen = () => onOpen();
es.onmessage = (m) => onEvent(m.data);
es.onerror = () => { es.close(); onError("stream error"); };
return { close: () => es.close() };
},
};
}
export function pollingTransport({ snapshotUrl, intervalMs = 15_000, fetchImpl = globalThis.fetch, timers = globalThis }) {
const t = sseTransport({ snapshotUrl, streamUrl: snapshotUrl, fetchImpl });
return {
name: "poll",
origin: "stream",
fetchSnapshot: t.fetchSnapshot,
open({ onOpen, onResync }) {
onOpen();
const id = timers.setInterval(() => onResync(), intervalMs);
return { close: () => timers.clearInterval(id) };
},
};
}
