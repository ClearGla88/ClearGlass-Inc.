import { savedFromState, mergeMain, mergeFeed, fitToSize, MAX_DOC_BYTES, MAX_SAVED_EVENTS, MAX_SAVED_FEED, sanitizeEvent, sanitizeReading, cleanClear, isNewerClear } from "../source/js/core/persist.js";
import { stripeMetrics, connectorResult, connectorAdapters } from "../source/js/adapters/connectors.js";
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
// clear markers: nothing from before a clear survives a merge, and the newest clear wins
const cut = now - 60_000;
const tomb = { schema: 1, clear: { gen: 1, at: cut }, sources: {}, events: [] };
const cleared = mergeMain(tomb, local.main);
ok(cleared.clear?.gen === 1 && cleared.events.length > 0 && cleared.events.length < local.main.events.length && cleared.events.every((e) => e.at > cut), "merge drops events from before a clear and keeps the marker");
const oldReading = mergeMain(tomb, { sources: { gmail: { ...reading("gmail", cut - 1000), evidence: undefined } }, events: [] });
ok(!oldReading.sources.gmail, "merge drops a reading from before a clear");
ok(mergeMain({ ...tomb, clear: { gen: 2, at: cut - 5000 } }, { ...local.main, clear: { gen: 1, at: cut } }).clear.gen === 2, "the clear with the higher generation wins, whatever its time");
const feedCut = now - 5 * 60_000;
const feedCleared = mergeFeed({ schema: 1, clear: { gen: 1, at: feedCut }, entries: [] }, local.feed);
ok(feedCleared.clear?.gen === 1 && feedCleared.entries.length > 0 && feedCleared.entries.every((e) => e.at > feedCut), "feed merge drops snapshots from before a clear");
ok([{ gen: 0, at: now }, { gen: 1.5, at: now }, { gen: 1, at: "x" }, null, "1"].every((m) => cleanClear(m) === null), "malformed clear markers refused");
ok(isNewerClear({ gen: 2, at: 1 }, { gen: 1, at: 9 }) && !isNewerClear({ gen: 1, at: 5 }, { gen: 1, at: 5 }) && isNewerClear({ gen: 1, at: 1 }, null), "clear ordering: generation first, then time");
const late = savedFromState(state, { since: now + 1, clear: { gen: 3, at: now } });
ok(!Object.keys(late.main.sources).length && !late.main.events.length && !late.feed.entries.length, "readings, events and snapshots older than since are not saved");
ok(late.main.clear?.gen === 3 && late.feed.clear?.gen === 3, "the clear marker goes with both documents");
// Stripe amounts: minor units per currency
const bal = stripeMetrics({ available: [{ currency: "jpy", amount: 500 }, { currency: "kwd", amount: 1234 }, { currency: "cad", amount: 1234 }, { currency: "ugx", amount: 50000 }, { currency: "isk", amount: 50000 }],
  pending: [{ currency: "cad", amount: 10 }, { currency: "cad", amount: 20 }] });
ok(bal.available_jpy === 500, "JPY is zero-decimal: 500 is 500 yen");
ok(bal.available_kwd === 1.234, "KWD is three-decimal: 1234 is 1.234 KWD");
ok(bal.available_cad === 12.34, "CAD is two-decimal: 1234 is 12.34 CAD");
ok(bal.available_ugx === 500 && bal.available_isk === 500, "UGX and ISK amounts stay two-decimal in the API");
ok(bal.pending_cad === 0.3, `rows are summed in minor units: 10 + 20 cents is 0.3 (got ${bal.pending_cad})`);
// connector error replies are failed reads, never readings
const errReply = { isError: true, content: [{ type: "text", text: "Permission denied" }] };
let thrown = null;
try { connectorResult(errReply); } catch (e) { thrown = e.message; }
ok(thrown !== null && /Permission denied/.test(thrown), "a reply flagged isError is thrown with its text, not parsed as data");
ok(connectorResult({ payload: { threads: [] } }).threads.length === 0 && connectorResult({ threads: [1] }).threads.length === 1, "normal replies still give their payload");
const adapters = connectorAdapters({ callTool: async () => errReply }, 5000);
for (const kind of ["gmail", "stripe", "slack"]) {
  let outcome = "resolved";
  try { await adapters[kind].read(new AbortController().signal); } catch { outcome = "rejected"; }
  ok(outcome === "rejected", `${kind}: an error reply rejects the read, so the store keeps the last good reading`);
}
// Feed evidence: an explicit failure must not pass as healthy merely because the counter is zero.
const { deriveVerdict } = await import('../source/js/core/freshness.js');
const { createStore, deriveCity } = await import('../source/js/core/store.js');
const { parseCityFeed } = await import('../source/js/core/feed.js');
const fixedNow = Date.parse('2026-12-28T12:00:00Z');
const run = { last_run: iso(fixedNow - 60000), last_success: iso(fixedNow - 120000), failure_count: 0, run_state: 'failed' };
const classify = (evidence, onDemand = false) => deriveVerdict({ evidence, onDemand, expectedEverySeconds: 1800, now: fixedNow });
ok(classify(run) === 'red', 'reported failed run cannot be green with a zero failure counter');
ok(classify(run, true) === 'red', 'reported failure cannot be hidden by on-demand amber');
ok(classify({ ...run, last_run: null }) === 'unknown', 'missing run timestamp stays unknown');
ok(classify({ ...run, last_run: iso(fixedNow + 600000) }) === 'unknown', 'future run timestamp stays unknown');
ok(classify({ ...run, run_state: 'idle', last_success: run.last_run }) === 'green', 'confirmed successful run retains green verdict');
ok(classify(null) === 'unknown', 'missing evidence never becomes green');
const testFeed = parseCityFeed({ schema_version: 1, generated_at: iso(fixedNow), source: 'test://feed', simulated: true,
  agents: [{ id: 'finance', expected_every_seconds: 1800 }], evidence: [{ agent_id: 'finance', source: 'test://finance', ...run, last_run: null }] });
