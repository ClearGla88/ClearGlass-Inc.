import { savedFromState, mergeMain, mergeFeed, fitToSize, MAX_DOC_BYTES, MAX_SAVED_EVENTS, MAX_SAVED_FEED, sanitizeEvent, sanitizeReading } from "../source/js/core/persist.js";
import { SOURCE_KINDS } from "../source/js/core/roster.js";
const ok = (c, m) => { if (!c) { console.log("FAIL", m); process.exitCode = 1; } else console.log("PASS", m); };
const now = Date.now(), iso = (t) => new Date(t).toISOString();
const reading = (k, t) => ({ kind: k, as_of: iso(t), mode: "live", metrics: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`metric_${i}`, i * 1.5])), latency_ms: 80,
  evidence: { source: "x".repeat(300), requested_at: iso(t), responded_at: iso(t), response_sha256: "a".repeat(64), simulated: false } });
const ids = ["ceo","strategy","research","billing","marketing","sales","seo","finance","support","ops","security","content","product","dev","legal","compliance"];
const feed = (t) => ({ schema_version: 1, generated_at: iso(t), source: "test://feed",
  agents: ids.map((id) => ({ id, name: id.toUpperCase(), zone: "core", enabled: true, cron: "*/30 * * * *", cron_time_zone: "America/Toronto", expected_every_seconds: 1800 })),
  evidence: ids.map((id) => ({ agent_id: id, last_run: iso(t), last_success: iso(t), failure_count: 0, run_state: "idle", source: "test://" + id,
    recent_outputs: Array.from({ length: 5 }, (_, i) => ({ id: `${id}-o${i}`, at: iso(t), summary: "y".repeat(200) })),
    history: Array.from({ length: 12 }, (_, k) => ({ id: `${id}-r${k}`, started_at: iso(t), finished_at: iso(t), succeeded: true, stages: [{ kind: "agent_run", state: "pass", duration_seconds: 20 }] })) })) });
const state = {
  sources: Object.fromEntries(SOURCE_KINDS.map((k) => [k, { last_good: reading(k, now) }])),
  events: Array.from({ length: 300 }, (_, i) => ({ id: i + 1, uid: `s-a:${i + 1}`, at: now - (300 - i) * 1000, kind: "source", text: "z".repeat(400), level: "info", source: "gmail", agent: "billing" })),
  history: Array.from({ length: 50 }, (_, i) => ({ id: i + 1, at: now - (50 - i) * 60000, feed: feed(now - (50 - i) * 60000) })),
};
const local = savedFromState(state);
ok(local.main.events.length === MAX_SAVED_EVENTS, `events capped at ${MAX_SAVED_EVENTS} (got ${local.main.events.length})`);
ok(local.main.events.every((e) => e.text.length <= 300), "event text capped at 300 characters");
ok(local.feed.entries.length === MAX_SAVED_FEED, `feed history capped at ${MAX_SAVED_FEED}`);
const bytes = (v) => new TextEncoder().encode(JSON.stringify(v)).length;
const mainDoc = fitToSize({ ...mergeMain(null, local.main), saved_at: iso(now), writer: "s-a" }, "events");
const feedDoc = fitToSize({ ...mergeFeed(null, local.feed), saved_at: iso(now), writer: "s-a" }, "entries");
ok(bytes(mainDoc) <= MAX_DOC_BYTES, `main document ${bytes(mainDoc)} B <= ${MAX_DOC_BYTES} B (store limit 262144 B)`);
ok(bytes(feedDoc) <= MAX_DOC_BYTES, `feed document ${bytes(feedDoc)} B <= ${MAX_DOC_BYTES} B, ${feedDoc.entries.length} entries kept`);
// merge: union by uid, newest reading wins, older remote events kept
const remote = { schema: 1, sources: { gmail: { kind: "gmail", as_of: iso(now + 5000), mode: "live", metrics: { unread_inbox_threads: 1 } } },
  events: [{ uid: "s-b:1", at: now - 999999, kind: "feed", text: "other tab", level: "info" }] };
const merged = mergeMain(remote, local.main);
ok(merged.sources.gmail.metrics.unread_inbox_threads === 1, "newer remote reading wins over an older local one");
ok(merged.sources.stripe && merged.sources.stripe.as_of === iso(now), "local reading kept where remote has none");
ok(merged.events.length === MAX_SAVED_EVENTS && !merged.events.some((e) => e.uid === "s-b:1"), "oldest event dropped first when over the cap");
const small = mergeMain(remote, { sources: {}, events: [{ uid: "s-a:1", at: now, kind: "source", text: "mine", level: "ok" }] });
ok(small.events.map((e) => e.uid).join() === "s-b:1,s-a:1", "events from two tabs are joined in time order");
// sanitizers refuse junk and simulated data
ok(sanitizeEvent({ uid: "<script>", at: now, text: "x" }) === null, "event with a bad uid refused");
ok(sanitizeEvent({ uid: "s:1", at: "soon", text: "x" }) === null, "event with a bad time refused");
ok(sanitizeEvent({ uid: "s:1", at: now, text: "x", level: "evil", kind: "<b>" }).level === "info", "unknown level and kind normalised");
ok(sanitizeReading("gmail", { ...reading("gmail", now), evidence: { simulated: true } }) === null, "simulated reading never saved");
ok(sanitizeReading("gmail", { as_of: "yesterday", metrics: {} }) === null, "reading without a valid time refused");
