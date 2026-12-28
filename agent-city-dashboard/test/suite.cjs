// Persistence and stability suite for Agent City. Usage: node suite.js [siteDir] [--only name,name]
"use strict";
const path = require("path");
const fs = require("fs");
const { serve, DocStore, launch, newContext, watch } = require("./harness.cjs");

const ROOT = path.resolve(process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : path.join(__dirname, "..", "source"));
const ONLY = (process.argv.find((a) => a.startsWith("--only=")) ?? "").slice(7).split(",").filter(Boolean);
const OUT = path.join(__dirname, "out");
const MAIN = "data/users/u_test_owner/agent-city";
const FEED = "data/users/u_test_owner/agent-city-feed";
const results = [];
let site, browser;

function assert(cond, msg) { if (!cond) throw new Error(msg); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeout = 15000, step = 100) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > timeout) throw new Error("timed out waiting"); await sleep(step); }
}
const nonNoise = (errs) => errs.filter((e) => !/Failed to load resource.*404/.test(e));

async function open(ctx, query = "") {
  const page = await ctx.newPage();
  const errors = watch(page);
  await page.goto(site.url + query, { waitUntil: "load" });
  return { page, errors };
}
const readsDone = (page) => page.waitForFunction(() => /3 read OK/.test(document.querySelector("#resolver")?.textContent ?? ""), null, { timeout: 15000 });
const pills = (page) => page.evaluate(() => Object.fromEntries([...document.querySelectorAll(".src-pill")].map((b) => [b.dataset.kind, b.querySelector(".src-state").textContent])));
async function logRows(page) {
  await page.evaluate(() => { const b = document.querySelector('.dock [data-view="logs"]'); if (b.getAttribute("aria-pressed") !== "true") b.click(); });
  await page.waitForSelector(".persist-line");
  return page.evaluate(() => [...document.querySelectorAll("#panel-body .log-list li")].map((li) => ({
    text: li.textContent, restored: li.dataset.restored === "true", divider: li.classList.contains("log-divider") })));
}
async function persistText(page) {
  await page.evaluate(() => { const b = document.querySelector('.dock [data-view="logs"]'); if (b.getAttribute("aria-pressed") !== "true") b.click(); });
  await page.waitForSelector(".persist-line span", { timeout: 3000 }).catch(() => null);
  return page.evaluate(() => document.querySelector(".persist-line span")?.textContent ?? null);
}
// Press "Clear saved data", then confirm.
async function clearSaved(page) {
  await logRows(page);
  await page.click(".persist-line button");
  await page.waitForFunction(() => /Confirm/.test(document.querySelector(".persist-line button").textContent));
  await page.click(".persist-line button");
}
const hasLog = async (page, re) => (await logRows(page)).some((r) => re.test(r.text));
const ui = (page) => page.evaluate(() => ({
  layer: document.querySelector('#layer-group [aria-checked="true"]')?.dataset.layer,
  view: document.querySelector('.dock [aria-pressed="true"]')?.dataset.view,
  sky: document.querySelector('#sky-mode [aria-checked="true"]')?.dataset.sky,
}));
const events = (store, p = MAIN) => store.docs.get(p)?.events ?? [];
const sessionsIn = (store) => new Set(events(store).map((e) => e.uid.split(":")[0]));

async function test(name, fn) {
  if (ONLY.length && !ONLY.includes(name)) return;
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`PASS ${name} (${Date.now() - t0} ms)`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - t0, err: err.message });
    console.log(`FAIL ${name}: ${err.message}`);
  }
}

// A first visit that reads all three connectors, changes the view and gets saved.
async function firstVisit(store, opts = {}) {
  const ctx = await newContext(browser, store, opts);
  const { page, errors } = await open(ctx);
  await readsDone(page);
  await page.click('#layer-group [data-layer="freshness"]');
  await page.click('#sky-mode [data-sky="auto"]');
  await page.click('.dock [data-view="logs"]');
  await until(() => store.docs.get(MAIN)?.sources?.slack);
  await sleep(600);
  return { ctx, page, errors };
}

