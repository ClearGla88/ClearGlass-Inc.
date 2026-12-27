export const DEFAULTS = Object.freeze({ baseMs: 1000, capMs: 30_000, staleAfterMs: 30_000, reconnectAfterMs: 60_000, maxAttempts: 8 });
export function backoffDelay(attempt, rnd = Math.random, { baseMs, capMs } = DEFAULTS) {
const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
return Math.floor(rnd() * ceiling);
}
export function initialConnection() {
return { state: "idle", attempt: 0, lastMessageAt: null, since: null, reason: null };
}
export function transition(c, ev, { rnd = Math.random, opts = DEFAULTS } = {}) {
const o = { ...DEFAULTS, ...opts };
const at = (state, extra = {}) => ({ ...c, state, since: ev.now, ...extra });
const retry = (reason) => {
if (c.attempt >= o.maxAttempts) return { c: at("offline", { reason: "gave up after " + c.attempt + " attempts" }), effects: [{ type: "close" }] };
const delay = backoffDelay(c.attempt, rnd, o);
return { c: at("reconnecting", { attempt: c.attempt + 1, reason }), effects: [{ type: "close" }, { type: "schedule", delay }] };
};
switch (ev.type) {
case "start":
if (c.state !== "idle" && c.state !== "offline") return { c, effects: [] };
return { c: at("connecting", { reason: null }), effects: [{ type: "connect" }] };
case "open":
return { c: at("live", { attempt: 0, lastMessageAt: ev.now, reason: null }), effects: [] };
case "message":
if (c.state === "paused" || c.state === "offline" || c.state === "idle") return { c, effects: [] };
return { c: { ...c, state: "live", lastMessageAt: ev.now, since: c.state === "live" ? c.since : ev.now }, effects: [] };
case "tick": {
if (c.lastMessageAt === null) return { c, effects: [] };
const quiet = ev.now - c.lastMessageAt;
if (c.state === "live" && quiet > o.staleAfterMs) return { c: at("stale", { reason: `no events for ${Math.round(quiet / 1000)} s` }), effects: [] };
if (c.state === "stale" && quiet > o.reconnectAfterMs) return retry("stream went quiet");
return { c, effects: [] };
}
case "error":
if (c.state === "paused" || c.state === "offline" || c.state === "idle" || c.state === "blocked") return { c, effects: [] };
if (ev.reason === "auth_expired" || ev.reason === "permission_denied") return { c: at("blocked", { reason: ev.reason }), effects: [{ type: "close" }] };
return retry(ev.reason ?? "connection error");
case "gap":
return { c, effects: [{ type: "resync" }] };
case "fire":
if (c.state !== "reconnecting") return { c, effects: [] };
return { c: at("connecting"), effects: [{ type: "connect" }] };
case "offline":
return { c: at("offline", { reason: "browser is offline" }), effects: [{ type: "close" }] };
case "online":
case "retry":
if (c.state !== "offline" && !(c.state === "blocked" && ev.type === "retry")) return { c, effects: [] };
return { c: at("connecting", { attempt: 0, reason: null }), effects: [{ type: "connect" }] };
case "hidden":
if (c.state === "idle" || c.state === "offline" || c.state === "blocked") return { c, effects: [] };
return { c: at("paused", { reason: "tab hidden" }), effects: [{ type: "close" }] };
case "visible":
if (c.state !== "paused") return { c, effects: [] };
return { c: at("connecting", { attempt: 0, reason: null }), effects: [{ type: "connect" }] };
case "stop":
return { c: at("idle", { reason: null }), effects: [{ type: "close" }] };
default:
return { c, effects: [] };
}
}
