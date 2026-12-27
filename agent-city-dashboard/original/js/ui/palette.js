import { h, $, replace, trapFocus } from "./dom.js";
import { paletteModel, holdOrder, flatIds, connectionState, stateChanges } from "./paletteModel.js";
const RERANK_MS = 500;
export class Palette {
constructor({ getCity, getState, onAgent, onSource, onView, onLayer, onFilter, onReread, onRetrySource }) {
this.cb = { getCity, getState, onAgent, onSource, onView, onLayer, onFilter, onReread, onRetrySource };
this.console = null;
this.sigs = new Map();
this.pendingIds = new Set();
this.lastArrowAt = 0;
this.backdrop = $("#palette");
this.sheet = $("#palette .palette");
this.input = $("#palette-input");
this.list = $("#palette-list");
this.banner = $("#pal-banner");
this.conn = $("#pal-conn");
this.live = $("#pal-live");
this.order = [];
this.model = null;
this.activeId = null;
this.pointerDown = false;
this.counts = new Map();
this.release = null;
this.returnFocus = null;
this.input.addEventListener("input", () => { this.order = []; this.activeId = null; this.render({ user: true }); this.announceCount(); });
this.input.addEventListener("keydown", (e) => this.onKey(e));
this.backdrop.addEventListener("pointerdown", (e) => { if (e.target === this.backdrop) this.close(); });
this.list.addEventListener("click", (e) => {
const li = e.target.closest("[data-id]");
if (li) this.run(li.dataset.id);
});
this.list.addEventListener("pointerdown", () => { this.pointerDown = true; });
const up = () => { this.pointerDown = false; if (this.rerankPending) this.scheduleRerank(); };
this.list.addEventListener("pointerup", up);
this.list.addEventListener("pointercancel", up);
$("#pal-close").addEventListener("click", () => this.close());
this.banner.addEventListener("click", (e) => { if (e.target.closest("[data-retry]")) this.cb.onReread(); });
this.bindSwipe($("#pal-grip"));
}
get isOpen() {
return !this.backdrop.hidden;
}
open() {
this.returnFocus = document.activeElement;
this.backdrop.hidden = false;
this.input.value = "";
this.order = [];
this.activeId = null;
this.model = null;
this.pendingIds.clear();
this.unsubEntities = this.console?.entities.subscribeAll((ids) => this.onEntityChange(ids));
this.render();
this.release = trapFocus(this.backdrop);
const coarse = window.matchMedia("(hover: none) and (pointer: coarse)").matches;
requestAnimationFrame(() => (coarse ? this.sheet.focus({ preventScroll: true }) : this.input.focus()));
}
close() {
if (this.backdrop.hidden) return;
this.backdrop.hidden = true;
this.sheet.style.transform = "";
clearTimeout(this.rerankTimer);
this.rerankPending = false;
this.unsubEntities?.();
this.unsubEntities = null;
this.release?.();
this.release = null;
if (this.returnFocus?.isConnected) this.returnFocus.focus();
}
refresh() {
if (!this.isOpen) return;
if (this.console) { this.patchConsole(null); return; }
const before = this.model;
this.render({ hold: true });
const changes = stateChanges(before, this.model);
if (changes.length) this.say(changes.slice(0, 3).join(". "));
}
render({ hold = false, user = false } = {}) {
if (this.console) { this.renderConsole({ user }); return; }
const city = this.cb.getCity();
const state = this.cb.getState?.() ?? null;
const now = Date.now();
const fresh = paletteModel(city, this.input.value, now);
let model = fresh;
if (hold && this.order.length) {
model = holdOrder(fresh, this.order);
if (flatIds(model).join() !== flatIds(fresh).join()) this.scheduleRerank();
}
this.model = model;
this.order = flatIds(model);
this.renderConnection(state, city, now);
this.renderBanner(state, city);
this.renderRows(model, state, city);
}
scheduleRerank() {
this.rerankPending = true;
clearTimeout(this.rerankTimer);
this.rerankTimer = setTimeout(() => {
if (this.pointerDown || !this.isOpen) return;
this.rerankPending = false;
this.order = [];
const go = () => this.render();
const calm = document.documentElement.classList.contains("cg-calm") || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
if (document.startViewTransition && !calm) document.startViewTransition(go); else go();
}, RERANK_MS);
}
renderConnection(state, city, now) {
const c = connectionState(state, city, now);
this.conn.dataset.conn = c.id;
this.conn.style.setProperty("--freshness", String(c.freshness));
$(".pal-conn-text", this.conn).textContent = c.text;
}
renderBanner(state, city) {
const feed = state?.feed;
if (feed?.status === "failed") {
replace(this.banner, h("span", {}, `The agent feed could not be read: ${feed.error ?? "unknown error"}. Rows show the last state read.`),
h("button", { type: "button", class: "pal-retry", "data-retry": "" }, "Retry"));
this.banner.dataset.kind = "error";
this.banner.hidden = false;
} else if (feed && !feed.configured && !city?.simulated) {
replace(this.banner, h("span", {}, "No agent feed is connected yet, so no tower has been read. Sources marked Set up need an adapter."));
this.banner.dataset.kind = "info";
this.banner.hidden = false;
} else {
this.banner.hidden = true;
}
}
renderRows(model, state, city) {
const loading = state?.feed?.status === "reading" && !city?.feed && !this.input.value.trim();
const groups = [];
if (loading) {
groups.push(h("li", { role: "presentation", class: "pal-group" },
h("ul", { role: "group", "aria-label": "Loading", class: "pal-group-list" },
[0, 1, 2].map(() => h("li", { role: "presentation", class: "pal-row pal-skel", "aria-hidden": "true" },
h("span", { class: "pal-name" }, h("span", { class: "skel" })), h("span", { class: "pal-meta" }, h("span", { class: "skel short" })),
h("span", { class: "pal-tag" }, h("span", { class: "skel tiny" })))))));
}
for (const g of model.groups) {
const headId = `pal-g-${g.id}`;
groups.push(h("li", { role: "presentation", class: "pal-group" },
h("ul", { role: "group", "aria-labelledby": headId, class: "pal-group-list" },
h("li", { role: "presentation", class: "pal-gh", id: headId }, g.title, h("span", { class: "pal-gn" }, String(g.items.length))),
g.items.map((it) => this.row(it)))));
}
if (!model.total) {
const q = this.input.value.trim();
groups.push(h("li", { role: "presentation", class: "pal-empty" },
h("p", { class: "pal-empty-title" }, `Nothing matches “${q}”`),
h("p", {}, "Try a tower name like SALES, a source like Stripe, or a status like failed or stale.")));
}
const scroll = this.list.scrollTop;
replace(this.list, groups);
this.list.scrollTop = scroll;
if (!this.order.includes(this.activeId)) this.activeId = this.order[0] ?? null;
this.markActive(false);
this.animateCounts();
}
row(it) {
const prev = this.counts.get(it.id);
const countEl = Number.isFinite(it.count)
? h("span", { class: "pal-count", "data-n": String(it.count) }, h("span", { class: "sr-only" }, String(it.count)))
: null;
countEl?.style.setProperty("--n", String(Number.isFinite(prev) ? prev : it.count));
const li = h("li", {
role: "option", id: `pal-opt-${it.id}`, class: "pal-row", "aria-selected": "false",
dataset: { id: it.id, state: it.state, kind: it.kind },
},
h("span", { class: "pal-name" },
it.icon ? h("span", { class: "pal-ico", "aria-hidden": "true" }, it.icon) : null,
h("span", { class: "pal-label" }, it.label)),
h("span", { class: "pal-meta" },
it.meta ? h("span", { class: "pal-sub" }, it.meta) : null,
it.stateText ? h("span", { class: "pal-state", "data-state": it.state },
countEl ? [countEl, h("span", { "aria-hidden": "true" }, " now")] : it.stateText) : null,
it.chip ? h("span", { class: "pal-chip" }, it.chip) : null),
h("span", { class: "pal-tag" }, it.tag));
li.style.setProperty("view-transition-name", `pal-${it.id}`);
return li;
}
animateCounts() {
const els = [...this.list.querySelectorAll(".pal-count")];
requestAnimationFrame(() => {
for (const el of els) {
const n = Number(el.dataset.n);
el.style.setProperty("--n", String(n));
this.counts.set(el.closest("[data-id]").dataset.id, n);
}
});
}
markActive(scroll = true) {
for (const el of this.list.querySelectorAll('[aria-selected="true"]')) el.setAttribute("aria-selected", "false");
const el = this.activeId ? document.getElementById(`pal-opt-${this.activeId}`) : null;
el?.setAttribute("aria-selected", "true");
if (el) this.input.setAttribute("aria-activedescendant", el.id); else this.input.removeAttribute("aria-activedescendant");
if (scroll) el?.scrollIntoView({ block: "nearest" });
if (this.console) this.renderActions();
}
onKey(e) {
if (e.key === "ArrowDown" || e.key === "ArrowUp") this.lastArrowAt = Date.now();
const i = this.order.indexOf(this.activeId);
if (e.key === "ArrowDown") { this.activeId = this.order[Math.min(this.order.length - 1, i + 1)] ?? null; this.markActive(); e.preventDefault(); }
else if (e.key === "ArrowUp") { this.activeId = this.order[Math.max(0, i - 1)] ?? null; this.markActive(); e.preventDefault(); }
else if (e.key === "Enter") { if (this.activeId) this.run(this.activeId); e.preventDefault(); }
else if (e.key === "Escape") { this.close(); e.preventDefault(); e.stopPropagation(); }
}
run(id) {
const it = this.model?.groups.flatMap((g) => g.items).find((x) => x.id === id);
if (!it) return;
if (this.console) { this.runConsole(it, "open"); return; }
this.returnFocus = null;
this.close();
const a = it.action;
if (a.type === "agent") this.cb.onAgent(a.id);
else if (a.type === "source") this.cb.onSource(a.id);
else if (a.type === "view") this.cb.onView(a.id);
else if (a.type === "layer") this.cb.onLayer(a.id);
else if (a.type === "filter") this.cb.onFilter(a.id);
else if (a.type === "reread") this.cb.onReread();
}
announceCount() {
clearTimeout(this.countTimer);
this.countTimer = setTimeout(() => {
const n = this.model?.total ?? 0;
this.say(n ? `${n} result${n === 1 ? "" : "s"}` : "No results");
}, 400);
}
say(text) {
this.live.textContent = "";
requestAnimationFrame(() => { this.live.textContent = text; });
}
setConsole(api) {
this.console = api;
if (this.isOpen) { this.close(); this.open(); }
}
bindSwipe(grip) {
let startY = null, startT = 0, dy = 0;
grip.addEventListener("pointerdown", (e) => {
startY = e.clientY; startT = e.timeStamp; dy = 0;
grip.setPointerCapture?.(e.pointerId);
this.sheet.classList.add("dragging");
});
grip.addEventListener("pointermove", (e) => {
if (startY === null) return;
dy = Math.max(0, e.clientY - startY);
this.sheet.style.transform = `translateY(${dy}px)`;
});
const end = (e) => {
if (startY === null) return;
const fast = dy / Math.max(1, e.timeStamp - startT) > 0.6;
startY = null;
this.sheet.classList.remove("dragging");
if (dy > 90 || (fast && dy > 30)) this.close();
else this.sheet.style.transform = "";
};
grip.addEventListener("pointerup", end);
grip.addEventListener("pointercancel", end);
}
}
