import { parseTime } from "../core/freshness.js";
export const AGENT_STATUS = Object.freeze(["healthy", "degraded", "down", "unknown"]);
export const ADAPTER_STATE = Object.freeze(["connected", "not_configured", "auth_expired", "error"]);
const KINDS = ["agent", "source", "filter"];
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isTs = (v) => typeof v === "string" && parseTime(v) !== null;
const isNonNegInt = (v) => Number.isSafeInteger(v) && v >= 0;
const isNonNeg = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
function fail(error) { return { ok: false, error }; }
function agentData(d) {
if (!AGENT_STATUS.includes(d.status)) return fail("agent.status");
if (d.heartbeatAt !== null && !isTs(d.heartbeatAt)) return fail("agent.heartbeatAt");
const out = { status: d.status, heartbeatAt: d.heartbeatAt };
if ("latencyP95Ms" in d) { if (!isNonNeg(d.latencyP95Ms)) return fail("agent.latencyP95Ms"); out.latencyP95Ms = d.latencyP95Ms; }
if ("queueDepth" in d) { if (!isNonNegInt(d.queueDepth)) return fail("agent.queueDepth"); out.queueDepth = d.queueDepth; }
if ("errorRate" in d) { if (!isNonNeg(d.errorRate) || d.errorRate > 1) return fail("agent.errorRate"); out.errorRate = d.errorRate; }
return { ok: true, data: out };
}
function sourceData(d) {
if (!ADAPTER_STATE.includes(d.adapter)) return fail("source.adapter");
if (d.lastSyncAt !== null && !isTs(d.lastSyncAt)) return fail("source.lastSyncAt");
const out = { adapter: d.adapter, lastSyncAt: d.lastSyncAt };
if ("errorCode" in d) {
if (typeof d.errorCode !== "string" || !/^[\w.:-]{1,64}$/.test(d.errorCode)) return fail("source.errorCode");
out.errorCode = d.errorCode;
}
return { ok: true, data: out };
}
function filterData(d) {
return isNonNegInt(d.count) ? { ok: true, data: { count: d.count } } : fail("filter.count");
}
export function validateEnvelope(raw) {
if (!isObj(raw)) return fail("not an object");
if (raw.v !== 1) return fail("v");
if (!isNonNegInt(raw.seq)) return fail("seq");
if (typeof raw.id !== "string" || !/^[a-z0-9][\w:.-]{0,127}$/i.test(raw.id)) return fail("id");
if (!isTs(raw.ts)) return fail("ts");
if (!KINDS.includes(raw.kind)) return fail("kind");
if (!isObj(raw.data)) return fail("data");
const r = raw.kind === "agent" ? agentData(raw.data) : raw.kind === "source" ? sourceData(raw.data) : filterData(raw.data);
if (!r.ok) return r;
return { ok: true, env: { v: 1, seq: raw.seq, id: raw.id, ts: raw.ts, kind: raw.kind, data: r.data } };
}
export function validateSnapshot(raw) {
if (!isObj(raw) || raw.v !== 1 || !isNonNegInt(raw.seq) || !isTs(raw.ts) || !Array.isArray(raw.entities)) return fail("snapshot frame");
const entities = [], rejected = [];
for (const e of raw.entities) {
const r = validateEnvelope(e);
if (r.ok && r.env.seq <= raw.seq) entities.push(r.env); else rejected.push(r.ok ? "entity seq after snapshot" : r.error);
}
return { ok: true, snapshot: { v: 1, seq: raw.seq, ts: raw.ts, entities }, rejected };
}
export function parseEventData(text) {
let raw;
try { raw = JSON.parse(text); } catch { return fail("json"); }
return validateEnvelope(raw);
}
export class Sequencer {
constructor() { this.last = null; }
reset(snapshotSeq) { this.last = snapshotSeq; }
check(seq) {
if (this.last === null) return "no_snapshot";
if (seq === this.last) return "duplicate";
if (seq < this.last) return "old";
if (seq > this.last + 1) return "gap";
this.last = seq;
return "apply";
}
}
