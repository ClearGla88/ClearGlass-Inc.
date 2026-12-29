import { ROSTER, SOURCE_KINDS, SOURCE_TITLES, zoneTitle } from "../core/roster.js";
import { VERDICTS, parseTime } from "../core/freshness.js";
export const SEVERITY = Object.freeze({ bad: 0, stale: 1, warn: 2, idle: 3, ok: 4, none: 5 });
const VERDICT_STATE = { red: "bad", grey: "stale", amber: "warn", unknown: "idle", green: "ok" };
const STATE_ICON = { bad: "✕", stale: "◷", warn: "◆", idle: "?", ok: "✓", none: "" };
export function fmtAge(ms) {
if (!Number.isFinite(ms) || ms < 0) return null;
const s = Math.round(ms / 1000);
if (s < 60) return `${s}s ago`;
const m = Math.round(s / 60);
if (m < 60) return `${m}m ago`;
const h = Math.round(m / 60);
if (h < 48) return `${h}h ago`;
return `${Math.round(h / 24)}d ago`;
}
export function score(q, text) {
if (!q) return 1;
if (text.startsWith(q)) return 100;
const idx = text.indexOf(q);
if (idx >= 0) return 60 - Math.min(40, idx);
let j = 0;
for (let i = 0; i < text.length && j < q.length; i++) if (text[i] === q[j]) j++;
return j === q.length ? 10 : 0;
}
function agentItem(r, a, hasFeed, now) {
const verdict = a?.verdict ?? "unknown";
const state = VERDICT_STATE[verdict] ?? "idle";
let stateText;
if (!hasFeed) stateText = "Not read yet";
else if (!a?.evidence) stateText = "No data in snapshot";
else {
const last = parseTime(a.evidence.last_success);
const age = last === null ? null : fmtAge(now - last);
stateText = VERDICTS[verdict].label + (age ? ` · ${age}` : verdict === "red" ? " · no success yet" : "");
}
return {
id: `agent-${r.id}`, kind: "agent", tag: "Agent", label: r.name, meta: zoneTitle(r.zone),
state, icon: STATE_ICON[state], stateText, chip: null,
keywords: `${r.name} ${r.zone} ${verdict} ${VERDICTS[verdict].label} tower agent`.toLowerCase(),
action: { type: "agent", id: r.id },
};
}
function sourceItem(k, s, now) {
let state = "idle", stateText = "Not read yet", chip = null;
const retainedAt = parseTime(s?.lastGood?.as_of);
const retainedAge = retainedAt === null ? null : fmtAge(now - retainedAt);
const retainedNote = s?.lastGood ? ` · ${s.lastGood.saved ? "saved" : "last good"}${retainedAge ? " " + retainedAge : " · age unknown"}` : "";
if (s?.connecting) { stateText = "Connecting…" + retainedNote; }
else if (s?.unconfigured) { state = "idle"; stateText = "Not set up" + retainedNote; chip = "Set up"; }
else if (s?.status === "reading") { state = "idle"; stateText = "Reading…" + retainedNote; }
else if (s?.status === "failed") { state = "bad"; stateText = "Read failed" + retainedNote; chip = "Retry"; }
else if (s?.status === "not_read" && s.lastGood) { stateText = "Not read this visit" + retainedNote; }
else if (s?.status === "read_ok") {
const at = parseTime(s.reading?.as_of);
const age = at === null ? null : fmtAge(now - at);
if (s.freshness === "stale") { state = "stale"; stateText = `Stale${age ? " · " + age : ""}`; }
else if (s.freshness === "untrusted") { state = "bad"; stateText = "Dated in the future"; }
else if (s.reading?.mode !== "live") { state = "warn"; stateText = `${s.modeBadge === "TEST MODE" ? "Test mode" : "Mode not reported"}${age ? " · " + age : ""}`; }
else { state = s.freshness === "aging" ? "warn" : "ok"; stateText = `${s.freshness === "aging" ? "Aging" : "Live"}${age ? " · " + age : ""}`; }
}
return {
id: `source-${k}`, kind: "source", tag: "Source", label: SOURCE_TITLES[k], meta: "Data source",
state, icon: STATE_ICON[state], stateText, chip,
keywords: `${k} ${SOURCE_TITLES[k]} source ${stateText}`.toLowerCase(),
action: { type: "source", id: k },
};
}
export function paletteModel(city, query, now) {
const q = (query ?? "").trim().toLowerCase();
const hasFeed = Boolean(city?.feed);
const agents = ROSTER.map((r) => agentItem(r, city?.agents?.find((x) => x.id === r.id), hasFeed, now));
const sources = SOURCE_KINDS.map((k) => sourceItem(k, city?.sourceByKind?.[k], now));
const filters = ["red", "grey", "amber", "green", "unknown"].map((v) => {
const n = city ? city.agents.filter((a) => a.verdict === v).length : null;
const unknown = city?.agents.filter((a) => a.verdict === "unknown").length ?? 0;
const state = VERDICT_STATE[v];
let count = null, stateText = "No feed read", countSuffix = " classified";
if (!hasFeed && v === "unknown" && n !== null) stateText = `${n} awaiting evidence`;
else if (hasFeed && city.snapshotFreshness === "untrusted") stateText = "Feed timestamp untrusted";
else if (hasFeed && n !== null) {
const coverage = v !== "unknown" && unknown > 0 ? ` · ${unknown} unknown` : "";
const provenance = city.simulated ? " · simulation" : city.viewing ? " · history"
: city.snapshotFreshness === "stale" ? " · stale snapshot" : city.feedOrigin === "saved" ? " · saved snapshot"
: city.snapshotFreshness !== "live" || city.runtimeLabel !== "live read" ? " · snapshot" : "";
countSuffix = v === "unknown" ? " without evidence" : " classified";
stateText = `${n}${countSuffix}${coverage}${provenance}`;
if (!coverage && !provenance) count = n;
}
return {
id: `filter-${v}`, kind: "filter", tag: "Filter", label: `${VERDICTS[v].label} towers`, meta: "Show only these",
state: n ? state : "none", icon: STATE_ICON[state], stateText, count, countSuffix, chip: null,
keywords: `filter status ${v} ${VERDICTS[v].label} towers`.toLowerCase(), action: { type: "filter", id: v },
};
});
filters.push({ id: "filter-clear", kind: "filter", tag: "Filter", label: "Clear status filter", meta: "Show all towers",
state: "none", icon: "", stateText: "", chip: null, keywords: "filter clear all reset", action: { type: "filter", id: null } });
const more = [
...["city", "sources", "logs", "alerts", "grid"].map((v) => ({ id: `view-${v}`, kind: "view", tag: "View",
label: `Open ${v[0].toUpperCase()}${v.slice(1)}`, meta: "", state: "none", icon: "", stateText: "", chip: null,
keywords: `view open ${v}`, action: { type: "view", id: v } })),
...[["verdict", "Verdict"], ["freshness", "Freshness"], ["flows", "Data flows"], ["ondemand", "On-demand"], ["xray", "X-ray"]].map(([id, l]) => ({
id: `layer-${id}`, kind: "layer", tag: "Layer", label: `Layer: ${l}`, meta: "", state: "none", icon: "", stateText: "", chip: null,
keywords: `layer mode ${id} ${l}`.toLowerCase(), action: { type: "layer", id } })),
{ id: "action-reread", kind: "action", tag: "Action", label: "Force re-read", meta: "All sources and the feed", state: "none",
icon: "", stateText: "", chip: null, keywords: "reread refresh read reload force", action: { type: "reread" } },
];
const rank = (items) => items
.map((it, i) => ({ it, i, s: score(q, `${it.label.toLowerCase()} ${it.keywords}`) }))
.filter((x) => x.s > 0)
.sort((a, b) => b.s - a.s || SEVERITY[a.it.state] - SEVERITY[b.it.state] || a.i - b.i)
.map((x) => x.it);
const groups = [
{ id: "agents", title: "Agents", items: rank(agents) },
{ id: "sources", title: "Sources", items: rank(sources) },
{ id: "filters", title: "Filters", items: rank(filters) },
{ id: "more", title: "Views and actions", items: rank(more) },
].filter((g) => g.items.length);
return { groups, total: groups.reduce((s, g) => s + g.items.length, 0) };
}
export function holdOrder(model, previousIds) {
if (!previousIds?.length) return model;
const pos = new Map(previousIds.map((id, i) => [id, i]));
const groups = model.groups.map((g) => ({
...g,
items: [...g.items].sort((a, b) => (pos.get(a.id) ?? 1e9) - (pos.get(b.id) ?? 1e9)),
}));
return { ...model, groups };
}
export const flatIds = (model) => model.groups.flatMap((g) => g.items.map((it) => it.id));
export function connectionState(state, city, now) {
const feed = state?.feed;
if (!feed || !feed.configured) return { id: "none", text: "No live feed connected", freshness: 0 };
if (feed.status === "failed") return { id: "offline", text: "Feed read failed", freshness: 0 };
if (feed.status === "reading" && !city?.feed) return { id: "reading", text: "Reading…", freshness: 0.5 };
const f = city?.snapshotFreshness ?? "not_read";
const age = city?.snapshotAgeMs != null ? fmtAge(city.snapshotAgeMs) : null;
if (f === "live") return { id: "live", text: `Live${age ? " · " + age : ""}`, freshness: 1 };
if (f === "aging") return { id: "aging", text: `Aging${age ? " · " + age : ""}`, freshness: 0.5 };
if (f === "stale") return { id: "stale", text: `Stale${age ? " · " + age : ""}`, freshness: 0.15 };
if (f === "untrusted") return { id: "offline", text: "Clock skew", freshness: 0 };
return { id: "reading", text: "Waiting for first read", freshness: 0.3 };
}
export function stateChanges(prev, next) {
if (!prev) return [];
const before = new Map(prev.groups.flatMap((g) => g.items).map((it) => [it.id, it.stateText]));
const out = [];
for (const it of next.groups.flatMap((g) => g.items)) {
if (it.kind !== "agent" && it.kind !== "source") continue;
const was = before.get(it.id);
if (was !== undefined && was.split(" · ")[0] !== it.stateText.split(" · ")[0]) out.push(`${it.label} is now ${it.stateText.split(" · ")[0]}`);
}
return out;
}
