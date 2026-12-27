// Baseline: what the published version does on load and on reload.
"use strict";
const path = require("path");
const { serve, DocStore, launch, newContext, watch } = require("./harness.cjs");

const ROOT = path.resolve(process.argv[2] ?? path.join(__dirname, "..", "original"));
const OUT = path.join(__dirname, "out");

async function snapshotUi(page) {
  return page.evaluate(() => ({
    layer: document.querySelector('#layer-group [aria-checked="true"]')?.dataset.layer,
    view: document.querySelector('.dock [aria-pressed="true"]')?.dataset.view,
    sky: document.querySelector('#sky-mode [aria-checked="true"]')?.dataset.sky,
    pills: [...document.querySelectorAll(".src-pill")].map((b) => `${b.dataset.kind}:${b.querySelector(".src-state").textContent}`),
    resolver: document.querySelector("#resolver")?.textContent,
    ticker: [...document.querySelectorAll("#ticker-track .ticker-item")].map((t) => t.textContent),
    logItems: document.querySelectorAll("#panel-body .log-list li").length,
    scrubber: document.querySelector("#scrubber-label")?.textContent,
  }));
}

(async () => {
  require("fs").mkdirSync(OUT, { recursive: true });
  const site = await serve(ROOT);
  const browser = await launch();
  const store = new DocStore();
  const ctx = await newContext(browser, store, {});
  const page = await ctx.newPage();
  const errors = watch(page);
  const t0 = Date.now();
  await page.goto(site.url, { waitUntil: "load" });
  const early = await snapshotUi(page);
  await page.waitForFunction(() => /3 read OK/.test(document.querySelector("#resolver")?.textContent ?? ""), null, { timeout: 15000 });
  console.log(`load -> 3 sources read OK in ${Date.now() - t0} ms`);
  console.log("at first paint:", JSON.stringify(early.pills));
  // Change view state the way a person would.
  await page.click('#layer-group [data-layer="freshness"]');
  await page.click('#sky-mode [data-sky="auto"]');
  await page.click('.dock [data-view="logs"]');
  await page.waitForTimeout(400);
  const before = await snapshotUi(page);
  console.log("before reload:", JSON.stringify({ layer: before.layer, view: before.view, sky: before.sky, logItems: before.logItems, pills: before.pills }));
  await page.reload({ waitUntil: "load" });
  await page.waitForTimeout(300);
  const after = await snapshotUi(page);
  console.log("right after reload:", JSON.stringify({ layer: after.layer, view: after.view, sky: after.sky, pills: after.pills, ticker: after.ticker.length }));
  await page.click('.dock [data-view="logs"]');
  await page.waitForTimeout(300);
  const logsAfter = await snapshotUi(page);
  console.log(`log entries: before reload ${before.logItems}, after reload ${logsAfter.logItems}`);
  console.log("db calls made by this version:", store.calls.length);
  console.log("console errors:", errors.length ? errors : "none");
  // Phone view.
  const phone = await newContext(browser, new DocStore(), {}, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const p2 = await phone.newPage();
  const e2 = watch(p2);
  await p2.goto(site.url, { waitUntil: "load" });
  await p2.waitForFunction(() => /3 read OK/.test(document.querySelector("#resolver")?.textContent ?? ""), null, { timeout: 15000 });
  await p2.waitForTimeout(800);
  await p2.screenshot({ path: path.join(OUT, `baseline-phone-${path.basename(ROOT)}.png`) });
  const overflow = await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  console.log("phone: horizontal overflow:", overflow, "console errors:", e2.length ? e2 : "none");
  await browser.close();
  site.close();
})().catch((e) => { console.error(e); process.exit(1); });
