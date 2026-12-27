import { SOURCE_KINDS } from "../core/roster.js";
import { validateEnvelope } from "./envelope.js";
export function sourceEnvelope(kind, s, seq, nowIso) {
let data;
if (!s?.configured) data = { adapter: "not_configured", lastSyncAt: null };
else if (s.status === "read_ok") data = { adapter: "connected", lastSyncAt: s.reading?.as_of ?? null };
else if (s.status === "failed") {
const text = String(s.error ?? "");
const code = /\bauth_expired\b/.test(text) ? "auth_expired" : (text.match(/\b[a-z]+(?:_[a-z]+)+\b/)?.[0] ?? "read_failed");
data = { adapter: code === "auth_expired" ? "auth_expired" : "error", lastSyncAt: s.last_good?.as_of ?? null, errorCode: code.slice(0, 64) };
} else return null;
const r = validateEnvelope({ v: 1, seq, id: `source:${kind}`, ts: nowIso, kind: "source", data });
return r.ok ? r.env : null;
}
export function bridgeConnectorSources(appStore, entityStore, { now = () => Date.now() } = {}) {
let seq = 0;
const last = {};
const sync = (state) => {
for (const kind of SOURCE_KINDS) {
const s = state.sources[kind];
const key = `${s.configured}|${s.status}|${s.reading?.as_of ?? ""}|${s.error ?? ""}`;
if (key === last[kind]) continue;
const env = sourceEnvelope(kind, s, seq + 1, new Date(now()).toISOString());
if (!env) continue;
last[kind] = key;
seq += 1;
entityStore.put(env, { origin: "connector", receivedAt: now() });
}
};
sync(appStore.getState());
return appStore.subscribe(sync);
}
