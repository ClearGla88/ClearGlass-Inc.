import { h, $, replace, clock24 } from "./dom.js";
import { VERDICTS, FRESHNESS, asOfText, formatAge, formatClock } from "../core/freshness.js";
import { SOURCE_GLYPHS, ZONES, zoneTitle } from "../core/roster.js";
const TITLES = { sources: "Live sources", logs: "Event log", alerts: "Alerts", grid: "Tower grid" };
export class Panels {
constructor(store, { onSelect, onSourceRetry, onClose, onClearSaved }) {
this.store = store;
this.cb = { onSelect, onSourceRetry, onClose, onClearSaved };
this.confirmClearUntil = 0;
this.clearing = false;
this.el = $("#panel");
this.body = $("#panel-body");
this.title = $("#panel-title");
this.view = null;
this.logFilter = "all";
this.lastKey = "";
$("#panel-close").addEventListener("click", () => this.cb.onClose());
this.el.addEventListener("keydown", (e) => {
if (e.key === "Escape") { this.cb.onClose(); e.stopPropagation(); }
});
}
show(view) {
this.view = view;
this.lastKey = "";
this.el.hidden = false;
this.title.textContent = TITLES[view];
requestAnimationFrame(() => $("#panel-close").focus());
}
hide() {
this.view = null;
this.el.hidden = true;
}
render(state, city, now) {
if (!this.view) return;
this.lastCity = city;
const key = JSON.stringify([this.view, this.logFilter, state.events.length, state.filter, state.persist,
this.clearing, this.confirmClearUntil > now,
city.sources.map((s) => s.status + s.pill + (s.reading?.as_of ?? "") + (s.error ?? "")),
city.agents.map((a) => a.verdict + a.sourceIssues.length), city.alerts.length, Math.floor(now / 10000), city.viewing?.id]);
if (key === this.lastKey) return;
this.lastKey = key;
const scroll = this.body.scrollTop;
const content = this.view === "sources" ? this.sources(city, state, now)
: this.view === "logs" ? this.logs(state)
: this.view === "alerts" ? this.alerts(city)
: this.grid(city, state, now);
replace(this.body, content);
this.body.scrollTop = scroll;
}
sources(city, state, now) {
return h("div", {},
h("p", { class: "note" }, "Each source is read through its own adapter. A source without one shows as error · no adapter configured."),
h("table", { class: "grid-table" },
h("thead", {}, h("tr", {}, ["Source", "State", "As of", "Latency", ""].map((t) => h("th", { scope: "col" }, t)))),
h("tbody", {}, city.sources.map((s) => {
const r = s.reading;
return h("tr", {},
h("th", { scope: "row" }, `${SOURCE_GLYPHS[s.kind]} ${s.title}`, s.simulated ? " (SIM)" : ""),
h("td", {}, s.detail),
h("td", {}, r ? `${asOfText(r.as_of, state.timeZone).replace("as of ", "")} · ${formatAge(now - Date.parse(r.as_of))} ago`
: s.lastGood ? `${s.status === "failed" ? "last good" : "saved"} ${asOfText(s.lastGood.as_of, state.timeZone).replace("as of ", "")}` : "not read"),
h("td", {}, r && s.latencyMs !== null ? `${s.latencyMs} ms` : "not measured"),
h("td", {}, h("button", { type: "button", class: "btn btn-sm", disabled: !s.configured || s.status === "reading",
onclick: () => this.cb.onSourceRetry(s.kind) }, "Retry")));
}))));
}
logs(state) {
const filters = ["all", "source", "feed", "freshness", "verdict", "config"];
const events = state.events.filter((e) => !e.silent && (this.logFilter === "all" || e.kind === this.logFilter)).slice().reverse();
const firstSaved = events.findIndex((e) => e.restored);
const rows = events.map((e) => h("li", { dataset: e.restored ? { level: e.level, restored: "true" } : { level: e.level } },
h("time", { datetime: new Date(e.at).toISOString() }, clock24(e.at)), h("span", { class: "log-kind" }, e.kind), h("span", { class: "log-text" }, e.text)));
if (firstSaved >= 0) rows.splice(firstSaved, 0, h("li", { class: "log-divider", role: "separator" }, "Earlier visits · saved"));
return h("div", {},
this.persistLine(state),
h("div", { class: "filter-bar", role: "group", "aria-label": "Filter events" }, filters.map((f) =>
h("button", { type: "button", class: "chip-btn", "aria-pressed": String(this.logFilter === f), onclick: () => { this.logFilter = f; this.lastKey = ""; if (this.lastCity) this.render(this.store.getState(), this.lastCity, Date.now()); } }, f))),
events.length
? h("ol", { class: "log-list", "aria-label": "Events, newest first" }, rows)
: h("p", { class: "empty" }, "No events of this kind recorded yet."),
h("p", { class: "note" }, "Events are recorded only when a state changes. Nothing is generated on a timer."));
}
persistLine(state) {
const p = state.persist;
const tz = state.timeZone;
const text = {
off: "Saved state: off. Test data is never saved.",
connecting: "Saved state: connecting…",
waiting: "Saved state: can't be reached yet. Still trying.",
ready: p.savedAt ? `Saved state: on · last saved ${formatClock(p.savedAt, tz)}` : p.restoredFrom ? `Saved state: on · restored from ${formatClock(Date.parse(p.restoredFrom), tz)}` : "Saved state: on · nothing saved yet",
unavailable: `Saved state: unavailable. ${p.detail ?? ""}`,
readonly: `Saved state: saving refused. ${p.detail ?? ""}`,
full: `Saved state: storage full. ${p.detail ?? ""}`,
newer: `Saved state: left untouched. ${p.detail ?? ""}`,
error: `Saved state: error. ${p.detail ?? ""}`,
}[p.status] ?? `Saved state: ${p.status}`;
const level = p.status === "ready" ? (p.detail ? "warn" : "ok") : p.status === "connecting" || p.status === "off" ? "info" : "warn";
const confirming = this.confirmClearUntil > Date.now();
const canClear = !this.clearing && p.status !== "connecting";
return h("div", { class: "persist-line", dataset: { level } },
h("span", { role: "status" }, text, p.status === "ready" && p.detail ? ` · ${p.detail}` : ""),
h("button", { type: "button", class: confirming ? "btn btn-sm btn-warn" : "btn btn-sm", disabled: !canClear,
onclick: () => this.clearClicked() },
this.clearing ? "Clearing…" : confirming ? "Confirm: delete saved data" : "Clear saved data"));
}
async clearClicked() {
if (this.confirmClearUntil <= Date.now()) {
this.confirmClearUntil = Date.now() + 6000;
this.lastKey = "";
this.rerender();
setTimeout(() => { this.lastKey = ""; this.rerender(); }, 6100);
return;
}
this.confirmClearUntil = 0;
this.clearing = true;
this.lastKey = "";
this.rerender();
try {
await this.cb.onClearSaved?.();
} finally {
this.clearing = false;
this.lastKey = "";
this.rerender();
}
}
rerender() {
if (this.lastCity) this.render(this.store.getState(), this.lastCity, Date.now());
}
alerts(city) {
if (!city.alerts.length) return h("p", { class: "empty" }, "No alerts from the current reads.");
return h("ul", { class: "alert-list" }, city.alerts.map((a) => h("li", { dataset: { level: a.level } },
h("span", { class: "alert-glyph", "aria-hidden": "true" }, a.level === "bad" ? "✕" : a.level === "warn" ? "!" : "i"),
h("span", {}, a.text, " ",
a.agent ? h("button", { type: "button", class: "chip-btn", onclick: () => this.cb.onSelect(a.agent) }, "Open tower") : null,
a.source && city.sourceByKind[a.source]?.configured ? h("button", { type: "button", class: "chip-btn", onclick: () => this.cb.onSourceRetry(a.source) }, "Retry") : null))));
}
grid(city, state, now) {
const zones = ["core", "operations", "onDemand"];
const filter = state.filter;
return h("div", {},
filter ? h("p", { class: "warn-box" }, `Filter: ${filter} towers only. `,
h("button", { type: "button", class: "chip-btn", onclick: () => this.store.setFilter(null) }, "Clear filter")) : null,
h("table", { class: "grid-table" },
h("caption", { class: "sr-only" }, "All 16 towers with verdict, last run and source state"),
h("thead", {}, h("tr", {}, ["Tower", "Verdict", "Last run", "Run state", "Sources"].map((t) => h("th", { scope: "col" }, t)))),
h("tbody", {}, zones.flatMap((z) => [
h("tr", { class: "zone-row" }, h("th", { colspan: "5", scope: "rowgroup" }, ZONES[z].long)),
...city.agents.filter((a) => a.zone === z && (!filter || a.verdict === filter || (filter === "amber" && a.verdict === "amber"))).map((a) =>
h("tr", {},
h("th", { scope: "row" }, h("button", { type: "button", onclick: () => this.cb.onSelect(a.id) }, a.name)),
h("td", {}, h("span", { class: "dot", dataset: { verdict: a.verdict }, "aria-hidden": "true" }), " ", VERDICTS[a.verdict].label),
h("td", {}, a.evidence?.last_run ? `${formatAge(now - Date.parse(a.evidence.last_run))} ago` : a.evidence ? "no run" : "NO DATA"),
h("td", {}, a.evidence ? a.evidence.run_state.replaceAll("_", " ") : "not read"),
h("td", {}, a.sources.length ? a.sources.map((k) => `${city.sourceByKind[k].title}: ${city.sourceByKind[k].pill}`).join(", ") : "none wired"))),
]))),
h("p", { class: "note" }, `Snapshot: ${city.feed ? `${FRESHNESS[city.snapshotFreshness].badge} · ${city.runtimeLabel}` : "awaiting live read"}.`));
}
}
