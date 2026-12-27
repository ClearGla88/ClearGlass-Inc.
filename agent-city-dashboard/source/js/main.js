import { createStore, deriveCity } from "./core/store.js";
import { adaptersFromConfig, DEFAULT_TIMEOUT_MS } from "./adapters/index.js";
import { fixtureAdapters, FIXTURE_NAMES } from "./adapters/fixtures.js";
import { connectorBridge, connectorAdapters, CONNECTOR_KINDS } from "./adapters/connectors.js";
import { startPersistence } from "./core/persist.js";
import { loadPrefs, savePrefs, clearPrefs, cleanPrefs } from "./core/prefs.js";
import { CityRenderer } from "./render/city.js";
import { SkyClock, formatHour } from "./core/environment.js";
import { Hud } from "./ui/hud.js";
import { Inspector } from "./ui/inspector.js";
import { Panels } from "./ui/panels.js";
import { Palette } from "./ui/palette.js";
import { h, $, replace } from "./ui/dom.js";
import { VERDICTS } from "./core/freshness.js";
import { ROSTER } from "./core/roster.js";
async function loadConfig() {
let fileConfig = {};
try {
const res = await fetch("config.json", { cache: "no-store", credentials: "same-origin" });
if (res.ok) fileConfig = await res.json();
} catch {
fileConfig = {};
}
try {
await import(new URL("../config.js", import.meta.url).href);
} catch {
}
const pageConfig = window.AgentCityConfig && typeof window.AgentCityConfig === "object" ? window.AgentCityConfig : {};
return {
...fileConfig,
...pageConfig,
sources: { ...(fileConfig.sources ?? {}), ...(pageConfig.sources ?? {}) },
adapters: { ...(pageConfig.adapters ?? {}) },
};
}
function showFatal(err) {
const box = $("#city-error");
$("#city-error-text").textContent = `Start-up failed: ${err?.message ?? err}`;
box.hidden = false;
}
async function boot() {
const config = await loadConfig();
const params = new URLSearchParams(location.search);
const fixture = params.get("fixture");
let adapters;
let mode = "real";
let configErrors = [];
if (fixture && FIXTURE_NAMES.includes(fixture)) {
adapters = fixtureAdapters(fixture);
mode = `fixture:${fixture}`;
} else {
const built = adaptersFromConfig(config);
adapters = { feed: built.feed, sources: built.sources };
configErrors = built.errors;
if (fixture) configErrors.push(`unknown fixture "${fixture}" ignored (use ${FIXTURE_NAMES.join(", ")})`);
}
const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs >= 1000 ? config.timeoutMs
: fixture ? 4000 : DEFAULT_TIMEOUT_MS;
const bridge = mode === "real" && typeof window.claude?.use === "function";
const connecting = bridge ? CONNECTOR_KINDS.filter((k) => !adapters.sources?.[k]) : [];
const store = createStore({ adapters, mode, timeZone: config.timeZone || "America/Toronto", timeoutMs, configErrors, connecting });
const app = new App(store);
app.start();
app.restorePrefs(loadPrefs());
if (mode === "real") app.persistence = startPersistence(store, { session: store.getState().session });
else store.setPersist({ status: "off", detail: "test data is never saved" });
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") app.flush(); });
window.addEventListener("pagehide", () => { app.flush(); app.destroy(); }, { once: true });
store.rereadAll();
if (Number.isFinite(config.autoRereadMinutes) && config.autoRereadMinutes >= 1) {
app.autoTimer = setInterval(() => { if (document.visibilityState === "visible") store.rereadAll(); }, config.autoRereadMinutes * 60_000);
}
const hash = location.hash;
if (hash === "#console" || hash === "#console-mock" || config.console?.enabled === true) {
Promise.all([import("./telemetry/index.js"), import("./ui/paletteConsole.js")])
.then(([t, c]) => { c.installConsole(app.palette); return t.startConsoleTelemetry({ config, appStore: store, banner: $("#fixture-banner"), log: (text) => store.log("telemetry", text) }); })
.then((api) => { if (api) app.palette.setConsole(api); })
.catch((err) => store.log("telemetry", `Telemetry did not start: ${err?.message ?? err}`, { level: "bad" }));
}
if (mode === "real") {
connectorBridge().then((mcp) => {
if (!mcp) {
if (connecting.length) {
store.setConnecting(connecting, false);
store.log("config", `claude.ai connectors did not answer in this view: ${connecting.map((k) => k[0].toUpperCase() + k.slice(1)).join(", ")} shown as error · no adapter configured.`, { level: "warn" });
}
return;
}
let attached = 0;
for (const [kind, adapter] of Object.entries(connectorAdapters(mcp, timeoutMs))) if (store.attachSource(kind, adapter)) attached += 1;
if (attached && !app.autoTimer) {
app.autoTimer = setInterval(() => { if (document.visibilityState === "visible") store.rereadAll(); }, 5 * 60_000);
}
});
}
}
class App {
constructor(store) {
this.store = store;
if (navigator.connection?.saveData) document.documentElement.classList.add("cg-calm");
this.view = "city";
this.raf = 0;
this.city = null;
this.hoverInfo = null;
this.tip = $("#tower-tip");
this.announceEl = $("#announce");
this.hud = new Hud(store, {
onSourceRetry: (k) => store.readSource(k),
onOpenView: (v) => this.openView(v),
onSelectAgent: (id) => this.selectAgent(id, { open: true }),
});
this.hud.requestRender = () => this.render();
this.inspector = new Inspector(store, {
onClose: () => this.closeInspector(),
onSelect: (id) => this.selectAgent(id, { open: true, focusCamera: true }),
onFocusTower: (id) => this.renderer?.focusTower(id),
onOpenSource: (k) => this.openSource(k),
});
this.panels = new Panels(store, {
onSelect: (id) => this.selectAgent(id, { open: true, focusCamera: true }),
onSourceRetry: (k) => store.readSource(k),
onClose: () => this.openView("city"),
onClearSaved: () => this.clearSaved(),
});
this.palette = new Palette({
getCity: () => this.city,
getState: () => this.store.getState(),
onAgent: (id) => this.selectAgent(id, { open: true, focusCamera: true, focusInspector: true }),
onSource: (k) => this.openSource(k),
onView: (v) => this.openView(v),
onLayer: (l) => store.setLayer(l),
onFilter: (f) => store.setFilter(f),
onReread: () => store.rereadAll(),
onRetrySource: (k) => store.readSource(k),
});
this.createRenderer();
this.buildTowerList();
this.onKey = this.onKey.bind(this);
document.addEventListener("keydown", this.onKey);
$("#palette-btn").addEventListener("click", () => this.palette.open());
$("#city-error-retry").addEventListener("click", () => this.restartRenderer());
this.onResize = () => this.render();
window.addEventListener("resize", this.onResize);
this.onWinError = (ev) => store.log("error", `Page error: ${ev.message ?? ev.error?.message ?? "unknown"}`, { level: "bad" });
this.onRejection = (ev) => store.log("error", `Unhandled: ${ev.reason?.message ?? String(ev.reason)}`, { level: "bad" });
window.addEventListener("error", this.onWinError);
window.addEventListener("unhandledrejection", this.onRejection);
this.unsub = store.subscribe(() => this.render());
}
createRenderer() {
try {
this.renderer = new CityRenderer($("#city-canvas"), {
onHover: (id, info) => this.onHover(id, info),
onSelect: (id, opts) => this.selectAgent(id, opts),
onActivate: (id) => this.selectAgent(id, { open: true, focusInspector: true }),
onSourceClick: (k) => this.openSource(k),
onError: (err) => this.rendererFailed(err),
announce: (t) => this.announce(t),
});
this.skyClock ??= this.createSkyControls();
this.renderer.sky = this.skyClock;
this.renderer.start();
$("#city-error").hidden = true;
} catch (err) {
this.rendererFailed(err);
}
}
createSkyControls() {
const sky = new SkyClock({ mode: "live" });
const modeBtns = [...document.querySelectorAll("#sky-mode [data-sky]")];
const range = $("#sky-hour"), pause = $("#sky-pause"), label = $("#sky-label");
const sync = () => {
for (const b of modeBtns) b.setAttribute("aria-checked", String(b.dataset.sky === sky.mode));
pause.disabled = sky.mode !== "auto";
pause.setAttribute("aria-pressed", String(sky.paused));
const h = sky.hour();
if (document.activeElement !== range) range.value = String(Math.round(h * 4) / 4);
const where = sky.mode === "live" ? "Toronto" : sky.mode === "auto" ? (sky.paused ? "paused" : "4-min day") : "set";
label.textContent = `${formatHour(h)} · ${where}`;
range.setAttribute("aria-valuetext", formatHour(h));
};
for (const b of modeBtns) b.addEventListener("click", () => { sky.setMode(b.dataset.sky); sync(); this.renderer?.invalidate(); });
range.addEventListener("input", () => { sky.setHour(Number(range.value)); sync(); this.renderer?.invalidate(); });
pause.addEventListener("click", () => { sky.paused = !sky.paused; sync(); this.renderer?.invalidate(); });
this.skySync = sync;
sync();
return sky;
}
rendererFailed(err) {
console.error(err);
this.renderer?.destroy();
this.renderer = null;
$("#city-error-text").textContent = String(err?.message ?? err);
$("#city-error").hidden = false;
this.store.log("error", `City renderer stopped: ${err?.message ?? err}`, { level: "bad" });
}
restartRenderer() {
this.store.log("error", "Restarting the city renderer.");
this.createRenderer();
this.render();
}
start() {
this.clock = setInterval(() => {
this.store.tick();
this.render();
this.renderer?.skyTick();
this.skySync?.();
}, 1000);
this.render();
}
restorePrefs(p) {
if (!p) return;
this.store.setLayer(p.layer);
this.store.setFilter(p.filter, { silent: true });
const sky = this.skyClock;
if (sky) {
if (p.sky.mode === "manual") sky.setHour(p.sky.hour);
else sky.setMode(p.sky.mode);
sky.paused = p.sky.mode === "auto" && p.sky.paused;
this.skySync?.();
this.renderer?.invalidate();
}
if (p.view !== "city") this.openView(p.view);
if (p.inspectorOpen && p.selection) this.selectAgent(p.selection, { open: true });
this.prefsKey = JSON.stringify(cleanPrefs(this.currentPrefs()));
}
currentPrefs() {
const st = this.store.getState();
const sky = this.skyClock;
return { layer: st.layer, filter: st.filter, view: this.view, selection: st.selection, inspectorOpen: this.inspector.open,
sky: sky ? { mode: sky.mode, hour: sky.mode === "manual" ? sky.manualHour : 12, paused: sky.paused } : undefined };
}
savePrefsSoon() {
const key = JSON.stringify(cleanPrefs(this.currentPrefs()));
if (key === this.prefsKey) return;
this.prefsKey = key;
clearTimeout(this.prefsTimer);
this.prefsTimer = setTimeout(() => { this.prefsTimer = 0; savePrefs(JSON.parse(key)); }, 400);
}
flush() {
if (this.prefsTimer) { clearTimeout(this.prefsTimer); this.prefsTimer = 0; savePrefs(cleanPrefs(this.currentPrefs())); }
this.persistence?.flush();
}
async clearSaved() {
clearTimeout(this.prefsTimer);
this.prefsTimer = 0;
clearPrefs();
this.prefsKey = JSON.stringify(cleanPrefs(this.currentPrefs()));
if (this.persistence) return this.persistence.clear();
this.store.log("persist", "Browser view settings cleared. Nothing else was saved in this view.", { level: "ok" });
return true;
}
destroy() {
this.persistence?.stop();
clearTimeout(this.prefsTimer);
clearInterval(this.clock);
clearInterval(this.autoTimer);
cancelAnimationFrame(this.raf);
this.unsub?.();
this.renderer?.destroy();
this.store.destroy();
document.removeEventListener("keydown", this.onKey);
window.removeEventListener("resize", this.onResize);
window.removeEventListener("error", this.onWinError);
window.removeEventListener("unhandledrejection", this.onRejection);
}
render() {
if (this.raf) return;
this.raf = requestAnimationFrame(() => {
this.raf = 0;
const state = this.store.getState();
const now = Date.now();
let city;
try {
city = deriveCity(state, now);
} catch (err) {
this.store.log("error", `Could not derive city state: ${err.message}`, { level: "bad" });
return;
}
this.city = city;
this.guard("HUD", () => this.hud.render(state, city, now));
this.guard("Inspector", () => this.inspector.render(state, city, now));
this.guard("Panel", () => this.panels.render(state, city, now));
this.guard("Tower list", () => this.updateTowerList(city));
const insets = this.guard("Layout", () => this.insets()) ?? { top: 0, bottom: 0, left: 0, right: 0 };
this.renderer?.setData(city, { layer: state.layer, filter: state.filter, selection: state.selection, hover: state.hover, insets });
if (this.hoverInfo) this.positionTip(city);
this.guard("Palette", () => this.palette.refresh());
this.guard("Prefs", () => this.savePrefsSoon());
});
}
guard(label, fn) {
try {
return fn();
} catch (err) {
console.error(err);
if (!this.guardLogged?.has(label)) {
(this.guardLogged ??= new Set()).add(label);
this.store.log("error", `${label} failed to render: ${err.message}. Other panels keep working.`, { level: "bad" });
}
return undefined;
}
}
insets() {
const base = this.hud.layout();
const wide = window.innerWidth >= 1024;
const right = wide && this.inspector.open ? $("#inspector").getBoundingClientRect().width + 20 : 0;
const left = wide && this.view !== "city" ? $("#panel").getBoundingClientRect().width + 20 : 0;
const bottom = !wide && this.inspector.open ? Math.max(base.bottom, window.innerHeight - $("#inspector").getBoundingClientRect().top) : base.bottom;
return { top: base.top, bottom, left, right };
}
selectAgent(id, { open = false, focusCamera = false, focusInspector = false, keyboard = false } = {}) {
this.store.select(id);
if (!id) {
if (this.inspector.open) this.closeInspector(false);
return;
}
const a = this.city?.agents.find((x) => x.id === id);
if (keyboard && a) this.announce(`${a.name}, ${VERDICTS[a.verdict].label}. ${a.reason}. Press Enter to open.`);
if (open) {
this.inspector.show(id, { focus: focusInspector });
if (window.innerWidth < 1024 && this.view !== "city") this.openView("city", { keepInspector: true });
}
if (focusCamera) requestAnimationFrame(() => this.renderer?.focusTower(id));
this.render();
}
closeInspector(returnFocus = true) {
this.inspector.hide();
this.store.select(null);
if (returnFocus) $("#city-canvas").focus();
this.render();
}
openSource(kind) {
const btn = document.querySelector(`.src-pill[data-kind="${kind}"]`);
if (btn && this.hud.popoverKind !== kind) this.hud.togglePopover(kind, btn);
}
openView(view, { keepInspector = false } = {}) {
this.view = view;
this.hud.setView(view);
if (view === "city") this.panels.hide();
else {
if (window.innerWidth < 1024 && !keepInspector && this.inspector.open) this.closeInspector(false);
this.panels.show(view);
}
this.render();
}
onHover(id, info) {
this.store.hover(id);
this.hoverInfo = info && (id || info.source) ? { id, ...info } : null;
if (!this.hoverInfo) this.tip.hidden = true;
this.render();
}
positionTip(city) {
const info = this.hoverInfo;
if (!info) return;
let title, lines;
if (info.id) {
const a = city.agents.find((x) => x.id === info.id);
title = `${VERDICTS[a.verdict].glyph} ${a.name}`;
lines = [`${VERDICTS[a.verdict].label} · ${a.reason}`, a.sourceIssues.length ? `⚠ ${a.sourceIssues.map((i) => i.text).join("; ")}` : null];
} else {
const s = city.sourceByKind[info.source];
title = s.title;
lines = [s.detail];
}
replace(this.tip, h("strong", {}, title), lines.filter(Boolean).map((l) => h("div", {}, l)));
this.tip.hidden = false;
this.tip.style.left = `${info.x}px`;
this.tip.style.top = `${info.y}px`;
}
buildTowerList() {
const ul = $("#tower-list");
this.towerButtons = {};
for (const r of ROSTER) {
const b = h("button", { type: "button", onclick: () => this.selectAgent(r.id, { open: true, focusCamera: true, focusInspector: true }) }, r.name);
this.towerButtons[r.id] = b;
ul.append(h("li", {}, b));
}
}
updateTowerList(city) {
for (const a of city.agents) {
const b = this.towerButtons[a.id];
const text = `${a.name} tower, ${a.zone === "onDemand" ? "on-demand" : a.zone} tier, ${VERDICTS[a.verdict].label}${a.sourceIssues.length ? ", source issue" : ""}`;
if (b.textContent !== text) b.textContent = text;
}
}
announce(text) {
this.announceEl.textContent = "";
requestAnimationFrame(() => { this.announceEl.textContent = text; });
}
onKey(e) {
const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
if ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey)) {
e.preventDefault();
this.palette.isOpen ? this.palette.close() : this.palette.open();
return;
}
if (e.key === "/" && !typing && !this.palette.isOpen) {
e.preventDefault();
this.palette.open();
return;
}
if (e.key === "Escape") {
if (this.palette.isOpen) return this.palette.close();
if (this.hud.popoverKind) return this.hud.closePopover(true);
if (this.inspector.open) return this.closeInspector();
if (this.view !== "city") return this.openView("city");
if (this.store.getState().filter) return this.store.setFilter(null);
}
if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey && document.activeElement?.id !== "city-canvas") {
const layers = { 1: "verdict", 2: "freshness", 3: "flows", 4: "ondemand", 5: "xray" };
if (layers[e.key]) this.store.setLayer(layers[e.key]);
}
}
}
boot().catch(showFatal);
