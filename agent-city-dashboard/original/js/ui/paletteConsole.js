import { h, $, replace } from "./dom.js";
import { flatIds } from "./paletteModel.js";
import { consoleModel, consoleBanner, capGroups, rowActions, rowSignature, planUpdate } from "../telemetry/consoleModel.js";
const reduced = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
class ConsoleMixin {
get isOpen() {
return this.backdrop.tagName === "DIALOG" ? this.backdrop.open : !this.backdrop.hidden;
}
renderConsole({ transition = false } = {}) {
if (transition && document.startViewTransition && !reduced()) document.startViewTransition(() => this.renderConsoleNow());
else this.renderConsoleNow();
}
consoleView() {
const api = this.console;
const serverNow = api.client ? api.client.clock.serverNow() : Date.now();
const model = consoleModel({ records: api.entities.map, query: this.input.value, serverNow, thresholds: api.thresholds });
model.now = serverNow;
const capped = capGroups(model, 100, this.expanded ??= new Set());
for (const g of capped.groups) if (g.more) g.items = [...g.items, { id: `more:${g.id}`, kind: "more", label: `Show ${g.more} more`, meta: `of ${g.size}`,
tone: "none", icon: "+", stateText: "", severity: 99, provenance: null }];
return capped;
}
get frozen() {
return this.pointerDown || Date.now() - this.lastArrowAt < 2000;
}
renderConsoleNow() {
const model = this.consoleView();
this.model = model;
this.order = flatIds(model);
this.sigs.clear();
this.pendingIds.clear();
this.renderResortChip();
this.renderConsoleConnection();
this.renderConsoleBanner(model);
this.rowById = new Map(model.groups.flatMap((g) => g.items).map((r) => [r.id, r]));
const groups = model.groups.map((g) => {
const headId = `pal-g-${g.id}`;
return h("li", { role: "presentation", class: "pal-group" },
h("ul", { role: "group", "aria-labelledby": headId, class: "pal-group-list", dataset: { group: g.id } },
h("li", { role: "presentation", class: "pal-gh", id: headId }, g.title, h("span", { class: "pal-gn" }, String(g.items.length))),
g.items.map((r) => this.consoleRow(r))));
});
this.emptyEl ??= this.list.insertAdjacentElement("afterend", h("div", { id: "pal-empty", class: "pal-empty" }));
this.input.setAttribute("aria-expanded", String(model.total > 0));
if (!model.total) {
const q = model.query;
replace(this.emptyEl,
h("p", { class: "pal-empty-title" }, q.actions ? "No action matches" : this.input.value.trim() ? `Nothing matches “${this.input.value.trim()}”` : "No agents or sources to show yet"),
h("p", {}, q.unknown.length ? `Not understood: ${q.unknown.join(", ")}. Try status:down, status:stale, type:agent or type:source.`
: "Try a name like SALES, status:down, type:source, or start with > for actions."));
this.emptyEl.hidden = false;
} else this.emptyEl.hidden = true;
const scroll = this.list.scrollTop;
replace(this.list, groups);
this.list.scrollTop = scroll;
if (!this.order.includes(this.activeId)) this.activeId = this.order[0] ?? null;
this.markActive(false);
this.animateCounts();
}
consoleRow(r) {
this.sigs.set(r.id, rowSignature(r));
const prov = r.provenance
? `From ${r.provenance.origin === "mock" ? "the simulated test stream" : r.provenance.origin === "connector" ? "a connector read" : "the telemetry stream"}, event ${r.provenance.seq}, at ${new Date(r.provenance.ts).toLocaleTimeString()}.`
: "No event received for this yet.";
const countEl = Number.isFinite(r.count) ? h("span", { class: "pal-count", "data-n": String(r.count) }, h("span", { class: "sr-only" }, String(r.count))) : null;
if (countEl) { const prev = this.counts.get(r.id); countEl.style.setProperty("--n", String(Number.isFinite(prev) ? prev : r.count)); }
const li = h("li", { role: "option", id: `pal-opt-${r.id}`, class: "pal-row", "aria-selected": "false", title: prov,
dataset: { id: r.id, state: r.tone, kind: r.kind } },
h("span", { class: "pal-name" }, h("span", { class: "pal-ico", "aria-hidden": "true" }, r.icon), h("span", { class: "pal-label" }, r.label)),
h("span", { class: "pal-meta" },
r.meta ? h("span", { class: "pal-sub" }, r.meta) : null,
r.stateText ? h("span", { class: "pal-state", "data-state": r.tone }, countEl ? [countEl, h("span", { "aria-hidden": "true" }, " now")] : r.stateText) : null,
(r.metrics ?? []).map((m) => h("span", { class: "pal-sub" }, m)),
h("span", { class: "sr-only" }, ` ${prov}`)),
h("span", { class: "pal-tag" }, r.kind[0].toUpperCase() + r.kind.slice(1), r.simulated ? h("span", { class: "pal-sim" }, " SIM") : null));
return li;
}
onEntityChange(ids) { this.patchConsole(ids); }
patchConsole(ids) {
if (!this.isOpen || !this.console) return;
const fresh = this.consoleView();
const freshIds = flatIds(fresh);
const byId = new Map(fresh.groups.flatMap((g) => g.items).map((r) => [r.id, r]));
let changed = 0;
for (const [id, r] of byId) {
if (ids && !ids.includes(id) && !id.startsWith("filter:")) continue;
const sig = rowSignature(r);
if (this.sigs.get(id) === sig) continue;
const el = document.getElementById(`pal-opt-${id}`);
if (!el) continue;
const was = this.rowById?.get(id);
if (was && was.kind !== "filter" && r.statusKey !== was.statusKey) {
if (r.severity <= 2 && r.severity < was.severity) this.announce(`${r.label}: ${r.stateText.split(" · ")[0]}`);
else if (was.severity <= 2 && r.severity >= 6) this.announce(`${r.label} recovered`);
}
const next = this.consoleRow(r);
next.setAttribute("aria-selected", String(id === this.activeId));
el.replaceWith(next);
changed += 1;
}
if (changed) this.animateCounts();
this.renderConsoleConnection();
this.renderConsoleBanner(fresh);
this.model = fresh;
this.rowById = byId;
const plan = planUpdate(this.order, freshIds, this.frozen);
if (plan === "none") return;
if (plan === "hold") {
for (const id of ids ?? freshIds) this.pendingIds.add(id);
this.renderResortChip();
return;
}
if (plan === "reorder") this.reorderDom(fresh); else this.renderConsole();
}
reorderDom(model) {
for (const g of model.groups) {
const list = this.list.querySelector(`[data-group="${g.id}"]`);
if (!list) { this.renderConsole(); return; }
for (const r of g.items) { const el = document.getElementById(`pal-opt-${r.id}`); if (el) list.append(el); }
}
this.order = flatIds(model);
this.pendingIds.clear();
this.renderResortChip();
}
renderResortChip() {
const chip = $("#pal-resort");
if (!chip) return;
const n = this.pendingIds.size;
chip.hidden = n === 0;
chip.textContent = `${n} update${n === 1 ? "" : "s"} · Re-sort`;
if (!chip.dataset.bound) { chip.dataset.bound = "1"; chip.addEventListener("click", () => { this.lastArrowAt = 0; this.renderConsole({ transition: true }); this.input.focus({ preventScroll: true }); }); }
}
renderConsoleBanner(model) {
const lines = model.health ? consoleBanner(this.console.status(), model.health, model.now ?? Date.now()) : [];
const key = lines.map((b) => `${b.kind}|${b.title}|${b.detail}`).join("\n");
if (key === this.bannerKey) return;
this.bannerKey = key;
if (!lines.length) { this.banner.hidden = true; replace(this.banner); return; }
const [main, ...rest] = lines;
this.banner.dataset.kind = main.tone === "bad" ? "error" : main.tone;
replace(this.banner,
h("span", { class: "pal-banner-text" }, h("strong", {}, main.title), ` ${main.detail}`,
rest.map((b) => h("span", { class: "pal-banner-note" }, `${b.title}. ${b.detail}`))),
main.retry ? h("button", { type: "button", class: "pal-act", onclick: () => this.console.retry() }, "Retry") : null);
this.banner.hidden = false;
if (main.tone === "bad" && main.kind !== this.saidKind) this.announce(main.title);
this.saidKind = main.kind;
}
renderConsoleConnection() {
const st = this.console.status();
const map = { live: "live", stale: "stale", connecting: "reading", reconnecting: "reading", offline: "offline", paused: "offline", blocked: "offline", idle: "none", no_stream: "none" };
const words = { live: "Live", stale: "Stale", connecting: "Connecting…", reconnecting: `Reconnecting (try ${st.attempt})`, offline: "Offline · last known values", paused: "Paused while hidden", blocked: st.reason === "permission_denied" ? "No permission" : "Sign-in expired", idle: "Stopped", no_stream: "No stream · connector reads only" };
this.conn.dataset.conn = map[st.state] ?? "none";
this.conn.style.setProperty("--freshness", st.state === "live" ? "1" : st.state === "stale" ? "0.15" : "0");
$(".pal-conn-text", this.conn).textContent = (words[st.state] ?? st.state) + (st.transport === "mock" ? " · SIMULATED" : "");
}
renderActions() {
const bar = $("#pal-actions");
if (!bar) return;
const row = this.model?.groups.flatMap((g) => g.items).find((x) => x.id === this.activeId);
if (!row || row.kind === "action" || row.kind === "more") { bar.hidden = true; replace(bar); return; }
const acts = row.kind === "filter" ? [{ id: "apply", label: `Show ${row.label.toLowerCase()} only` }]
: [...rowActions(row), { id: "details", label: "Details" }];
bar.setAttribute("aria-label", `Actions for ${row.label}`);
replace(bar, acts.map((a) => h("button", { type: "button", class: "pal-act", dataset: { act: a.id },
"aria-expanded": a.id === "details" ? "false" : null, "aria-controls": a.id === "details" ? "pal-detail" : null,
onclick: () => this.runConsole(row, a.id, a) }, a.label)));
this.bindToolbar(bar);
if (this.detailPop && !this.detailPop.hidden && this.detailRow !== row.id) this.hideDetails();
bar.hidden = false;
}
runConsole(row, actionId, act = null) {
if (row.kind === "filter" || actionId === "apply") {
this.input.value = row.applyQuery; this.order = []; this.activeId = null;
this.renderConsole({ transition: true }); this.announceCount(); return;
}
if (actionId === "details") { this.toggleDetails(row); return; }
if (row.kind === "more") {
const gid = row.id.slice(5), firstNew = this.order.indexOf(row.id);
this.expanded.add(gid); this.renderConsole();
this.activeId = this.order[firstNew] ?? this.activeId; this.markActive();
this.announce(`Showing all ${row.meta.slice(3)}`); return;
}
if (act?.changesProduction && !act.confirmed) { this.confirmInline(row, act); return; }
this.returnFocus = null;
this.close();
if (row.kind === "action") {
const a = row.action;
if (a.type === "view") this.cb.onView(a.id); else if (a.type === "layer") this.cb.onLayer(a.id); else if (a.type === "reread") this.cb.onReread();
return;
}
const target = row.id.split(":")[1];
if (actionId === "logs") this.cb.onView("logs");
else if (actionId === "retry") this.cb.onRetrySource?.(target);
else if (row.kind === "agent") this.cb.onAgent(target);
else this.cb.onSource(target);
}
confirmInline(row, act) {
const bar = $("#pal-actions");
replace(bar,
h("span", { class: "pal-confirm", role: "alert" }, `${act.label} on ${row.label} changes production.`),
h("button", { type: "button", class: "pal-act", onclick: () => this.runConsole(row, act.id, { ...act, confirmed: true }) }, `Yes, ${act.label.toLowerCase()}`),
h("button", { type: "button", class: "pal-act", onclick: () => this.renderActions() }, "Cancel"));
bar.hidden = false;
bar.querySelector("button")?.focus();
}
announce(text) {
(this.sayQueue ??= []).push(text);
if (this.sayTimer) return;
const flush = () => {
const q = this.sayQueue.splice(0);
this.sayTimer = null;
if (!q.length) return;
this.say(q.length > 3 ? `${q.slice(0, 3).join(". ")}. And ${q.length - 3} more changes` : q.join(". "));
this.sayTimer = setTimeout(flush, 2000);
};
flush();
}
bindToolbar(bar) {
const btns = [...bar.querySelectorAll("button")];
btns.forEach((b, i) => { b.tabIndex = i === 0 ? 0 : -1; });
if (bar.dataset.kb) return;
bar.dataset.kb = "1";
bar.addEventListener("keydown", (e) => {
const all = [...bar.querySelectorAll("button")];
const i = all.indexOf(document.activeElement);
const to = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: all.length - 1 }[e.key];
if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); this.input.focus(); return; }
if (to === undefined || i < 0) return;
e.preventDefault();
const next = all[(to + all.length) % all.length];
all.forEach((b) => { b.tabIndex = b === next ? 0 : -1; });
next.focus();
});
}
toggleDetails(row) {
if (this.detailPop && !this.detailPop.hidden && this.detailRow === row.id) { this.hideDetails(); return; }
if (!this.detailPop) {
this.detailPop = h("div", { id: "pal-detail", class: "pal-detail", role: "region", "aria-label": "Row details", tabindex: "-1", hidden: true });
if ("popover" in HTMLElement.prototype) {
this.detailPop.popover = "manual";
this.detailPop.addEventListener("toggle", (e) => { if (e.newState === "closed") this.hideDetails(); });
}
this.sheet.append(this.detailPop);
}
const p = row.provenance;
const at = (v) => (v ? new Date(v).toLocaleString() : "Not received");
const lines = p ? [["Source", p.origin === "mock" ? "Simulated test stream" : p.origin === "connector" ? "Connector read" : "Telemetry stream"],
["Event", `#${p.seq}`], ["Event time", at(p.ts)], ["Received", at(p.receivedAt)], ["Status", row.stateText]]
: [["Status", "No event received for this yet"]];
replace(this.detailPop, h("p", { class: "pal-detail-title" }, row.label),
h("dl", {}, lines.map(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
h("button", { type: "button", class: "pal-act", onclick: () => this.hideDetails(true) }, "Close details"));
this.detailRow = row.id;
this.detailPop.hidden = false;
this.detailPop.showPopover?.();
$('[data-act="details"]', $("#pal-actions"))?.setAttribute("aria-expanded", "true");
}
hideDetails(focusBack = false) {
const pop = this.detailPop;
if (!pop || pop.hidden) return;
pop.hidden = true;
if (pop.matches?.(":popover-open")) pop.hidePopover();
this.detailRow = null;
const btn = $('[data-act="details"]', $("#pal-actions"));
btn?.setAttribute("aria-expanded", "false");
if (focusBack) btn?.focus();
}
watchViewport(on) {
const vv = globalThis.visualViewport;
if (!vv) return;
if (!on) { this.vvOff?.(); this.vvOff = null; this.sheet.style.removeProperty("--pal-vvh"); this.sheet.style.removeProperty("--pal-kb"); return; }
let raf = 0;
const apply = () => {
raf = 0;
this.sheet.style.setProperty("--pal-vvh", `${Math.round(vv.height)}px`);
this.sheet.style.setProperty("--pal-kb", `${Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop))}px`);
};
const onVV = () => { if (!raf) raf = requestAnimationFrame(apply); };
vv.addEventListener("resize", onVV); vv.addEventListener("scroll", onVV);
apply();
this.vvOff = () => { vv.removeEventListener("resize", onVV); vv.removeEventListener("scroll", onVV); cancelAnimationFrame(raf); };
}
upgradeDialog() {
const old = this.backdrop;
if (typeof HTMLDialogElement !== "function" || old.tagName === "DIALOG") return;
const dlg = document.createElement("dialog");
dlg.id = old.id;
dlg.className = `${old.className} pal-dialog`;
dlg.hidden = old.hidden;
dlg.setAttribute("aria-labelledby", "palette-title");
dlg.append(...old.childNodes);
old.replaceWith(dlg);
this.sheet.removeAttribute("role");
this.sheet.removeAttribute("aria-modal");
this.sheet.removeAttribute("aria-labelledby");
dlg.addEventListener("cancel", (e) => { e.preventDefault(); if (this.detailPop && !this.detailPop.hidden) this.hideDetails(true); else this.close(); });
dlg.addEventListener("pointerdown", (e) => { if (e.target === dlg) this.close(); });
this.backdrop = dlg;
}
}
export function installConsole(palette) {
const proto = Object.getPrototypeOf(palette);
if (proto.renderConsoleNow) return;
const baseOpen = proto.open, baseClose = proto.close;
for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(ConsoleMixin.prototype))) {
if (k !== "constructor") Object.defineProperty(proto, k, d);
}
proto.open = function open() {
baseOpen.call(this);
if (this.backdrop.tagName === "DIALOG" && !this.backdrop.open) this.backdrop.showModal();
this.watchViewport(true);
};
proto.close = function close() {
if (!this.isOpen) return;
this.hideDetails();
this.watchViewport(false);
if (this.backdrop.tagName === "DIALOG") { this.backdrop.close(); this.backdrop.hidden = false; }
baseClose.call(this);
};
document.documentElement.classList.add("cg-console");
palette.upgradeDialog();
const hint = document.querySelector?.(".palette-hint");
if (hint) { hint.id = "pal-kbhint"; hint.textContent = "↑↓ move · Enter open · Tab row actions · Esc close"; palette.input?.setAttribute("aria-describedby", "pal-kbhint"); }
}
