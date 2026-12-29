import { ROSTER, SOURCE_KINDS, BRIEF_EDGES, unreadDefinitions, briefSourcesFor, isSourceNode } from "./roster.js";
import { classifyFreshness, deriveVerdict, parseTime, msUntilNextBoundary, LADDER } from "./freshness.js";
import { withTimeout, DEFAULT_TIMEOUT_MS } from "../adapters/index.js";
import { sanitizeEvent, sanitizeReading, sanitizeFeedEntry } from "./persist.js";
const MAX_EVENTS = 300;
const MAX_HISTORY = 50;
let eventSeq = 0;
function freshSourceState(kind, adapter) {
return {
kind,
configured: Boolean(adapter),
describe: adapter?.describe ?? null,
simulated: Boolean(adapter?.simulated),
status: "not_read",
started_at: null,
reading: null,
error: null,
failed_at: null,
last_good: null,
attempts: 0,
connecting: false,
};
}
export function createStore({ adapters = { feed: null, sources: {} }, timeZone = "America/Toronto",
timeoutMs = DEFAULT_TIMEOUT_MS, mode = "real", clock = () => Date.now(), configErrors = [],
session = newSessionId(), connecting = [] } = {}) {
let state = {
mode,
session,
timeZone,
timeoutMs,
feed: {
configured: Boolean(adapters.feed),
describe: adapters.feed?.describe ?? null,
readMode: adapters.feed?.mode ?? null,
simulated: Boolean(adapters.feed?.simulated),
status: adapters.feed ? "not_read" : "not_configured",
data: null,
error: null,
started_at: null,
failed_at: null,
origin: null,
},
sources: Object.fromEntries(SOURCE_KINDS.map((k) => [k, { ...freshSourceState(k, adapters.sources?.[k]),
connecting: !adapters.sources?.[k] && connecting.includes(k) }])),
history: [],
viewIndex: null,
events: [],
selection: null,
hover: null,
layer: "verdict",
filter: null,
lastSnapshotFreshness: "not_read",
reading: false,
persist: { status: "off", detail: null, savedAt: null, restoredFrom: null },
};
const listeners = new Set();
const controllers = new Map();
const emit = () => { for (const fn of listeners) { try { fn(state); } catch (err) { console.error(err); } } };
const set = (patch) => { state = { ...state, ...patch }; emit(); };
function log(kind, text, extra = {}) {
const seq = ++eventSeq;
const entry = { id: seq, uid: `${session}:${seq}`, at: clock(), kind, text, level: extra.level ?? "info", ...extra };
state = { ...state, events: [...state.events, entry].slice(-MAX_EVENTS) };
}
for (const msg of configErrors) log("config", `Config entry ignored: ${msg}`, { level: "warn" });
log("boot", mode === "real"
? "City started. Every number below comes from a real read, or it says so."
: `City started in ${mode.toUpperCase()}: simulated test data, not live.`, { level: mode === "real" ? "info" : "warn" });
const waiting = SOURCE_KINDS.filter((k) => !adapters.sources?.[k] && connecting.includes(k));
if (waiting.length) log("config", `Connecting ${waiting.map(titleOf).join(", ")} through claude.ai connectors…`);
const unconfigured = SOURCE_KINDS.filter((k) => !adapters.sources?.[k] && !connecting.includes(k));
if (unconfigured.length) {
log("config", `No adapter configured for ${unconfigured.map(titleOf).join(", ")}: shown as error · no adapter configured.`, { level: "warn" });
}
if (!adapters.feed) log("config", "No agent feed configured: all 16 towers show unknown, awaiting live read.", { level: "warn" });
function setSource(kind, patch) {
state = { ...state, sources: { ...state.sources, [kind]: { ...state.sources[kind], ...patch } } };
}
async function readSource(kind) {
const adapter = adapters.sources?.[kind];
if (!adapter) return;
controllers.get(kind)?.abort(new DOMException("superseded by a new read", "AbortError"));
const controller = new AbortController();
controllers.set(kind, controller);
const prev = state.sources[kind];
setSource(kind, { status: "reading", started_at: clock(), error: null, attempts: prev.attempts + 1 });
log("source", `${titleOf(kind)}: reading…`, { source: kind, transient: true });
emit();
const t = withTimeout(controller.signal, state.timeoutMs);
try {
const reading = await Promise.race([
adapter.read(t.signal),
new Promise((_, reject) => t.signal.addEventListener("abort", () => reject(t.signal.reason), { once: true })),
]);
if (controller.signal.aborted) return;
setSource(kind, { status: "read_ok", reading, last_good: reading, error: null, failed_at: null });
const f = classifyFreshness(reading.as_of, clock());
const modeNote = reading.mode === "live" ? "" : reading.mode === "test" ? " · TEST MODE account" : " · account mode not reported";
log("source", `${titleOf(kind)}: read OK${modeNote}${f === "stale" ? " · data stale >60m" : ""}${reading.evidence?.simulated ? " · SIMULATED" : ""}`,
{ source: kind, level: f === "stale" || reading.mode !== "live" ? "warn" : "ok" });
} catch (err) {
if (controller.signal.aborted && controllers.get(kind) !== controller) return;
const message = err?.message ? String(err.message) : "read failed";
setSource(kind, { status: "failed", error: message, failed_at: clock(), reading: null });
log("source", `${titleOf(kind)}: error · ${message}`, { source: kind, level: "bad" });
} finally {
t.done();
if (controllers.get(kind) === controller) controllers.delete(kind);
emit();
}
}
async function readFeed(reason = "read") {
const adapter = adapters.feed;
if (!adapter) return;
controllers.get("feed")?.abort(new DOMException("superseded by a new read", "AbortError"));
const controller = new AbortController();
controllers.set("feed", controller);
state = { ...state, feed: { ...state.feed, status: "reading", started_at: clock(), error: null } };
log("feed", `Agent feed: ${reason}…`, { transient: true });
emit();
const t = withTimeout(controller.signal, state.timeoutMs);
try {
const data = await Promise.race([
adapter.read(t.signal),
new Promise((_, reject) => t.signal.addEventListener("abort", () => reject(t.signal.reason), { once: true })),
]);
if (controller.signal.aborted) return;
const before = state.feed.data ? verdictMap(state.feed.data, clock()) : null;
const entry = { id: (state.history.at(-1)?.id ?? 0) + 1, at: clock(), feed: data };
state = {
...state,
feed: { ...state.feed, status: "ok", data, error: null, failed_at: null, origin: "read" },
history: [...state.history, entry].slice(-MAX_HISTORY),
viewIndex: null,
};
const f = classifyFreshness(data.generated_at, clock());
const via = adapter.mode === "snapshot" ? "via snapshot" : "live read";
log("feed", `Snapshot loaded (${via}) · generated ${data.generated_at} · ${data.evidence.length}/16 towers with evidence${data.simulated || adapter.simulated ? " · SIMULATED" : ""}`,
{ level: f === "live" ? "ok" : "warn" });
if (f === "untrusted") log("feed", "Snapshot is dated in the future: clocks disagree, freshness untrusted.", { level: "bad" });
state = { ...state, lastSnapshotFreshness: f };
if (before) {
const after = verdictMap(data, clock());
for (const r of ROSTER) {
if (before[r.id] !== after[r.id]) {
log("verdict", `${r.name}: ${before[r.id]} → ${after[r.id]}`, { agent: r.id, level: after[r.id] === "red" ? "bad" : "info" });
}
}
}
} catch (err) {
if (controller.signal.aborted && controllers.get("feed") !== controller) return;
const message = err?.message ? String(err.message) : "read failed";
state = { ...state, feed: { ...state.feed, status: "failed", error: message, failed_at: clock() } };
log("feed", `Agent feed: error · ${message}${state.feed.data ? " · keeping the last snapshot, labelled with its age" : ""}`, { level: "bad" });
} finally {
t.done();
if (controllers.get("feed") === controller) controllers.delete("feed");
emit();
}
}
async function rereadAll() {
if (state.reading) return;
state = { ...state, reading: true };
log("reread", "Force re-read: all configured sources and the agent feed.");
emit();
try {
await Promise.allSettled([readFeed("re-read"), ...SOURCE_KINDS.map((k) => readSource(k))]);
} finally {
state = { ...state, reading: false };
emit();
}
}
function tick() {
const now = clock();
const data = state.feed.data;
let changed = false;
if (data) {
const f = classifyFreshness(data.generated_at, now);
if (f !== state.lastSnapshotFreshness) {
const text = f === "stale" ? "Snapshot crossed the stale threshold (>60m)." : f === "aging"
? "Snapshot passed 15 minutes old: now aging." : `Snapshot freshness: ${f}.`;
log("freshness", text, { level: f === "stale" ? "warn" : "info" });
state = { ...state, lastSnapshotFreshness: f };
changed = true;
}
}
for (const kind of SOURCE_KINDS) {
const s = state.sources[kind];
if (s.status === "read_ok" && s.reading) {
const f = classifyFreshness(s.reading.as_of, now);
if (f === "stale" && !s.staleLogged) {
setSource(kind, { staleLogged: true });
log("freshness", `${titleOf(kind)}: data crossed the stale threshold (>60m).`, { source: kind, level: "warn" });
changed = true;
}
}
}
if (changed) emit();
}
return {
getState: () => state,
subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
readSource,
readFeed,
rereadAll,
attachSource(kind, adapter) {
if (!SOURCE_KINDS.includes(kind) || !adapter || adapters.sources?.[kind]) return false;
adapters.sources = { ...(adapters.sources ?? {}), [kind]: adapter };
setSource(kind, { ...freshSourceState(kind, adapter), last_good: state.sources[kind].last_good });
log("config", `${titleOf(kind)}: connected through ${adapter.describe}.`, { source: kind, level: "ok" });
emit();
readSource(kind);
return true;
},
tick,
pingAgent(id) {
const name = ROSTER.find((r) => r.id === id)?.name ?? id;
if (!adapters.feed) {
log("ping", `${name}: ping not sent · no agent feed is configured, so there is nothing to ask.`, { agent: id, level: "warn" });
emit();
return Promise.resolve();
}
log("ping", `${name}: ping = re-read the agent feed (the feed has no per-agent endpoint).`, { agent: id });
return readFeed("ping re-read");
},
select(id) { if (id !== state.selection) set({ selection: id }); },
hover(id) { if (id !== state.hover) set({ hover: id }); },
setLayer(layer) { if (layer !== state.layer) set({ layer }); },
setFilter(filter, { silent = false } = {}) {
if (filter === state.filter) return;
if (!silent) log("filter", filter ? `Filter: showing ${filter} towers.` : "Filter cleared.");
set({ filter });
},
scrub(index) {
const valid = index === null || (Number.isInteger(index) && index >= 0 && index < state.history.length - 1);
if (!valid) index = null;
if (index !== state.viewIndex) {
log("scrub", index === null ? "Back to the latest snapshot." : `Viewing earlier snapshot ${index + 1} of ${state.history.length} (generated ${state.history[index].feed.generated_at}).`);
set({ viewIndex: index });
}
},
log(kind, text, extra) { log(kind, text, extra); emit(); },
setConnecting(kinds, on) {
let changed = false;
for (const kind of kinds) {
const s = state.sources[kind];
if (s && !s.configured && s.connecting !== on) { setSource(kind, { connecting: on }); changed = true; }
}
if (changed) emit();
},
setPersist(patch) {
state = { ...state, persist: { ...state.persist, ...patch } };
emit();
},
hydrate(saved) {
const added = { events: 0, readings: 0, snapshots: 0 };
if (saved?.main) {
const known = new Set(state.events.map((e) => e.uid));
const incoming = (Array.isArray(saved.main.events) ? saved.main.events : []).map(sanitizeEvent)
.filter((e) => e && !known.has(e.uid));
if (incoming.length) {
const old = [...state.events.filter((e) => e.restored), ...incoming.map((e) => ({ ...e, restored: true }))]
.sort((a, b) => a.at - b.at)
.map((e, i, all) => ({ ...e, id: i - all.length }));
state = { ...state, events: [...old, ...state.events.filter((e) => !e.restored)].slice(-MAX_EVENTS) };
added.events = incoming.length;
}
for (const kind of SOURCE_KINDS) {
const raw = saved.main.sources?.[kind];
const r = raw ? sanitizeReading(kind, raw) : null;
if (!r) continue;
const cur = state.sources[kind].last_good;
if (cur && parseTime(cur.as_of) >= parseTime(r.as_of)) continue;
setSource(kind, { last_good: { ...r, saved: true } });
added.readings += 1;
}
}
if (saved?.feed && state.feed.configured) {
const key = (e) => `${e.at}|${e.feed.generated_at}`;
const known = new Set(state.history.map(key));
const incoming = (Array.isArray(saved.feed.entries) ? saved.feed.entries : []).map(sanitizeFeedEntry)
.filter((e) => e && !known.has(key(e)));
if (incoming.length) {
const history = [...state.history, ...incoming.map((e) => ({ ...e, restored: true }))]
.sort((a, b) => a.at - b.at).slice(-MAX_HISTORY).map((e, i) => ({ ...e, id: i + 1 }));
state = { ...state, history, viewIndex: null };
if (!state.feed.data) {
const latest = history.at(-1);
state = { ...state, feed: { ...state.feed, data: latest.feed, origin: "saved" },
lastSnapshotFreshness: classifyFreshness(latest.feed.generated_at, clock()) };
}
added.snapshots = incoming.length;
}
}
if (added.events || added.readings || added.snapshots) emit();
return added;
},
forgetRestored() {
const sources = { ...state.sources };
for (const kind of SOURCE_KINDS) {
if (sources[kind].last_good?.saved) sources[kind] = { ...sources[kind], last_good: null };
}
const history = state.history.filter((e) => !e.restored).map((e, i) => ({ ...e, id: i + 1 }));
const feed = state.feed.origin === "saved" ? { ...state.feed, data: null, origin: null } : state.feed;
state = { ...state, sources, history, feed, viewIndex: null, events: state.events.filter((e) => !e.restored),
lastSnapshotFreshness: feed.data ? state.lastSnapshotFreshness : "not_read" };
emit();
},
destroy() {
for (const c of controllers.values()) c.abort(new DOMException("city closed", "AbortError"));
controllers.clear();
listeners.clear();
},
};
}
function newSessionId() {
const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
return `s-${id}`;
}
export function titleOf(kind) {
return { gmail: "Gmail", stripe: "Stripe", gumroad: "Gumroad", github: "GitHub", slack: "Slack" }[kind] ?? kind;
}
function verdictMap(feed, now) {
const city = deriveAgents(feed, now);
return Object.fromEntries(city.map((a) => [a.id, a.verdict]));
}
export function deriveAgents(feed, now) {
const defs = unreadDefinitions();
return defs.map((base) => {
const fromFeed = feed?.agents?.find((a) => a.id === base.id);
const def = fromFeed ?? { ...base, sources: briefSourcesFor(base.id), sources_origin: "brief" };
const evidence = feed?.evidence?.find((e) => e.agent_id === base.id) ?? null;
const onDemand = def.zone === "onDemand";
const verdict = feed ? deriveVerdict({ evidence, onDemand, expectedEverySeconds: def.expected_every_seconds, now }) : "unknown";
const lastSuccess = evidence ? parseTime(evidence.last_success) : null;
return {
...def,
onDemand,
evidence,
verdict,
evidenceFreshness: classifyFreshness(lastSuccess, now),
reason: verdictReason(verdict, evidence, def, Boolean(feed), now),
};
});
}
export function verdictReason(verdict, evidence, def, hasFeed, now = Date.now()) {
if (!hasFeed) return "awaiting live read: no agent feed has been read";
if (!evidence) return "NO DATA / SNAPSHOT: the snapshot has no evidence for this tower";
if (!evidence.last_run) return "no run recorded";
if (verdict === "red" && evidence.run_state === "failed") return "feed reports the last run failed";
if (verdict === "red") return evidence.last_success ? `last run failed (${evidence.failure_count} failure${evidence.failure_count === 1 ? "" : "s"} since last success)` : "no successful run recorded";
if (verdict === "amber" && def.zone === "onDemand") return "on-demand: no schedule to be late against";
if (verdict === "unknown") {
if (parseTime(evidence.last_run) > now + 300_000) return "last run is dated in the future: untrusted";
if (parseTime(evidence.last_success) > now + 300_000) return "last success is dated in the future: untrusted";
return "cadence not read: cannot judge lateness, so not green";
}
if (verdict === "grey") return "last success older than 3x the expected cadence";
if (verdict === "amber") return "last success older than 1.5x the expected cadence";
return "last success within the expected cadence";
}
export function deriveCity(state, now) {
const viewing = state.viewIndex !== null && state.history[state.viewIndex] ? state.history[state.viewIndex] : null;
const feed = viewing ? viewing.feed : state.feed.data;
const agents = deriveAgents(feed, now);
const snapshotAt = feed ? parseTime(feed.generated_at) : null;
const snapshotFreshness = classifyFreshness(snapshotAt, now);
const sources = SOURCE_KINDS.map((kind) => presentSource(state.sources[kind], now, state.timeZone));
const sourceByKind = Object.fromEntries(sources.map((s) => [s.kind, s]));
for (const a of agents) {
a.sourceIssues = a.sources.map((k) => sourceByKind[k]).filter((s) => s && s.problem).map((s) => ({ kind: s.kind, text: s.problem }));
}
const counts = { green: 0, red: 0, amber: 0, amberOnDemand: 0, grey: 0, unknown: 0 };
for (const a of agents) {
if (a.verdict === "amber" && a.onDemand) counts.amberOnDemand += 1;
else counts[a.verdict] += 1;
}
const configured = sources.filter((s) => s.configured);
const connecting = sources.filter((s) => s.connecting).length;
const resolved = sources.filter((s) => !s.connecting && (!s.configured || s.status === "read_ok" || s.status === "failed")).length;
const readOk = sources.filter((s) => s.configured && s.status === "read_ok").length;
const failed = sources.filter((s) => !s.connecting && (!s.configured || s.status === "failed")).length;
const unconfigured = sources.filter((s) => !s.configured && !s.connecting).length;
const inFlight = configured.filter((s) => s.status === "reading").length + connecting;
const stale = sources.filter((s) => s.status === "read_ok" && s.freshness === "stale").length;
const testMode = sources.filter((s) => s.status === "read_ok" && s.reading?.mode !== "live").length;
const edges = buildEdges(agents, sourceByKind, snapshotFreshness);
const alerts = buildAlerts({ agents, sources, snapshotFreshness, feedState: state.feed, viewing });
return {
feed,
viewing,
agents,
sources,
sourceByKind,
counts,
snapshotAt,
snapshotFreshness,
countdownMs: snapshotAt === null ? null : msUntilNextBoundary(snapshotAt, now),
snapshotAgeMs: snapshotAt === null ? null : now - snapshotAt,
resolver: { total: SOURCE_KINDS.length, configured: configured.length, resolved, readOk, failed, unconfigured, inFlight, stale, testMode, connecting },
edges,
alerts,
simulated: state.mode !== "real" || Boolean(feed?.simulated),
feedOrigin: viewing ? "history" : feed ? state.feed.origin : null,
runtimeLabel: !feed ? "awaiting live read" : viewing ? "earlier snapshot (history)" : state.feed.origin === "saved" ? "saved snapshot · not read in this visit"
: state.feed.readMode === "snapshot" ? "via snapshot" : "live read",
};
}
export function presentSource(s, now, timeZone) {
const base = { kind: s.kind, title: titleOf(s.kind), configured: s.configured, status: s.status, describe: s.describe,
simulated: s.simulated, error: s.error, attempts: s.attempts };
if (!s.configured && s.connecting) return { ...base, pill: "connecting…", detail: "connecting through claude.ai connectors",
freshness: "not_read", problem: null, canRetry: false, connecting: true, lastGood: s.last_good };
if (!s.configured) return { ...base, pill: "error", detail: "no adapter configured", freshness: "not_read",
problem: `${titleOf(s.kind)} not read: no adapter configured`, canRetry: false, unconfigured: true, lastGood: s.last_good };
if (s.status === "not_read") return { ...base, pill: s.last_good ? "saved" : "not read",
detail: s.last_good ? "saved reading · not read in this visit" : "awaiting first read", freshness: "not_read", problem: null,
canRetry: true, lastGood: s.last_good };
if (s.status === "reading") return { ...base, pill: "reading...", detail: "reading…", freshness: "not_read", problem: null, canRetry: false,
lastGood: s.last_good };
if (s.status === "failed") {
return { ...base, pill: "error", detail: `error: ${s.error}`, freshness: "not_read", problem: `${titleOf(s.kind)} read failed: ${s.error}`,
canRetry: true, lastGood: s.last_good, failedAt: s.failed_at };
}
const r = s.reading;
const f = classifyFreshness(r.as_of, now);
const modeBadge = r.mode === "live" ? null : r.mode === "test" ? "TEST MODE" : "MODE NOT REPORTED";
const pill = f === "stale" ? "stale" : f === "untrusted" ? "clock skew" : "read OK";
let problem = null;
if (f === "stale") problem = `${titleOf(s.kind)} data is stale (>60m)`;
else if (f === "untrusted") problem = `${titleOf(s.kind)} reading is dated in the future`;
else if (r.mode === "test") problem = `${titleOf(s.kind)} read a test-mode account, not live`;
return { ...base, pill, modeBadge, freshness: f, reading: r, latencyMs: Number.isFinite(r.latency_ms) ? r.latency_ms : null,
detail: `${pill}${modeBadge ? " · " + modeBadge.toLowerCase() : ""}`, problem, canRetry: true,
isLiveProduction: r.mode === "live" && f === "live" };
}
function buildEdges(agents, sourceByKind, snapshotFreshness) {
const byId = Object.fromEntries(agents.map((a) => [a.id, a]));
const list = [];
const seen = new Set();
const push = (edge) => {
const key = edge.from + ">" + edge.to;
if (seen.has(key)) return;
seen.add(key);
list.push(edge);
};
for (const e of BRIEF_EDGES) push({ ...e });
for (const a of agents) {
if (a.sources_origin !== "feed") continue;
for (const k of a.sources) push({ from: "src:" + k, to: a.id, bidirectional: false, origin: "feed" });
}
return list.map((e) => {
let active = false;
let why;
if (isSourceNode(e.from)) {
const s = sourceByKind[e.from.slice(4)];
active = Boolean(s && s.status === "read_ok" && s.freshness === "live" && s.reading?.mode === "live");
why = s?.connecting ? "source connecting" : !s?.configured ? "source not configured" : s.status === "read_ok"
? (active ? "read OK, live account" : s.modeBadge ? `read OK but ${s.modeBadge.toLowerCase()}` : `source ${s.pill}`) : `source ${s.pill}`;
} else {
const a = byId[e.from];
const b = byId[e.to];
active = snapshotFreshness === "live" && a?.verdict === "green" && (b?.verdict === "green" || (b?.onDemand && b?.verdict === "amber"));
if (e.from === "legal" || e.to === "legal") active = snapshotFreshness === "live" && a?.verdict === "amber" && b?.verdict === "amber";
why = active ? "both ends healthy in a fresh snapshot" : snapshotFreshness !== "live" ? "snapshot not fresh" : "an end is not healthy";
}
return { ...e, active, why };
});
}
function buildAlerts({ agents, sources, snapshotFreshness, feedState, viewing }) {
const alerts = [];
if (viewing) alerts.push({ level: "info", text: `Viewing an earlier snapshot (generated ${viewing.feed.generated_at}). Return to latest to see current state.` });
if (!feedState.configured) alerts.push({ level: "warn", text: "No agent feed configured: every tower is unknown, awaiting live read." });
if (feedState.status === "failed") alerts.push({ level: "bad", text: `Agent feed read failed: ${feedState.error}` });
if (snapshotFreshness === "stale") alerts.push({ level: "warn", text: "Snapshot stale >60m: towers shown in frost." });
if (snapshotFreshness === "untrusted") alerts.push({ level: "bad", text: "Snapshot is dated in the future: clocks disagree." });
for (const a of agents) {
if (a.verdict === "red") alerts.push({ level: "bad", text: `${a.name} failed: ${a.reason}`, agent: a.id });
else if (a.evidence?.run_state === "failed") alerts.push({ level: "bad", text: `${a.name} reported failed; run evidence is insufficient: ${a.reason}`, agent: a.id });
if (a.verdict === "grey") alerts.push({ level: "warn", text: `${a.name} stale: ${a.reason}`, agent: a.id });
}
for (const s of sources) {
if (s.problem) alerts.push({ level: s.status === "failed" ? "bad" : "warn", text: s.problem, source: s.kind });
}
return alerts;
}
export { LADDER };
