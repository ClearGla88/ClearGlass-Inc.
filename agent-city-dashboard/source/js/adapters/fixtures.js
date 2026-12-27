import { ROSTER } from "../core/roster.js";
import { parseCityFeed } from "../core/feed.js";
export const FIXTURE_NAMES = Object.freeze(["partial", "stale", "failed", "nofeed"]);
const iso = (now, minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
const delay = (ms, signal) => new Promise((resolve, reject) => {
const t = setTimeout(resolve, ms);
signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});
const never = (signal) => new Promise((_, reject) => {
signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
});
export function fixtureFeed(now, { generatedMinutesAgo = 2, failAgent = null } = {}) {
const agents = ROSTER.map((r) => ({
id: r.id,
name: r.name,
zone: r.zone,
enabled: true,
cron: r.zone === "onDemand" ? null : "*/30 * * * *",
cron_time_zone: "America/Toronto",
expected_every_seconds: r.zone === "onDemand" ? null : 1800,
}));
const evidence = ROSTER.map((r, i) => {
const successAgo = generatedMinutesAgo + 3 + (i % 5) * 4;
const failed = r.id === failAgent;
return {
agent_id: r.id,
last_run: iso(now, failed ? generatedMinutesAgo + 1 : successAgo),
last_success: iso(now, successAgo + (failed ? 30 : 0)),
failure_count: failed ? 2 : 0,
run_state: failed ? "failed" : r.zone === "onDemand" ? "idle" : i % 4 === 0 ? "running" : "idle",
source: "fixture://agent-city/" + r.id,
last_verdict_note: failed ? "FIXTURE: simulated failure to exercise the red state." : null,
recent_outputs: [
{ id: r.id + "-o1", at: iso(now, successAgo), summary: `FIXTURE: simulated output for ${r.name}.` },
],
history: Array.from({ length: 12 }, (_, k) => {
const start = successAgo + k * 30;
const ok = !(failed && k === 0);
return {
id: `${r.id}-run-${k}`,
started_at: iso(now, start + 1),
finished_at: iso(now, start),
succeeded: ok,
stages: [
{ kind: "trigger", state: "pass", duration_seconds: 0.2 },
{ kind: "read_sources", state: "pass", duration_seconds: 4 + ((i + k) % 6) },
{ kind: "agent_run", state: ok ? "pass" : "fail", duration_seconds: 20 + ((i * 7 + k * 13) % 40) },
],
};
}),
};
});
return {
schema_version: 1,
generated_at: iso(now, generatedMinutesAgo),
source: "fixture://agent-city/feed",
simulated: true,
agents,
evidence,
};
}
function sourceReading(kind, now, { asOfMinutesAgo = 1, mode = "live", latency = 400 } = {}) {
const metrics = {
gmail: { unread_threads: 0 },
stripe: {},
gumroad: {},
github: { open_pull_requests: 0 },
slack: {},
}[kind];
return {
kind,
as_of: iso(now, asOfMinutesAgo),
mode,
metrics,
latency_ms: latency,
evidence: {
source: `fixture://source/${kind}`,
requested_at: new Date(now - latency).toISOString(),
responded_at: new Date(now).toISOString(),
response_sha256: null,
simulated: true,
},
};
}
function src(kind, plan) {
return {
kind,
describe: `fixture://source/${kind}`,
simulated: true,
async read(signal) {
if (plan.hang) return never(signal);
await delay(plan.after ?? 500, signal);
if (plan.error) throw new Error(plan.error);
return sourceReading(kind, Date.now(), plan);
},
};
}
function feedAdapter(opts) {
return {
mode: opts.mode ?? "live",
describe: "fixture://agent-city/feed",
simulated: true,
async read(signal) {
await delay(opts.after ?? 700, signal);
if (opts.error) throw new Error(opts.error);
return parseCityFeed(fixtureFeed(Date.now(), opts));
},
};
}
export function fixtureAdapters(name) {
switch (name) {
case "partial":
return {
feed: feedAdapter({ generatedMinutesAgo: 2 }),
sources: {
gmail: src("gmail", { after: 600, asOfMinutesAgo: 1 }),
stripe: src("stripe", { after: 900, asOfMinutesAgo: 2, mode: "test" }),
github: src("github", { after: 1200, asOfMinutesAgo: 1 }),
gumroad: src("gumroad", { after: 1500, error: "HTTP 401 (simulated sign-in failure)" }),
slack: src("slack", { hang: true }),
},
};
case "stale":
return {
feed: feedAdapter({ generatedMinutesAgo: 95, mode: "snapshot" }),
sources: Object.fromEntries(["gmail", "stripe", "gumroad", "github", "slack"].map((k, i) =>
[k, src(k, { after: 400 + i * 150, asOfMinutesAgo: 80 + i * 5 })])),
};
case "failed":
return {
feed: feedAdapter({ generatedMinutesAgo: 1, failAgent: "security" }),
sources: Object.fromEntries(["gmail", "stripe", "gumroad", "github", "slack"].map((k, i) =>
[k, src(k, k === "github" ? { after: 700, error: "HTTP 503 (simulated outage)" } : { after: 300 + i * 120, asOfMinutesAgo: 1 })])),
};
case "nofeed":
return {
feed: feedAdapter({ error: "HTTP 502 (simulated feed outage)" }),
sources: {},
};
default:
return null;
}
}