let refuseRead = false;
const feedStore = createStore({ adapters: { feed: { mode: 'snapshot', async read() { if (refuseRead) throw new Error('synthetic read failure'); return testFeed; } }, sources: {} }, mode: 'fixture', clock: () => fixedNow });
await feedStore.rereadAll();
const unknownFailure = deriveCity(feedStore.getState(), fixedNow);
ok(unknownFailure.agents.find(a => a.id === 'finance').verdict === 'unknown', 'incomplete failure evidence keeps the tower unknown');
ok(unknownFailure.alerts.some(a => a.agent === 'finance' && a.level === 'bad' && /reported failed/i.test(a.text)), 'explicit failure stays visible in alerts despite missing run timestamp');
refuseRead = true;
await feedStore.rereadAll();
const retained = deriveCity(feedStore.getState(), fixedNow);
ok(retained.snapshotAt === unknownFailure.snapshotAt && retained.alerts.some(a => a.agent === 'finance' && a.level === 'bad'), 'failed re-read preserves last snapshot and reported failure alert');
feedStore.destroy();

// Palette must distinguish bridge startup and retained data from a current read.
const { paletteModel } = await import('../source/js/ui/paletteModel.js');
const { presentSource } = await import('../source/js/core/store.js');
const paletteSource = (source) => paletteModel({agents: [], sourceByKind: {gmail: presentSource(source, now, 'UTC')}}, 'gmail', now).groups.flatMap(g=>g.items).find(i=>i.id === 'source-gmail');
const unstartedSource = {kind:'gmail',configured:false,connecting:true,status:'not_read',last_good:null};
ok(paletteSource(unstartedSource).stateText === 'Connecting…', 'palette shows connecting while the bridge starts');
const savedReading = {...reading('gmail',now-120000),saved:true};
ok(paletteSource({...unstartedSource,last_good:savedReading}).stateText === 'Connecting… · saved 2m ago', 'palette labels retained reading while connecting');
ok(paletteSource({...unstartedSource,configured:true,connecting:false,status:'reading',last_good:savedReading}).stateText === 'Reading… · saved 2m ago', 'palette labels retained reading while reading');
ok(paletteSource({...unstartedSource,configured:true,connecting:false,status:'failed',error:'fixture error',last_good:savedReading}).stateText === 'Read failed · saved 2m ago', 'palette labels retained reading when read fails');
ok(paletteSource({...unstartedSource,connecting:false,last_good:savedReading}).stateText === 'Not set up · saved 2m ago', 'unconfigured source still labels old saved data without claiming live');
ok(paletteSource({...unstartedSource,configured:true,connecting:false,status:'reading',last_good:{...savedReading,saved:false}}).stateText === 'Reading… · last good 2m ago', 'same-visit last-good data is not called restored');
ok(paletteSource({...unstartedSource,configured:true,connecting:false,status:'read_ok',reading:reading('gmail',now),last_good:savedReading}).state === 'ok', 'only completed fresh live reading earns OK');

// A filter count cannot present missing, partial or saved evidence as a fresh zero.
const paletteFilter = (city, verdict = 'amber') => paletteModel(city, verdict, fixedNow).groups.flatMap(g => g.items).find(i => i.id === `filter-${verdict}`);
const unreadCity = {feed: null, agents: ids.map(id => ({id, verdict:'unknown'}))};
ok(paletteFilter(unreadCity).count === null && paletteFilter(unreadCity).stateText === 'No feed read', 'amber count unavailable before agent feed read');
ok(paletteFilter(null).count === null && paletteFilter(null).stateText === 'No feed read', 'absent city does not render an amber zero');
const partialCity = {...unreadCity, feed: {generated_at:iso(fixedNow)}, snapshotFreshness:'live', runtimeLabel:'live read'};
partialCity.agents = partialCity.agents.map((a,i)=>({...a, verdict: i === 0 ? 'green' : 'unknown'}));
ok(paletteFilter(partialCity).count === null && paletteFilter(partialCity).stateText === '0 classified · 15 unknown', 'partial coverage labels observed zero rather than all-clear');
const completeCity = {...partialCity, agents:partialCity.agents.map(a=>({...a,verdict:'green'}))};
ok(paletteFilter(completeCity).count === 0 && paletteFilter(completeCity).stateText === '0 classified' && paletteFilter(completeCity).countSuffix === ' classified', 'complete evidence preserves observed zero without claiming now');
ok(paletteFilter({...completeCity, snapshotFreshness:'stale'}).count === null && paletteFilter({...completeCity, snapshotFreshness:'stale'}).stateText === '0 classified · stale snapshot', 'stale feed count cannot look current');
ok(paletteFilter({...completeCity, feedOrigin:'saved'}).count === null && paletteFilter({...completeCity, feedOrigin:'saved'}).stateText === '0 classified · saved snapshot', 'saved count cannot look current');
ok(paletteFilter({...completeCity, simulated:true}).count === null && paletteFilter({...completeCity, simulated:true}).stateText === '0 classified · simulation', 'simulation explicitly labeled');
