import { ROSTER, SOURCE_KINDS, ZONE_IDS, briefSourcesFor } from "./roster.js";
import { parseTime } from "./freshness.js";
export const SCHEMA_VERSION = 1;
const RUN_STATES = ["idle", "running", "failed", "blocked", "waiting_for_approval", "paused", "unknown"];
const MODES = ["live", "test", "unknown"];
const STAGE_KINDS = ["trigger", "read_sources", "agent_run", "output", "approval", "audit"];
const STAGE_STATES = ["pass", "fail", "pending", "skipped", "not_recorded"];
export class FeedError extends Error {
constructor(message) {
super(message);
this.name = "FeedError";
}
}
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v, max = 512) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);
function isoOrNull(v, key) {
if (v === null || v === undefined) return null;
if (parseTime(v) === null) throw new FeedError(`${key} must be an ISO timestamp with a time zone`);
return v;
}
function parseAgentDefinition(raw, index) {
if (!isObj(raw)) throw new FeedError(`agents[${index}] must be an object`);
const id = str(raw.id, 64);
if (!id) throw new FeedError(`agents[${index}].id is required`);
const known = ROSTER.find((r) => r.id === id);
if (!known) throw new FeedError(`agents[${index}].id "${id}" is not one of the 16 Agent City towers`);
const zone = raw.zone ?? known.zone;
if (!ZONE_IDS.includes(zone)) throw new FeedError(`agents[${index}].zone must be one of ${ZONE_IDS.join(", ")}`);
let sources = null;
if (raw.sources !== undefined && raw.sources !== null) {
if (!Array.isArray(raw.sources) || raw.sources.some((s) => !SOURCE_KINDS.includes(s))) {
throw new FeedError(`agents[${index}].sources must list only ${SOURCE_KINDS.join(", ")}`);
}
sources = [...new Set(raw.sources)];
}
const every = raw.expected_every_seconds;
if (every !== undefined && every !== null && !(typeof every === "number" && every > 0 && Number.isFinite(every))) {
throw new FeedError(`agents[${index}].expected_every_seconds must be a positive number or null`);
}
return {
id,
name: str(raw.name, 64) ?? known.name,
zone,
enabled: raw.enabled !== false,
cron: str(raw.cron, 128),
cron_time_zone: str(raw.cron_time_zone, 64),
expected_every_seconds: typeof every === "number" ? every : null,
sources: sources ?? briefSourcesFor(id),
sources_origin: sources ? "feed" : "brief",
};
}
function parseStage(raw, i, j) {
if (!isObj(raw) || !STAGE_KINDS.includes(raw.kind)) throw new FeedError(`history[${i}].stages[${j}].kind is invalid`);
const state = STAGE_STATES.includes(raw.state) ? raw.state : "not_recorded";
const d = raw.duration_seconds;
return { kind: raw.kind, state, duration_seconds: typeof d === "number" && d >= 0 && Number.isFinite(d) ? d : null };
}
function parseRun(raw, i) {
if (!isObj(raw)) throw new FeedError(`history[${i}] must be an object`);
const id = str(raw.id, 128);
if (!id) throw new FeedError(`history[${i}].id is required`);
const started = isoOrNull(raw.started_at, `history[${i}].started_at`);
if (!started) throw new FeedError(`history[${i}].started_at is required`);
return {
id,
started_at: started,
finished_at: isoOrNull(raw.finished_at, `history[${i}].finished_at`),
succeeded: typeof raw.succeeded === "boolean" ? raw.succeeded : null,
stages: Array.isArray(raw.stages) ? raw.stages.map((s, j) => parseStage(s, i, j)) : [],
};
}
export function parseAgentEvidence(raw, index = 0) {
if (!isObj(raw)) throw new FeedError(`evidence[${index}] must be an object`);
const agentId = str(raw.agent_id, 64);
if (!agentId || !ROSTER.some((r) => r.id === agentId)) throw new FeedError(`evidence[${index}].agent_id is not a known tower`);
const fc = raw.failure_count ?? 0;
if (!Number.isInteger(fc) || fc < 0) throw new FeedError(`evidence[${index}].failure_count must be a non-negative integer`);
const source = str(raw.source, 512);
if (!source) throw new FeedError(`evidence[${index}].source is required`);
return {
agent_id: agentId,
last_run: isoOrNull(raw.last_run, `evidence[${index}].last_run`),
last_success: isoOrNull(raw.last_success, `evidence[${index}].last_success`),
failure_count: fc,
run_state: RUN_STATES.includes(raw.run_state) ? raw.run_state : "unknown",
source,
last_verdict_note: str(raw.last_verdict_note, 2000),
recent_outputs: Array.isArray(raw.recent_outputs)
? raw.recent_outputs.filter(isObj).filter((o) => str(o.id, 128) && parseTime(o.at) !== null && str(o.summary, 2000))
.map((o) => ({ id: o.id, at: o.at, summary: o.summary })).slice(0, 50)
: [],
history: Array.isArray(raw.history)
? raw.history.slice(0, 200).map((r, i) => parseRun(r, i)).sort((a, b) => parseTime(b.started_at) - parseTime(a.started_at))
: [],
};
}
export function parseCityFeed(raw) {
if (!isObj(raw)) throw new FeedError("feed must be a JSON object");
if (raw.schema_version !== SCHEMA_VERSION) throw new FeedError(`unsupported schema_version ${JSON.stringify(raw.schema_version)}`);
const generatedAt = isoOrNull(raw.generated_at, "generated_at");
if (!generatedAt) throw new FeedError("generated_at is required");
const source = str(raw.source, 512);
if (!source) throw new FeedError("source is required");
const agentsRaw = Array.isArray(raw.agents) ? raw.agents : [];
const defs = agentsRaw.map(parseAgentDefinition);
const ids = new Set();
for (const d of defs) {
if (ids.has(d.id)) throw new FeedError(`agent "${d.id}" appears twice`);
ids.add(d.id);
}
const evidence = (Array.isArray(raw.evidence) ? raw.evidence : []).map(parseAgentEvidence);
const evIds = new Set();
for (const e of evidence) {
if (evIds.has(e.agent_id)) throw new FeedError(`evidence for "${e.agent_id}" appears twice`);
evIds.add(e.agent_id);
}
return { schema_version: SCHEMA_VERSION, generated_at: generatedAt, source, agents: defs, evidence,
simulated: raw.simulated === true };
}
export function parseSourceBody(kind, raw) {
if (!SOURCE_KINDS.includes(kind)) throw new FeedError(`unknown source "${kind}"`);
if (!isObj(raw)) throw new FeedError(`${kind} response must be a JSON object`);
const asOf = isoOrNull(raw.as_of, `${kind}.as_of`);
if (!asOf) throw new FeedError(`${kind}.as_of is required`);
const metrics = {};
if (isObj(raw.metrics)) {
for (const [key, value] of Object.entries(raw.metrics)) {
if (/^[a-z0-9_.-]{1,64}$/i.test(key) && typeof value === "number" && Number.isFinite(value)) metrics[key] = value;
}
}
return { as_of: asOf, mode: MODES.includes(raw.mode) ? raw.mode : "unknown", metrics };
}
