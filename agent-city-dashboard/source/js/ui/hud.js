import { h, $, $$, replace, kv, clock24 } from "./dom.js";
import { FRESHNESS, formatAge, formatCountdown, formatClock, asOfText } from "../core/freshness.js";
import { SOURCE_KINDS, SOURCE_GLYPHS } from "../core/roster.js";
const LAYER_LEGENDS = {
verdict: [["Verdict = last-run status", null], ["healthy", "green"], ["failed", "red"], ["on-demand / late", "amber"], ["stale", "grey"], ["unknown", "unknown"]],
freshness: [["Freshness of each tower's last success", null], ["live <15m", "live"], ["aging", "aging"], ["stale >60m", "stale"], ["not read", "not_read"]],
flows: [["Conduits from the brief. Packets move only on a fresh, healthy read; dashed = idle", null]],
ondemand: [["LEGAL and COMPLIANCE run on demand: amber by policy, red if their last run failed", null]],
xray: [["Blueprint: structure, grid and every data edge, with each edge's state", null]],
};
const LEGEND_COLORS = {
green: "#34d399", red: "#f87171", amber: "#f59e0b", grey: "#a3b5c7", unknown: "#7f8ea3",
live: "#34d399", aging: "#facc15", stale: "#8fb8d8", not_read: "#7f8ea3",
};
export class Hud {
constructor(store, { onSourceRetry, onOpenView, onSelectAgent }) {
this.store = store;
this.cb = { onSourceRetry, onOpenView, onSelectAgent };
this.el = {
banner: $("#fixture-banner"), arc: $("#cg-arc"), badge: $("#fresh-badge"), countdown: $("#fresh-countdown"),
health: $("#health-pill"), runtimeLabel: $("#runtime-label"), runtimeTime: $("#runtime-time"),
reread: $("#reread-btn"), resolver: $("#resolver"), strip: $("#source-strip"), layers: $("#layer-group"),
legend: $("#layer-legend"), ticker: $("#ticker-track"), scrubber: $("#scrubber"), scrubLabel: $("#scrubber-label"),
dock: $(".dock"), alertCount: $("#alert-count"), popover: $("#popover"), top: $(".hud-top"),
sources: $(".hud-sources"), layerNav: $(".layer-switch"), bottom: $(".hud-bottom"),
};
this.popoverKind = null;
this.lastEventId = 0;
this.pillEls = {};
this.buildStrip();
this.bind();
}
buildStrip() {
for (const kind of SOURCE_KINDS) {
const btn = h("button", { type: "button", class: "src-pill", "aria-haspopup": "dialog", "aria-expanded": "false",
dataset: { kind }, onclick: (e) => this.togglePopover(kind, e.currentTarget) },
h("span", { class: "src-glyph", "aria-hidden": "true" }, SOURCE_GLYPHS[kind]),
h("span", { class: "src-name" }),
h("span", { class: "src-state" }),
h("span", { class: "sweep", "aria-hidden": "true" }));
this.pillEls[kind] = btn;
this.el.strip.append(h("li", {}, btn));
}
}
bind() {
this.el.reread.addEventListener("click", () => this.store.rereadAll());
this.el.layers.addEventListener("click", (e) => {
const b = e.target.closest("[data-layer]");
if (b) this.store.setLayer(b.dataset.layer);
});
this.el.layers.addEventListener("keydown", (e) => {
if (!["ArrowRight", "ArrowLeft"].includes(e.key)) return;
const btns = $$("[data-layer]", this.el.layers);
const i = btns.findIndex((b) => b.getAttribute("aria-checked") === "true");
const next = btns[(i + (e.key === "ArrowRight" ? 1 : btns.length - 1)) % btns.length];
this.store.setLayer(next.dataset.layer);
next.focus();
e.preventDefault();
});
this.el.scrubber.addEventListener("input", () => {
const st = this.store.getState();
const v = Number(this.el.scrubber.value);
this.store.scrub(v >= st.history.length - 1 ? null : v);
});
this.el.dock.addEventListener("click", (e) => {
const b = e.target.closest("[data-view]");
if (b) this.cb.onOpenView(b.dataset.view);
});
document.addEventListener("pointerdown", (e) => {
if (this.popoverKind && !this.el.popover.contains(e.target) && !e.target.closest(".src-pill")) this.closePopover();
});
this.el.popover.addEventListener("keydown", (e) => {
if (e.key === "Escape") { this.closePopover(true); e.stopPropagation(); }
});
}
layout() {
const top = this.el.top.getBoundingClientRect();
const fixture = !this.el.banner.hidden ? this.el.banner.getBoundingClientRect().height : 0;
document.body.classList.toggle("has-fixture", fixture > 0);
const root = document.documentElement.style;
root.setProperty("--sources-top", `${Math.round(top.bottom + 6)}px`);
const src = this.el.sources.getBoundingClientRect();
root.setProperty("--layers-top", `${Math.round(src.bottom + 6)}px`);
const layers = this.el.layerNav.getBoundingClientRect();
root.setProperty("--rail-top", `${Math.round(top.bottom + 6)}px`);
const bottom = this.el.bottom.getBoundingClientRect();
return { top: Math.round(layers.bottom + 4), bottom: Math.round(window.innerHeight - bottom.top + 4) };
}
render(state, city, now) {
this.renderBanner(state, city);
this.renderHeader(state, city, now);
this.renderResolver(state, city);
this.renderStrip(city, now, state);
this.renderLayers(state);
this.renderTicker(state);
this.renderScrubber(state);
this.renderDock(city);
if (this.popoverKind) this.renderPopover(this.popoverKind, city, state, now);
}
renderBanner(state, city) {
const sim = state.mode !== "real";
const telemetrySim = this.el.banner.dataset.telemetrySim === "1";
this.el.banner.hidden = !sim && !city.feed?.simulated && !telemetrySim;
if (telemetrySim && !sim && !city.feed?.simulated) {
this.el.banner.textContent = "SIMULATED TELEMETRY · test stream with injected faults · NOT LIVE. No agent figure from it describes ClearGlass's real agents.";
} else if (!this.el.banner.hidden) {
this.el.banner.textContent = `${state.mode.toUpperCase()} · NOT LIVE · simulated test data for checking screen states. No number here describes ClearGlass's real agents or accounts.`;
}
}
renderHeader(state, city, now) {
const f = city.snapshotFreshness;
const viewing = Boolean(city.viewing);
const badge = this.el.badge;
badge.dataset.fresh = f;
badge.dataset.history = String(viewing);
badge.textContent = viewing ? "HISTORY VIEW" : city.feedOrigin === "saved" ? `SAVED · ${FRESHNESS[f].badge}` : FRESHNESS[f].badge;
badge.title = city.feed ? `Snapshot generated ${asOfText(city.snapshotAt, state.timeZone)}` : "No agent snapshot has been read";
if (city.snapshotAt === null) {
this.el.countdown.textContent = "awaiting live read";
} else if (f === "untrusted") {
this.el.countdown.textContent = "clock skew";
} else if (city.countdownMs === null) {
this.el.countdown.textContent = `stale for ${formatAge(city.snapshotAgeMs - 60 * 60_000)}`;
} else {
this.el.countdown.textContent = `${f === "live" ? "aging in" : "stale in"} ${formatCountdown(city.countdownMs)}`;
}
const c = city.counts;
const pill = this.el.health;
if (!city.feed) {
replace(pill, h("span", { class: "h-unknown" }, "no snapshot · 0/16 verdicts read"));
pill.setAttribute("aria-label", "No agent snapshot read. All 16 verdicts unknown.");
} else {
const parts = [
h("span", { class: "h-green" }, h("b", {}, c.green), " green"), " · ",
h("span", { class: "h-red" }, h("b", {}, c.red), " failed"), " · ",
h("span", { class: "h-amber" }, h("b", {}, c.amberOnDemand), " amber on-demand"),
];
if (c.amber) parts.push(" · ", h("span", { class: "h-amber" }, h("b", {}, c.amber), " late"));
if (c.grey) parts.push(" · ", h("span", { class: "h-grey" }, h("b", {}, c.grey), " stale"));
if (c.unknown) parts.push(" · ", h("span", { class: "h-unknown" }, h("b", {}, c.unknown), " unknown"));
replace(pill, ...parts);
pill.setAttribute("aria-label", `${c.green} green, ${c.red} failed, ${c.amberOnDemand} amber on-demand, ${c.amber} late, ${c.grey} stale, ${c.unknown} unknown`);
}
this.el.runtimeLabel.textContent = city.runtimeLabel;
this.el.runtimeTime.textContent = city.snapshotAt === null ? (state.feed.status === "reading" ? "reading…" : state.feed.configured ? (state.feed.error ? "read failed" : "not read yet") : "no feed configured")
: `${formatClock(city.snapshotAt, state.timeZone)} · ${formatAge(city.snapshotAgeMs)} ago`;
const busy = state.reading || state.feed.status === "reading" || city.resolver.inFlight > 0;
this.el.reread.setAttribute("aria-busy", String(busy));
this.el.reread.disabled = state.reading;
const arc = this.el.arc;
let pct;
if (busy) {
pct = Math.round(((city.resolver.resolved + (state.feed.status === "reading" ? 0 : 1)) / (city.resolver.total + 1)) * 100);
arc.dataset.state = "reading";
} else {
arc.dataset.state = "idle";
pct = city.snapshotAgeMs === null || f === "untrusted" ? 0 : Math.max(0, Math.min(100, 100 - (city.snapshotAgeMs / (60 * 60_000)) * 100));
}
arc.dataset.fresh = f;
arc.setAttribute("stroke-dasharray", `${pct.toFixed(1)} 100`);
}
renderResolver(state, city) {
const r = city.resolver;
const el = this.el.resolver;
if (r.inFlight > 0) {
el.dataset.state = "reading";
el.textContent = `Reading live sources... ${r.resolved}/${r.total} resolved${r.connecting ? ` · ${r.connecting} connecting` : ""}`;
} else if (r.readOk === r.total && !r.stale && !r.testMode) {
el.dataset.state = "done";
el.textContent = `Live sources: ${r.resolved}/${r.total} resolved · all read OK`;
} else {
el.dataset.state = "partial";
const bits = [`${r.readOk} read OK`];
if (r.stale) bits.push(`${r.stale} stale >60m`);
if (r.testMode) bits.push(`${r.testMode} not a live account`);
if (r.failed - r.unconfigured > 0) bits.push(`${r.failed - r.unconfigured} error`);
if (r.unconfigured) bits.push(`${r.unconfigured} no adapter configured`);
el.textContent = `Live sources: ${r.resolved}/${r.total} resolved · ${bits.join(" · ")}`;
}
}
renderStrip(city, now, state) {
for (const s of city.sources) {
const btn = this.pillEls[s.kind];
btn.dataset.status = s.connecting ? "reading" : s.configured ? s.status : "failed";
btn.dataset.fresh = s.freshness;
btn.dataset.configured = String(s.configured);
btn.dataset.mode = s.reading?.mode ?? "";
const name = btn.querySelector(".src-name");
replace(name, s.title, s.modeBadge ? h("span", { class: "src-tag" }, s.modeBadge === "TEST MODE" ? "TEST" : "MODE?") : null,
s.simulated ? h("span", { class: "src-tag sim" }, "SIM") : null);
const savedAge = s.lastGood ? `${formatAge(now - Date.parse(s.lastGood.as_of))} ago` : "";
const when = s.status === "read_ok" ? ` · ${formatAge(now - Date.parse(s.reading.as_of))} ago` : s.status === "failed" && s.lastGood ? " · last good kept"
: s.lastGood && (s.connecting || s.status === "reading") ? ` · saved ${savedAge}` : s.lastGood && s.status === "not_read" ? ` · ${savedAge}` : "";
const latency = s.status === "read_ok" && s.latencyMs !== null ? ` · ${s.latencyMs}ms` : "";
btn.querySelector(".src-state").textContent = s.connecting ? s.pill + when : !s.configured ? "error · no adapter" : s.status === "failed" ? `${s.pill} · retry` : s.pill + when + latency;
btn.setAttribute("aria-label", `${s.title}: ${s.detail}${when}${latency}. Open details.`);
}
}
togglePopover(kind, anchor) {
if (this.popoverKind === kind) return this.closePopover(true);
this.popoverKind = kind;
for (const [k, b] of Object.entries(this.pillEls)) b.setAttribute("aria-expanded", String(k === kind));
const pop = this.el.popover;
pop.hidden = false;
const r = anchor.getBoundingClientRect();
const left = Math.max(10, Math.min(window.innerWidth - pop.offsetWidth - 10, r.left));
pop.style.left = `${left}px`;
pop.style.top = `${Math.round(r.bottom + 8)}px`;
this.requestRender?.();
const btn = pop.querySelector("button");
btn?.focus();
}
closePopover(returnFocus = false) {
const kind = this.popoverKind;
this.popoverKind = null;
this.el.popover.hidden = true;
for (const b of Object.values(this.pillEls)) b.setAttribute("aria-expanded", "false");
if (returnFocus && kind) this.pillEls[kind].focus();
}
renderPopover(kind, city, state, now) {
const s = city.sourceByKind[kind];
const r = s.reading ?? s.lastGood ?? null;
const rows = [
["state", s.detail],
["adapter", s.configured ? s.describe : "none configured"],
r ? ["as of", asOfText(r.as_of, state.timeZone)] : ["as of", "not read"],
r ? ["account", r.mode === "live" ? "live" : r.mode === "test" ? "TEST MODE (not live)" : "mode not reported"] : null,
s.status === "read_ok" && s.latencyMs !== null ? ["latency", `${s.latencyMs} ms (measured)`] : ["latency", "not measured"],
r?.evidence?.response_sha256 ? ["body sha256", r.evidence.response_sha256.slice(0, 16) + "…"] : null,
r?.evidence?.simulated ? ["evidence", "SIMULATED (fixture)"] : null,
s.status === "failed" ? ["error", s.error] : null,
s.status === "failed" && s.lastGood ? ["last good", asOfText(s.lastGood.as_of, state.timeZone)] : null,
!s.reading && s.lastGood?.saved ? ["origin", "saved from an earlier visit · not read in this visit"] : null,
["attempts", String(s.attempts ?? 0)],
];
const metrics = r && Object.keys(r.metrics ?? {}).length
? h("div", {}, h("h3", { class: "sr-only" }, "Metrics"), kv(Object.entries(r.metrics).map(([k, v]) => [k, String(v)])))
: h("p", { class: "note" }, r ? "No metrics returned by this source. None are shown as zero." : "No reading, so no metrics.");
const wired = city.agents.filter((a) => a.sources.includes(kind));
replace(this.el.popover,
h("h2", { id: "popover-title" }, `${SOURCE_GLYPHS[kind]} ${s.title}`,
h("button", { type: "button", class: "icon-btn", "aria-label": "Close source details", onclick: () => this.closePopover(true) }, "✕")),
kv(rows),
metrics,
h("p", { class: "note" }, wired.length ? `Feeds: ${wired.map((a) => a.name).join(", ")} (${wired[0].sources_origin === "feed" ? "from feed" : "per brief"})` : "No tower wired to this source."),
h("div", { class: "actions" },
h("button", { type: "button", class: "btn btn-sm", disabled: !s.configured || s.status === "reading",
onclick: () => this.cb.onSourceRetry(kind) }, s.status === "reading" ? "Reading…" : "Retry read"),
h("button", { type: "button", class: "btn btn-sm", onclick: () => { this.closePopover(); this.cb.onOpenView("sources"); } }, "All sources")),
!s.configured ? h("p", { class: "note" }, "Wire an adapter in config.json or config.js.") : null,
);
}
renderLayers(state) {
for (const b of $$("[data-layer]", this.el.layers)) {
const on = b.dataset.layer === state.layer;
b.setAttribute("aria-checked", String(on));
b.tabIndex = on ? 0 : -1;
}
const legend = LAYER_LEGENDS[state.layer] ?? [];
replace(this.el.legend, legend.map(([text, key]) => key
? [h("span", { class: "legend-dot", "aria-hidden": "true", dataset: { c: key } }), text]
: h("span", {}, text)));
for (const dot of $$(".legend-dot", this.el.legend)) dot.style.background = LEGEND_COLORS[dot.dataset.c];
}
renderTicker(state) {
const events = state.events.filter((e) => !e.silent);
const fresh = events.filter((e) => e.id > this.lastEventId);
if (!fresh.length && this.el.ticker.childElementCount) return;
this.lastEventId = events.at(-1)?.id ?? 0;
const recent = events.slice(-4).reverse();
replace(this.el.ticker, recent.map((e) => h("span", { class: "ticker-item", dataset: { level: e.level } },
h("time", { datetime: new Date(e.at).toISOString() }, clock24(e.at)), e.text)));
}
renderScrubber(state) {
const n = state.history.length;
const s = this.el.scrubber;
s.disabled = n < 2;
s.max = String(Math.max(0, n - 1));
const idx = state.viewIndex === null ? Math.max(0, n - 1) : state.viewIndex;
s.value = String(idx);
const label = n === 0 ? "no snapshots" : state.viewIndex === null ? `latest · ${n} read` : `${idx + 1}/${n} · history`;
this.el.scrubLabel.textContent = label;
s.setAttribute("aria-valuetext", n === 0 ? "no snapshots yet" : `snapshot ${idx + 1} of ${n}, generated ${state.history[idx].feed.generated_at}`);
}
renderDock(city) {
const n = city.alerts.filter((a) => a.level !== "info").length;
this.el.alertCount.hidden = n === 0;
this.el.alertCount.textContent = String(n);
}
setView(view) {
for (const b of $$("[data-view]", this.el.dock)) b.setAttribute("aria-pressed", String(b.dataset.view === view));
}
}