const TEST_FEED = (minutesAgo) => {
  const now = Date.now();
  const iso = (m) => new Date(now - m * 60_000).toISOString();
  const ids = ["ceo", "strategy", "research", "billing", "marketing", "sales", "seo", "finance", "support", "ops", "security", "content", "product", "dev", "legal", "compliance"];
  return {
    schema_version: 1, generated_at: iso(minutesAgo), source: "test://agent-city/feed",
    agents: ids.map((id) => ({ id, name: id.toUpperCase(), zone: ["legal", "compliance"].includes(id) ? "onDemand" : ids.indexOf(id) < 7 ? "core" : "operations",
      enabled: true, cron: null, cron_time_zone: "America/Toronto", expected_every_seconds: ["legal", "compliance"].includes(id) ? null : 1800 })),
    evidence: ids.map((id) => ({ agent_id: id, last_run: iso(minutesAgo + 5), last_success: iso(minutesAgo + 5), failure_count: 0, run_state: "idle",
      source: "test://agent-city/" + id, recent_outputs: [], history: [] })),
  };
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  site = await serve(ROOT);
  browser = await launch();
  console.log(`site: ${ROOT}`);

  await test("hidden-sheets-stay-hidden", async () => {
    const ctx = await newContext(browser, new DocStore(), {});
    const { page } = await open(ctx);
    await readsDone(page);
    const d = await page.evaluate(() => ["#panel", "#inspector"].map((s) => getComputedStyle(document.querySelector(s)).display));
    assert(d.every((x) => x === "none"), `hidden panel/inspector displayed: ${d}`);
    await ctx.close();
  });

  await test("connecting-is-not-an-error", async () => {
    const ctx = await newContext(browser, new DocStore(), { useDelayMs: { mcp: 2500 } });
    const { page } = await open(ctx);
    await sleep(800);
    const p = await pills(page);
    assert(/connecting/.test(p.gmail) && /connecting/.test(p.stripe) && /connecting/.test(p.slack), `pills while connecting: ${JSON.stringify(p)}`);
    assert(/no adapter/.test(p.gumroad) && /no adapter/.test(p.github), "gumroad/github should stay unconfigured");
    const badge = await page.evaluate(() => document.querySelector("#alert-count").textContent);
    assert(badge === "3", `alert badge while connecting should count only real problems (3), got ${badge}`);
    await readsDone(page);
    await ctx.close();
  });

  await test("no-bridge-shows-error-and-explains", async () => {
    const ctx = await newContext(browser, new DocStore(), { noMcp: true });
    const { page } = await open(ctx);
    await until(async () => /no adapter/.test((await pills(page)).gmail), 5000);
    const rows = await logRows(page);
    assert(rows.some((r) => /connectors did not answer/.test(r.text)), "log should explain the missing connectors");
    await ctx.close();
  });

  await test("refresh-restores-everything", async () => {
    const store = new DocStore();
    const { ctx, page } = await firstVisit(store);
    const before = await ui(page);
    const writesBefore = store.writes().length;
    const savedUids = events(store).map((e) => e.uid);
    assert(savedUids.length >= 5, `expected saved events, got ${savedUids.length}`);
    await page.close();
    // Reopen with a slow connector bridge so the saved state is visible before live reads.
    ctx.ctl.useDelayMs = { mcp: 3000 };
    const p2 = await ctx.newPage();
    const errs = watch(p2);
    await p2.goto(site.url, { waitUntil: "load" });
    await until(async () => /restored/i.test(await persistText(p2) ?? "") || (await logRows(p2)).some((r) => /Saved state restored/.test(r.text)), 8000);
    const after = await ui(p2);
    assert(after.layer === before.layer && after.sky === before.sky && after.view === "logs", `view settings not restored: ${JSON.stringify(after)} vs ${JSON.stringify(before)}`);
    const p = await pills(p2);
    assert(/saved/.test(p.gmail) && /saved/.test(p.stripe) && /saved/.test(p.slack), `saved readings not shown while connecting: ${JSON.stringify(p)}`);
    assert(!/read OK/.test(p.gmail + p.stripe + p.slack), `a saved reading was shown as read OK before any live read: ${JSON.stringify(p)}`);
    const rows = await logRows(p2);
    assert(rows.some((r) => r.divider) && rows.filter((r) => r.restored).length >= savedUids.length - 2, `restored log rows missing: ${rows.filter((r) => r.restored).length} of ${savedUids.length}`);
    assert(rows.some((r) => /Saved state restored: \d+ events, 3 source readings/.test(r.text)), "restore summary event missing");
    await readsDone(p2);
    const p3 = await pills(p2);
    assert(/read OK/.test(p3.gmail) && /read OK/.test(p3.slack), `live reads should replace saved readings: ${JSON.stringify(p3)}`);
    await until(() => store.writes().length > writesBefore);
    const sessions = sessionsIn(store);
    assert(sessions.size >= 2, `saved log should hold both visits, has ${sessions.size}`);
    assert(nonNoise(errs).length === 0, `console errors: ${nonNoise(errs)}`);
    await ctx.close();
  });

  await test("tab-close-and-reopen", async () => {
    const store = new DocStore();
    const { ctx, page } = await firstVisit(store);
    const uids = events(store).map((e) => e.uid);
    await page.close();
    const { page: p2 } = await open(ctx);
    await readsDone(p2);
    const rows = await logRows(p2);
    assert(rows.filter((r) => r.restored).length >= uids.length - 2, "events not restored in a new tab");
    assert((await ui(p2)).layer === "freshness", "layer not restored in a new tab");
    await ctx.close();
  });

  await test("browser-restart", async () => {
    const store = new DocStore();
    const { ctx } = await firstVisit(store);
    const state = await ctx.storageState();
    await ctx.close();
    await browser.close();
    browser = await launch();
    const ctx2 = await newContext(browser, store, {}, { storageState: state });
    const { page } = await open(ctx2);
    await readsDone(page);
    const u = await ui(page);
    assert(u.layer === "freshness" && u.sky === "auto" && u.view === "logs", `settings after restart: ${JSON.stringify(u)}`);
    assert((await logRows(page)).some((r) => r.restored), "events not restored after a browser restart");
    await ctx2.close();
  });

  await test("other-device-gets-saved-data-not-view-settings", async () => {
    const store = new DocStore();
    const { ctx } = await firstVisit(store);
    await ctx.close();
    const ctx2 = await newContext(browser, store, {}, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const { page, errors } = await open(ctx2);
    await readsDone(page);
    const u = await ui(page);
    assert(u.layer === "verdict", "view settings are per browser and should not follow to a new device");
    assert((await logRows(page)).some((r) => r.restored), "saved events should follow the person to another device");
    assert(nonNoise(errors).length === 0, `console errors: ${nonNoise(errors)}`);
    await ctx2.close();
  });

  await test("db-unavailable-degrades", async () => {
    const store = new DocStore();
    const ctx = await newContext(browser, store, { noDb: true });
    const { page, errors } = await open(ctx);
    await readsDone(page);
    await page.click('#layer-group [data-layer="xray"]');
    await until(async () => /unavailable/.test(await persistText(page) ?? ""), 5000);
    await sleep(600);
    await page.reload({ waitUntil: "load" });
    await readsDone(page);
    assert((await ui(page)).layer === "xray", "browser view settings should still be kept without db");
    assert(store.calls.length === 0, "no db calls expected");
    assert(nonNoise(errors).length === 0, `console errors: ${nonNoise(errors)}`);
    await ctx.close();
  });

  await test("signed-out-has-no-private-space", async () => {
    const store = new DocStore();
    const ctx = await newContext(browser, store, { uidNull: true });
    const { page } = await open(ctx);
    await readsDone(page);
    await until(async () => /no signed-in identity/.test(await persistText(page) ?? ""), 5000);
    assert(store.writes().length === 0, "must not write without an identity");
    await ctx.close();
  });

  for (const [code, expect, attempts] of [["invalid_argument", /saving refused/, 1], ["quota_exceeded", /storage full/, 1]]) {
    await test(`write-refused-${code}`, async () => {
      const store = new DocStore();
      const ctx = await newContext(browser, store, { dbSetFail: code });
      const { page } = await open(ctx);
      await readsDone(page);
      await until(async () => expect.test(await persistText(page) ?? ""), 8000);
      await page.click('.dock [data-view="city"]');
      await page.click("#reread-btn");
      await sleep(4000);
      const refused = store.calls.filter((c) => c.op === "set-refused").length;
      assert(refused === attempts, `expected ${attempts} refused attempt, saw ${refused} (no retry loop allowed)`);
      assert((await logRows(page)).some((r) => /Saving stopped/.test(r.text)), "the stop must be logged");
      await ctx.close();
    });
  }

  await test("write-unavailable-retries-once-then-backs-off", async () => {
    const store = new DocStore();
    const ctx = await newContext(browser, store, { dbSetFail: "unavailable" });
    const { page } = await open(ctx);
    await readsDone(page);
    await sleep(6000);
    const refused = store.calls.filter((c) => c.op === "set-refused").length;
    assert(refused === 2, `expected one try and one retry, saw ${refused}`);
    assert(/delayed/.test(await persistText(page) ?? ""), "the delay must be visible");
    await ctx.close();
  });

  await test("no-write-before-definitive-read", async () => {
    const store = new DocStore();
    const old = Date.now() - 3600_000;
    store.docs.set(MAIN, { schema: 1, saved_at: new Date(old).toISOString(), writer: "s-old",
      sources: { gmail: { kind: "gmail", as_of: new Date(old).toISOString(), mode: "live", metrics: { unread_inbox_threads: 9 } } },
      events: [{ uid: "s-old:1", at: old, kind: "source", text: "Gmail: read OK", level: "ok", source: "gmail" },
        { uid: "s-old:2", at: old + 1000, kind: "feed", text: "An older event", level: "info" }] });
    const ctx = await newContext(browser, store, { dbCachedFirst: "empty", dbDefinitiveDelayMs: 4000 });
    const { page } = await open(ctx);
    await readsDone(page);
    await sleep(2500);
    assert(store.writes().length === 0, `wrote ${store.writes().length} time(s) before the definitive read`);
    await until(() => store.writes().length > 0, 10000);
    const saved = events(store).map((e) => e.uid);
    assert(saved.includes("s-old:1") && saved.includes("s-old:2"), "the earlier saved events were lost by the first write");
    assert(saved.some((u) => !u.startsWith("s-old")), "new events missing from the merged save");
    assert(store.docs.get(MAIN).sources.gmail.metrics.unread_inbox_threads === 5, "the newer live reading should win the merge");
    const rows = await logRows(page);
    assert(rows.some((r) => r.restored && /An older event/.test(r.text)), "older event not restored on screen");
    await ctx.close();
  });

  await test("store-never-answers", async () => {
    const store = new DocStore();
    const ctx = await newContext(browser, store, { dbNeverAnswer: true });
    const { page, errors } = await open(ctx);
    await readsDone(page);
    await until(async () => /can't be reached yet/.test(await persistText(page) ?? ""), 13000);
    assert(store.writes().length === 0, "no writes while the store has not answered");
    await clearSaved(page);
    await until(() => hasLog(page, /Saved data was not cleared: the saved state has not loaded yet/), 5000);
    assert(store.writes().length === 0, "clearing wrote to a store that has not answered");
    assert(nonNoise(errors).length === 0, `console errors: ${nonNoise(errors)}`);
    await ctx.close();
  });

  await test("fixture-mode-never-saves", async () => {
    const store = new DocStore();
    const ctx = await newContext(browser, store, {});
    const { page } = await open(ctx, "?fixture=partial");
    await sleep(3000);
    assert(store.calls.length === 0, `fixture mode touched the store ${store.calls.length} time(s)`);
    await logRows(page);
    assert(/Test data is never saved/.test(await persistText(page) ?? ""), "off state not shown");
    await ctx.close();
  });

  await test("idle-means-no-writes", async () => {
    const store = new DocStore();
    const ctx = await newContext(browser, store, {});
    const { page } = await open(ctx);
    await readsDone(page);
    await until(() => store.writes().length >= 1);
    await sleep(2500);
    const n = store.writes().length;
    await page.mouse.move(600, 500);
    await page.mouse.move(700, 520);
    await sleep(8000);
    assert(store.writes().length === n, `idle page wrote ${store.writes().length - n} more time(s)`);
    await ctx.close();
  });

  await test("two-tabs-merge-their-logs", async () => {
    const store = new DocStore();
    const ctx = await newContext(browser, store, {});
    const a = await open(ctx);
    await readsDone(a.page);
    const b = await open(ctx);
    await readsDone(b.page);
    await a.page.click("#reread-btn");
    await sleep(500);
    await b.page.click("#reread-btn");
    await until(() => sessionsIn(store).size >= 2, 10000);
    await sleep(2500);
    assert(sessionsIn(store).size >= 2, "one tab overwrote the other's log");
    await ctx.close();
  });

  await test("clear-saved-data", async () => {
    const store = new DocStore();
    const { ctx, page } = await firstVisit(store);
    const oldUids = new Set(events(store).map((e) => e.uid));
    await page.reload({ waitUntil: "load" });
    await readsDone(page);
    await clearSaved(page);
    await until(() => store.docs.get(MAIN)?.clear && store.docs.get(FEED)?.clear && !events(store).some((e) => oldUids.has(e.uid)), 5000);
    const mark = store.docs.get(MAIN).clear;
    assert(store.docs.get(FEED).clear.gen === mark.gen, "the two documents carry different clear markers");
    assert(Object.values(store.docs.get(MAIN).sources ?? {}).every((r) => Date.parse(r.as_of) > mark.at), "readings from before the clear are still saved");
    const ls = await page.evaluate(() => localStorage.getItem("agent-city.view.v1"));
    assert(ls === null, "browser view settings not cleared");
    const rows = await logRows(page);
    assert(!rows.some((r) => r.restored), "restored rows still on screen after clearing");
    await sleep(2500);
    await page.reload({ waitUntil: "load" });
    await readsDone(page);
    await sleep(500);
    const after = events(store).map((e) => e.uid);
    assert(!after.some((u) => oldUids.has(u)), "events from before the clear were saved again");
    assert((await ui(page)).layer === "verdict", "view settings came back after clearing");
    await ctx.close();
  });

  await test("clear-sticks-across-tabs", async () => {
    const store = new DocStore();
    const ctx = await newContext(browser, store, {});
    const a = await open(ctx);
    await readsDone(a.page);
    await until(() => store.docs.get(MAIN)?.sources?.slack);
    const b = await open(ctx);
    await readsDone(b.page);
    await sleep(2500);
    const before = new Set(events(store).map((e) => e.uid));
    assert(before.size > 0, "nothing was saved before the clear");
    await clearSaved(a.page);
    await until(() => store.docs.get(MAIN)?.clear, 5000);
    await until(() => hasLog(b.page, /cleared in another view/), 6000);
    assert(!(await logRows(b.page)).some((r) => r.restored), "the other tab still shows rows restored from before the clear");
    await b.page.click("#reread-btn");
    await readsDone(b.page);
    await sleep(4000);
    const after = events(store).map((e) => e.uid);
    const back = after.filter((u) => before.has(u));
    assert(back.length === 0, `${back.length} event(s) from before the clear were saved again by the other tab`);
    assert(after.length > 0 && Object.keys(store.docs.get(MAIN).sources ?? {}).length > 0, "the other tab's activity after the clear was not saved");
    await ctx.close();
  });

  await test("stale-save-after-clear-is-repaired", async () => {
    const store = new DocStore();
    const { ctx, page } = await firstVisit(store);
    const stale = JSON.parse(JSON.stringify(store.docs.get(MAIN)));
    const oldUids = new Set(stale.events.map((e) => e.uid));
    await clearSaved(page);
    await until(() => store.docs.get(MAIN)?.clear, 5000);
    const mark = store.docs.get(MAIN).clear;
    await sleep(1000);
    // A save from a view that had not seen the clear lands after it.
    store.handle("set", MAIN, stale);
    await until(() => {
      const d = store.docs.get(MAIN);
      return d?.clear?.gen === mark.gen && !(d.events ?? []).some((e) => oldUids.has(e.uid));
    }, 8000);
    const d = store.docs.get(MAIN);
    assert(Object.values(d.sources ?? {}).every((r) => Date.parse(r.as_of) > mark.at), "readings from before the clear came back");
    await ctx.close();
  });

  await test("newer-save-is-never-cleared", async () => {
    const store = new DocStore();
    store.handle("set", MAIN, { schema: 2, saved_at: new Date().toISOString(), writer: "s-later", sources: {}, events: [], note: "written by a later version" });
    const ctx = await newContext(browser, store, {});
    const { page, errors } = await open(ctx);
    await until(async () => /left untouched/.test(await persistText(page) ?? ""), 8000);
    const writesBefore = store.writes().length;
    await clearSaved(page);
    await until(() => hasLog(page, /Saved data was not cleared: it comes from a newer version/), 5000);
    assert(store.docs.get(MAIN).schema === 2 && store.docs.get(MAIN).note === "written by a later version", "data from a newer version was overwritten");
    assert(store.writes().length === writesBefore, `clearing wrote ${store.writes().length - writesBefore} time(s)`);
    assert(nonNoise(errors).length === 0, `console errors: ${nonNoise(errors)}`);
    await ctx.close();
  });

  await test("connector-error-keeps-last-good", async () => {
    const store = new DocStore();
    const { ctx, page } = await firstVisit(store);
    const saved = store.docs.get(MAIN).sources.gmail;
    assert(saved?.metrics?.unread_inbox_threads === 5, `the first visit should save 5 unread threads, saved ${JSON.stringify(saved?.metrics)}`);
    await page.close();
    ctx.ctl.mcpErrorResult = { Gmail: "Permission denied" };
    const writesBefore = store.writes().length;
    const { page: p2, errors } = await open(ctx);
    await until(async () => /retry/.test((await pills(p2)).gmail ?? ""), 15000);
    const p = await pills(p2);
    assert(!/read OK/.test(p.gmail), `an error reply was shown as a good read: ${p.gmail}`);
    await until(() => store.writes().length > writesBefore, 8000);
    await sleep(2500);
    const after = store.docs.get(MAIN).sources.gmail;
    assert(after?.metrics?.unread_inbox_threads === 5 && after.as_of === saved.as_of, `the saved Gmail reading was replaced: ${JSON.stringify(after?.metrics)}`);
    assert(nonNoise(errors).length === 0, `console errors: ${nonNoise(errors)}`);
    await ctx.close();
  });

  await test("feed-history-survives-reload", async () => {
    const store = new DocStore();
    const feedJson = TEST_FEED(1);
    const ctx = await newContext(browser, store, {});
    await ctx.addInitScript((feed) => { window.AgentCityConfig = { loadSnapshot: async () => feed }; }, feedJson);
    const { page } = await open(ctx);
    await until(async () => /latest · 1 read/.test(await page.textContent("#scrubber-label")), 10000);
    await until(() => (store.docs.get(FEED)?.entries ?? []).length === 1, 8000);
    await page.close();
    const ctx2 = await newContext(browser, store, {});
    await ctx2.addInitScript((feed) => { window.AgentCityConfig = { loadSnapshot: () => new Promise((r) => setTimeout(() => r(feed), 4000)) }; }, TEST_FEED(0));
    const { page: p2, errors } = await open(ctx2);
    await until(async () => /SAVED/.test(await p2.textContent("#fresh-badge")), 6000);
    const label = await p2.textContent("#runtime-label");
    assert(/saved snapshot/.test(label), `runtime label should say saved: ${label}`);
    await until(async () => /latest · 2 read/.test(await p2.textContent("#scrubber-label")), 12000);
    assert(!/SAVED/.test(await p2.textContent("#fresh-badge")), "badge still says saved after a live read");
    assert(nonNoise(errors).length === 0, `console errors: ${nonNoise(errors)}`);
    await ctx.close();
    await ctx2.close();
  });

  await test("phone-and-desktop-render", async () => {
    const store = new DocStore();
    const { ctx } = await firstVisit(store);
    await ctx.close();
    for (const [name, opts] of [["phone", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }], ["desktop", {}]]) {
      const c = await newContext(browser, store, {}, opts);
      const { page, errors } = await open(c);
      await readsDone(page);
      await sleep(900);
      await page.screenshot({ path: path.join(OUT, `new-${name}.png`) });
      await logRows(page);
      await sleep(300);
      await page.screenshot({ path: path.join(OUT, `new-${name}-logs.png`) });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert(!overflow, `${name}: horizontal overflow`);
      assert(nonNoise(errors).length === 0, `${name}: console errors ${nonNoise(errors)}`);
      await c.close();
    }
  });

  await browser.close();
  site.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  fs.writeFileSync(path.join(OUT, "suite-results.json"), JSON.stringify(results, null, 2));
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
