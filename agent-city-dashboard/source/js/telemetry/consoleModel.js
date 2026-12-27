import { ROSTER, SOURCE_KINDS, SOURCE_TITLES, zoneTitle } from "../core/roster.js";
import { entityFreshness } from "./clock.js";
import { score } from "../ui/paletteModel.js";
export const SEVERITY = Object.freeze({
down: 0, auth_expired: 1, error: 1, stale: 2, degraded: 3, future: 3, not_configured: 4, never: 5, unknown: 5, healthy: 6, connected: 6,
});
const ICON = { down: "✕", auth_expired: "⚿", error: "✕", stale: "◷", degraded: "◆", future: "!", not_configured: "○", never: "·", unknown: "?", healthy: "✓", connected: "✓" };
const TONE = { down: "bad", auth_expired: "bad", error: "bad", stale: "stale", degraded: "warn", future: "warn", not_configured: "idle", never: "idle", unknown: "idle", healthy: "ok", connected: "ok" };
const WORD = { down: "Down", auth_expired: "Sign-in expired", error: "Sync failed", degraded: "Degraded", not_configured: "Not set up", unknown: "Unknown", healthy: "Healthy", connected: "Connected" };
const STATUS_KEYS = new Set(Object.keys(SEVERITY));
const TYPES = new Set(["agent", "source", "filter", "action"]);
export function fmtAge(ms) {
if (!Number.isFinite(ms)) return "";
const s = Math.round(ms / 1000);
if (s < 60) return `${s}s ago`;
if (s < 3600) return `${Math.round(s / 60)}m ago`;
if (s < 172_800) return `${Math.round(s / 3600)}h ago`;
return `${Math.round(s / 86400)}d ago`;
}
export function parseQuery(q) {
const raw = String(q ?? "").trim();
const actions = raw.startsWith(">");
const out = { actions, status: new Set(), type: new Set(), text: "", unknown: [] };
const words = [];
for (const tok of (actions ? raw.slice(1) : raw).split(/\s+/).filter(Boolean)) {
const m = tok.match(/^(status|type|is):(.+)$/i);
if (!m) { words.push(tok); continue; }
const key = m[1].toLowerCase(), vals = m[2].toLowerCase().split(",");
for (const v of vals) {
if ((key === "status" || key === "is") && STATUS_KEYS.has(v)) out.status.add(v);
else if (key === "type" && TYPES.has(v)) out.type.add(v);
else out.unknown.push(tok);
}
}
out.text = words.join(" ").toLowerCase();
return out;
}
export function entityRow({ id, kind, label, meta }, rec, serverNow, thresholds) {
if (!rec) {
return { id, kind, label, meta, statusKey: "never", tone: TONE.never, icon: ICON.never, stateText: "No events yet",
severity: SEVERITY.never, at: null, provenance: null };
}
const { env, origin, receivedAt } = rec;
const fr = entityFreshness(env, serverNow, thresholds);
const base = kind === "agent" ? env.data.status : env.data.adapter;
let key = base, stateText = WORD[base] ?? base;
if (kind === "agent" && fr.state === "never") { key = "never"; stateText = `${WORD[base]} · no heartbeat yet`; }
else if (fr.state === "future") { key = "future"; stateText = `${WORD[base]} · time is in the future`; }
else if (fr.state === "stale" && base !== "not_configured") { key = "stale"; stateText = `Stale · ${fmtAge(fr.ageMs)} · was ${WORD[base]}`; }
else if (fr.ageMs !== null && base !== "not_configured") stateText = `${WORD[base]} · ${fmtAge(fr.ageMs)}`;
if (env.kind === "source" && env.data.errorCode && (base === "error" || base === "auth_expired")) stateText += ` · ${env.data.errorCode}`;
const metrics = [];
if (env.kind === "agent") {
if ("latencyP95Ms" in env.data) metrics.push(`p95 ${Math.round(env.data.latencyP95Ms)} ms`);
if ("queueDepth" in env.data) metrics.push(`queue ${env.data.queueDepth}`);
if ("errorRate" in env.data) metrics.push(`errors ${(env.data.errorRate * 100).toFixed(1)}%`);
}
return { id, kind, label, meta, statusKey: key, baseStatus: base, tone: TONE[key], icon: ICON[key], stateText, metrics,
severity: SEVERITY[key] ?? 5, at: Date.parse(env.ts), simulated: origin === "mock",
provenance: { origin, seq: env.seq, ts: env.ts, receivedAt } };
}
export function rowActions(row) {
const acts = [{ id: "open", label: "Open", changesProduction: false }];
if (row.kind === "source") {
const kindId = row.id.slice("source:".length);
if (row.baseStatus === "not_configured" || row.statusKey === "never") acts.push({ id: "setup", label: "How to set up", kind: kindId, changesProduction: false });
else acts.push({ id: "retry", label: "Retry sync", kind: kindId, changesProduction: false });
}
acts.push({ id: "logs", label: "View session log", changesProduction: false });
return acts;
}
export const ENTITY_LIST = Object.freeze([
...ROSTER.map((r) => ({ id: `agent:${r.id}`, kind: "agent", label: r.name, meta: zoneTitle(r.zone) })),
...SOURCE_KINDS.map((k) => ({ id: `source:${k}`, kind: "source", label: SOURCE_TITLES[k], meta: "Data source" })),
]);
const COMMANDS = [
...["city", "sources", "logs", "alerts", "grid"].map((v) => ({ id: `cmd:view-${v}`, label: `Open ${v[0].toUpperCase()}${v.slice(1)}`, action: { type: "view", id: v } })),
...[["verdict", "Verdict"], ["freshness", "Freshness"], ["flows", "Data flows"], ["ondemand", "On-demand"], ["xray", "X-ray"]]
.map(([id, l]) => ({ id: `cmd:layer-${id}`, label: `Layer: ${l}`, action: { type: "layer", id } })),
{ id: "cmd:reread", label: "Force re-read all sources", action: { type: "reread" } },
];
export function consoleModel({ records, query, serverNow, thresholds, entities = ENTITY_LIST }) {
const q = parseQuery(query);
if (q.actions) {
const items = COMMANDS.map((c, i) => ({ c, i, s: score(q.text, c.label.toLowerCase()) })).filter((x) => x.s > 0)
.sort((a, b) => b.s - a.s || a.i - b.i)
.map(({ c }) => ({ id: c.id, kind: "action", label: c.label, meta: "", tone: "none", icon: "›", stateText: "", severity: 9, action: c.action }));
return { query: q, groups: items.length ? [{ id: "actions", title: "Actions", items }] : [], total: items.length };
}
const rows = withStreamEntities(records, entities).map((e) => entityRow(e, records.get(e.id) ?? null, serverNow, thresholds));
const health = healthOf(rows);
const counts = {};
for (const r of rows) if (r.provenance) counts[r.statusKey] = (counts[r.statusKey] ?? 0) + 1;
const filters = ["down", "error", "auth_expired", "stale", "degraded", "healthy", "connected"].filter((k) => counts[k])
.map((k) => ({ id: `filter:${k}`, kind: "filter", label: `${WORD[k] ?? "Stale"}`, meta: "Show only these", tone: TONE[k], icon: ICON[k],
stateText: `${counts[k]} now`, count: counts[k], severity: SEVERITY[k], at: null, applyQuery: `status:${k}` }));
const keep = (r) => (!q.type.size || q.type.has(r.kind)) && (!q.status.size || q.status.has(r.statusKey) || q.status.has(r.baseStatus));
const rank = (list) => list
.map((r) => ({ r, s: score(q.text, `${r.label} ${r.meta} ${r.statusKey} ${r.kind}`.toLowerCase()) }))
.filter((x) => x.s > 0 && keep(x.r))
.sort((a, b) => b.s - a.s || a.r.severity - b.r.severity || (b.r.at ?? -Infinity) - (a.r.at ?? -Infinity) || a.r.id.localeCompare(b.r.id))
.map((x) => x.r);
const groups = [
{ id: "agents", title: "Agents", items: rank(rows.filter((r) => r.kind === "agent")) },
{ id: "sources", title: "Sources", items: rank(rows.filter((r) => r.kind === "source")) },
{ id: "filters", title: "Filters", items: rank(filters) },
].filter((g) => g.items.length);
return { query: q, groups, health, total: groups.reduce((s, g) => s + g.items.length, 0) };
}
function withStreamEntities(records, base) {
if (records.size <= base.length && [...records.keys()].every((id) => base.some((e) => e.id === id))) return base;
const known = new Set(base.map((e) => e.id));
const extra = [];
for (const [id, rec] of records) {
if (known.has(id)) continue;
const kind = rec.env?.kind ?? id.split(":")[0];
if (kind === "agent" || kind === "source") extra.push({ id, kind, label: id.slice(id.indexOf(":") + 1).toUpperCase(), meta: "From the stream" });
}
return extra.length ? base.concat(extra) : base;
}
const FAILING = new Set(["error", "auth_expired", "down"]);
export function healthOf(rows) {
const h = { sources: 0, sourcesRead: 0, failing: [], notSetUp: 0, agents: 0, agentsHeard: 0, stale: 0, newestAt: null };
for (const r of rows) {
if (r.statusKey === "stale") h.stale += 1;
if (r.provenance) h.newestAt = Math.max(h.newestAt ?? 0, r.provenance.receivedAt);
if (r.kind === "agent") { h.agents += 1; if (r.provenance) h.agentsHeard += 1; continue; }
h.sources += 1;
if (r.baseStatus === "not_configured") h.notSetUp += 1;
else if (FAILING.has(r.baseStatus) || FAILING.has(r.statusKey)) h.failing.push({ label: r.label, status: r.baseStatus ?? r.statusKey });
else if (r.provenance) h.sourcesRead += 1;
}
return h;
}
const ago = (ms) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 3_600_000)}h`);
const FAIL_WORD = { error: "sync failed", auth_expired: "sign-in expired", down: "down" };
export function consoleBanner(status, health, now) {
const out = [];
const lastKnown = health?.newestAt ? ` Showing last known values from ${ago(now - health.newestAt)} ago.` : " Nothing was received before this.";
const st = status?.state ?? "no_stream";
if (st === "blocked" && status.reason === "auth_expired") out.push({ kind: "auth_expired", tone: "bad", title: "Telemetry sign-in expired", detail: `Sign in again, then retry.${lastKnown}`, retry: true });
else if (st === "blocked" && status.reason === "permission_denied") out.push({ kind: "permission_denied", tone: "bad", title: "No permission to read telemetry", detail: `This account can't read the stream. An admin has to grant access.${lastKnown}` });
else if (st === "offline") out.push({ kind: "offline", tone: "bad", title: "Offline", detail: `${status.reason ? `${status.reason[0].toUpperCase()}${status.reason.slice(1)}.` : ""}${lastKnown}`, retry: true });
else if ((st === "connecting" || st === "reconnecting") && !health?.agentsHeard && status.metrics?.applied === 0) out.push({ kind: "loading", tone: "idle", title: "Loading the first snapshot…", detail: "Rows fill in as soon as it arrives." });
else if (st === "reconnecting") out.push({ kind: "reconnecting", tone: "warn", title: `Reconnecting (try ${status.attempt})`, detail: `${status.reason ?? "Connection lost"}.${lastKnown}` });
else if (st === "stale") out.push({ kind: "stale", tone: "warn", title: "Stream is quiet", detail: `${status.reason ? `${status.reason[0].toUpperCase()}${status.reason.slice(1)}. ` : ""}Rows keep their last values and show their age.` });
else if (st === "no_stream") out.push({ kind: "not_configured", tone: "idle", title: "No telemetry stream set up", detail: "Agents say No events yet until a stream is configured. Sources come from connector reads." });
if (health?.failing.length && !out.some((b) => b.tone === "bad")) {
const read = `${health.sourcesRead} of ${health.sources - health.notSetUp} sources read`;
const why = health.failing.map((f) => `${f.label} ${FAIL_WORD[f.status] ?? f.status}`).join(", ");
out.push({ kind: "partial", tone: "warn", title: read, detail: `${why}.` });
}
const bad = status?.metrics?.invalid ?? 0;
if (bad) out.push({ kind: "malformed", tone: "idle", title: `${bad} malformed event${bad === 1 ? "" : "s"} ignored`, detail: "They were dropped and changed no row." });
return out;
}
export function capGroups(model, limit = 100, expanded = new Set()) {
return { ...model, groups: model.groups.map((g) => (g.items.length <= limit || expanded.has(g.id) ? g
: { ...g, items: g.items.slice(0, limit), more: g.items.length - limit, size: g.items.length })) };
}
export const rowSignature = (r) => `${r.statusKey}|${r.stateText}|${r.tone}|${(r.metrics ?? []).join(",")}|${r.label}`;
export function planUpdate(currentIds, freshIds, frozen) {
const cur = new Set(currentIds);
const sameSet = freshIds.length === currentIds.length && freshIds.every((id) => cur.has(id));
if (sameSet && freshIds.join() === currentIds.join()) return "none";
if (frozen) return "hold";
return sameSet ? "reorder" : "rerender";
}
