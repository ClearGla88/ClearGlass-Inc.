import { h, $, replace, kv, clock24, copyText } from "./dom.js";
import { VERDICTS, FRESHNESS, asOfText, formatAge, parseTime } from "../core/freshness.js";
import { ROSTER, SOURCE_TITLES, SOURCE_GLYPHS, zoneTitle, ZONES, isSourceNode } from "../core/roster.js";
const STAGES = ["trigger", "read_sources", "agent_run", "output", "approval", "audit"];
const STAGE_TITLES = { trigger: "Trigger", read_sources: "Read sources", agent_run: "Agent run", output: "Output", approval: "Approval", audit: "Audit" };
const RUN_STATE_LABEL = { idle: "Idle", running: "Running", failed: "Failed", blocked: "Blocked", waiting_for_approval: "Waiting for approval", paused: "Paused", unknown: "Not reported" };
export class Inspector {
constructor(store, { onClose, onSelect, onFocusTower, onOpenSource }) {
this.store = store;
this.cb = { onClose, onSelect, onFocusTower, onOpenSource };
this.el = $("#inspector");
this.body = $("#insp-body");
this.title = $("#insp-title");
this.tier = $("#insp-tier");
this.agentId = null;
this.lastKey = "";
$("#insp-close").addEventListener("click", () => this.cb.onClose());
this.el.addEventListener("keydown", (e) => {
if (e.key === "Escape") { this.cb.onClose(); e.stopPropagation(); }
});
this.setupSwipe();
}
setupSwipe() {
const grip = this.el.querySelector(".sheet-grip");
let startY = null;
const head = this.el.querySelector(".insp-head");
for (const target of [grip, head]) {
target.addEventListener("pointerdown", (e) => { if (window.innerWidth < 1024) startY = e.clientY; });
}
window.addEventListener("pointerup", (e) => {
if (startY !== null && e.clientY - startY > 70) this.cb.onClose();
startY = null;
});
}
get open() {
return !this.el.hidden;
}
show(id, { focus = false } = {}) {
if (id !== this.agentId) this.actionStatus = "";
this.agentId = id;
this.el.hidden = false;
this.lastKey = "";
if (focus) requestAnimationFrame(() => $("#insp-close").focus());
}
hide() {
this.agentId = null;
this.el.hidden = true;
}
render(state, city, now) {
if (!this.agentId || this.el.hidden) return;
const a = city.agents.find((x) => x.id === this.agentId);
if (!a) return this.hide();
const agentEvents = state.events.filter((e) => e.agent === a.id || (e.source && a.sources.includes(e.source)));
const key = JSON.stringify([a.verdict, a.evidence?.last_run, a.evidence?.last_success, a.sourceIssues, city.snapshotFreshness,
city.sources.map((s) => s.pill + s.status + (s.reading?.as_of ?? "")), agentEvents.length, Math.floor(now / 15000), city.viewing?.id]);
if (key === this.lastKey) return;
this.lastKey = key;
const scroll = this.body.scrollTop;
this.tier.textContent = `${zoneTitle(a.zone)} tier · ${ZONES[a.zone].long}`;
this.title.textContent = a.name;
replace(this.body,
this.verdictSection(a, city, state, now),
a.sourceIssues.length ? h("div", { class: "bad-box", role: "note" }, a.sourceIssues.map((i) => h("div", {}, "⚠ ", i.text))) : null,
city.viewing ? h("div", { class: "warn-box" }, `Showing an earlier snapshot (generated ${city.viewing.feed.generated_at}).`) : null,
this.dependencySection(a, city),
this.sourcesSection(a, city, state, now),
this.heartbeatSection(a),
this.pipelineSection(a),
this.logSection(a, agentEvents, state),
this.actionsSection(a, city, state),
);
this.body.scrollTop = scroll;
const spark = this.body.querySelector("canvas[data-spark]");
if (spark) drawSpark(spark, a.evidence?.history ?? []);
}
verdictSection(a, city, state, now) {
const v = VERDICTS[a.verdict];
const ev = a.evidence;
const cadence = a.zone === "onDemand" ? "on demand (no schedule)"
: a.expected_every_seconds ? `every ${formatAge(a.expected_every_seconds * 1000)}${a.cron ? ` · cron ${a.cron}${a.cron_time_zone ? " " + a.cron_time_zone : ""}` : ""}`
: "not read";
const lastRunAgo = ev?.last_run ? ` (${formatAge(now - parseTime(ev.last_run))} ago)` : "";
return h("section", { class: "insp-section", "aria-label": "Verdict" },
h("div", { class: "chips" },
h("span", { class: "verdict-badge", dataset: { verdict: a.verdict } }, h("span", { "aria-hidden": "true" }, v.glyph), v.label.toUpperCase()),
h("span", { class: "badge", dataset: { fresh: city.snapshotFreshness } }, `SNAPSHOT ${FRESHNESS[city.snapshotFreshness].badge}`)),
h("p", { class: "reason" }, a.reason),
kv([
["Tier", zoneTitle(a.zone)],
["Snapshot age", city.snapshotAgeMs === null ? "awaiting live read" : `${formatAge(city.snapshotAgeMs)} · ${city.runtimeLabel}`],
["Last run", ev ? (ev.last_run ? asOfText(ev.last_run, state.timeZone).replace("as of ", "") + lastRunAgo : "no run recorded") : "NO DATA / SNAPSHOT"],
["Last success", ev ? (ev.last_success ? asOfText(ev.last_success, state.timeZone).replace("as of ", "") : "none recorded") : "NO DATA / SNAPSHOT"],
["Run state", ev ? RUN_STATE_LABEL[ev.run_state] : "NO DATA / SNAPSHOT"],
["Failures since success", ev ? String(ev.failure_count) : "NO DATA / SNAPSHOT"],
["Cadence", cadence],
["Evidence from", ev ? ev.source : city.feed ? "the snapshot has no entry for this tower" : "no snapshot read"],
ev?.last_verdict_note ? ["Note", ev.last_verdict_note] : null,
]));
}
dependencySection(a, city) {
const up = city.edges.filter((e) => e.to === a.id || (e.bidirectional && e.from === a.id)).map((e) => (e.to === a.id ? e.from : e.to));
const down = city.edges.filter((e) => e.from === a.id || (e.bidirectional && e.to === a.id)).map((e) => (e.from === a.id ? e.to : e.from));
const chip = (id) => {
if (isSourceNode(id)) {
const k = id.slice(4);
const s = city.sourceByKind[k];
return h("button", { type: "button", class: "chip-btn", onclick: () => this.cb.onOpenSource(k) },
h("span", { "aria-hidden": "true" }, SOURCE_GLYPHS[k]), SOURCE_TITLES[k], h("span", { class: "faint" }, ` · ${s.pill}`));
}
const other = city.agents.find((x) => x.id === id);
return h("button", { type: "button", class: "chip-btn", onclick: () => this.cb.onSelect(id) },
h("span", { class: "dot", dataset: { verdict: other.verdict }, "aria-hidden": "true" }), other.name,
h("span", { class: "sr-only" }, ` (${VERDICTS[other.verdict].label})`));
};
const uniq = (xs) => [...new Set(xs)];
return h("section", { class: "insp-section", "aria-label": "Dependencies" },
h("h3", {}, "Upstream"),
up.length ? h("div", { class: "chips" }, uniq(up).map(chip)) : h("p", { class: "note" }, "No upstream conduit in the brief or feed."),
h("h3", {}, "Downstream"),
down.length ? h("div", { class: "chips" }, uniq(down).map(chip)) : h("p", { class: "note" }, "No downstream conduit in the brief or feed."),
h("p", { class: "note" }, a.sources_origin === "feed" ? "Source wiring reported by the feed." : "Wiring from Sir's brief, not read from the scheduler."));
}
sourcesSection(a, city, state, now) {
if (!a.sources.length) {
return h("section", { class: "insp-section", "aria-label": "Live sources" }, h("h3", {}, "Live sources"),
h("p", { class: "note" }, "NO DATA / SNAPSHOT: no source is wired to this tower."));
}
return h("section", { class: "insp-section", "aria-label": "Live sources" }, h("h3", {}, "Live sources"),
h("ul", { class: "src-rows" }, a.sources.map((k) => {
const s = city.sourceByKind[k];
const when = s.status === "read_ok" ? ` · ${formatAge(now - Date.parse(s.reading.as_of))} ago`
: s.lastGood?.saved ? ` · saved ${formatAge(now - Date.parse(s.lastGood.as_of))} ago` : "";
return h("li", { class: "src-row", dataset: { status: s.connecting ? "reading" : s.configured ? s.status : "failed" } },
h("span", {}, `${SOURCE_GLYPHS[k]} ${s.title}`),
h("span", { class: "state" }, (s.status === "read_ok" ? s.pill + (s.modeBadge ? " · " + s.modeBadge : "") : s.detail) + when));
})));
}
heartbeatSection(a) {
const runs = a.evidence?.history ?? [];
return h("section", { class: "insp-section", "aria-label": "Run heartbeat" }, h("h3", {}, "Heartbeat"),
runs.length
? h("div", { class: "spark-wrap" },
h("canvas", { dataset: { spark: "1" }, role: "img",
"aria-label": `${runs.length} recorded runs: ${runs.filter((r) => r.succeeded === true).length} succeeded, ${runs.filter((r) => r.succeeded === false).length} failed, ${runs.filter((r) => r.succeeded === null).length} unknown` }),
h("p", { class: "spark-caption" }, `${runs.length} runs from the snapshot's history. Bar height = measured duration; no bar = duration not recorded.`))
: h("p", { class: "note" }, a.evidence ? "No run history in the snapshot." : "NO DATA / SNAPSHOT: no run history read."));
}
pipelineSection(a) {
const last = a.evidence?.history?.[0];
if (!last) return null;
const stages = STAGES.map((k) => last.stages.find((s) => s.kind === k) ?? { kind: k, state: "not_recorded", duration_seconds: null });
return h("section", { class: "insp-section", "aria-label": "Last run pipeline" }, h("h3", {}, "Last run pipeline"),
kv(stages.map((s) => [STAGE_TITLES[s.kind], `${s.state.replace("_", " ")}${s.duration_seconds !== null ? ` · ${s.duration_seconds.toFixed(1)}s` : ""}`])));
}
logSection(a, agentEvents, state) {
const lines = [];
for (const o of a.evidence?.recent_outputs ?? []) lines.push({ t: parseTime(o.at), level: "info", text: `[output] ${o.summary}` });
for (const r of (a.evidence?.history ?? []).slice(0, 8)) {
lines.push({ t: parseTime(r.finished_at ?? r.started_at), level: r.succeeded === false ? "bad" : r.succeeded === null ? "warn" : "ok",
text: `[run ${r.id}] ${r.succeeded === true ? "succeeded" : r.succeeded === false ? "failed" : "outcome not recorded"}` });
}
for (const e of agentEvents.slice(-20)) lines.push({ t: e.at, level: e.level, text: `[${e.kind}${e.restored ? " · saved" : ""}] ${e.text}` });
lines.sort((x, y) => (y.t ?? 0) - (x.t ?? 0));
const term = h("pre", { class: "terminal", tabindex: "0", "aria-label": "Agent log" });
if (!lines.length) term.append("no log lines: nothing recorded for this tower yet");
for (const l of lines.slice(0, 40)) {
term.append(h("span", { class: "t-time" }, l.t ? clock24(l.t) + " " : "--:--:-- "),
h("span", { class: l.level === "bad" ? "t-bad" : l.level === "warn" ? "t-warn" : l.level === "info" ? "t-info" : "" }, l.text), "\n");
}
return h("section", { class: "insp-section", "aria-label": "Log" }, h("h3", {}, "Structured log"), term,
h("p", { class: "note" }, "Lines come from the snapshot (outputs, runs) and this session's recorded events."));
}
actionsSection(a, city, state) {
const status = h("p", { class: "note", role: "status", "aria-live": "polite" }, this.actionStatus ?? "");
const say = (text) => { this.actionStatus = text; status.textContent = text; };
const snapshotJson = () => JSON.stringify({
agent: { id: a.id, name: a.name, zone: a.zone, cron: a.cron, cron_time_zone: a.cron_time_zone,
expected_every_seconds: a.expected_every_seconds, sources: a.sources, sources_origin: a.sources_origin },
evidence: a.evidence,
derived: { verdict: a.verdict, reason: a.reason, snapshot_freshness: city.snapshotFreshness, source_issues: a.sourceIssues },
snapshot: city.feed ? { generated_at: city.feed.generated_at, source: city.feed.source, simulated: Boolean(city.feed.simulated) } : null,
copied_at: new Date().toISOString(),
}, null, 2);
return h("section", { class: "insp-section", "aria-label": "Actions" }, h("h3", {}, "Actions"),
h("div", { class: "actions" },
h("button", { type: "button", class: "btn btn-sm", onclick: async () => {
say("Pinging…");
await this.store.pingAgent(a.id);
say(this.store.getState().feed.configured ? "Ping finished: see the log." : "No agent feed configured: nothing to ping.");
} }, "Ping"),
h("button", { type: "button", class: "btn btn-sm", onclick: () => this.cb.onFocusTower(a.id) }, "Inspect"),
h("button", { type: "button", class: "btn btn-sm", onclick: () => {
if (a.sources.length) this.cb.onOpenSource(a.sources[0]);
say(a.evidence ? `Evidence source: ${a.evidence.source}` : "No evidence source: this tower has no snapshot entry.");
} }, "View Source"),
h("button", { type: "button", class: "btn btn-sm", onclick: async () => {
const ok = await copyText(snapshotJson());
say(ok ? "JSON snapshot copied." : "Copy failed: the browser blocked clipboard access.");
} }, "Copy JSON Snapshot")),
status);
}
}
function drawSpark(canvas, history) {
const dpr = Math.min(window.devicePixelRatio || 1, 2);
const w = canvas.clientWidth || 300, hgt = canvas.clientHeight || 64;
canvas.width = Math.round(w * dpr);
canvas.height = Math.round(hgt * dpr);
const ctx = canvas.getContext("2d");
ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
ctx.clearRect(0, 0, w, hgt);
const runs = [...history].reverse();
const durs = runs.map((r) => {
const s = parseTime(r.started_at), f = parseTime(r.finished_at);
return s !== null && f !== null && f >= s ? (f - s) / 1000 : null;
});
const max = Math.max(1, ...durs.filter((d) => d !== null));
const n = runs.length;
const gap = 2;
const bw = Math.max(2, (w - gap * (n - 1)) / n);
ctx.strokeStyle = "rgba(148,178,210,0.25)";
ctx.lineWidth = 1;
ctx.beginPath(); ctx.moveTo(0, hgt - 8.5); ctx.lineTo(w, hgt - 8.5); ctx.stroke();
runs.forEach((r, i) => {
const x = i * (bw + gap);
const color = r.succeeded === true ? "#34d399" : r.succeeded === false ? "#f87171" : "#94a3b8";
const d = durs[i];
ctx.fillStyle = color;
if (d === null) {
ctx.globalAlpha = 0.9;
ctx.fillRect(x, hgt - 10, bw, 3);
} else {
const bh = Math.max(3, ((hgt - 16) * d) / max);
ctx.globalAlpha = 0.85;
ctx.fillRect(x, hgt - 8 - bh, bw, bh);
}
ctx.globalAlpha = 1;
if (r.succeeded === false) {
ctx.fillStyle = "#f87171";
ctx.font = "700 9px ui-monospace, monospace";
ctx.textAlign = "center";
ctx.fillText("✕", x + bw / 2, 10);
}
});
ctx.fillStyle = "rgba(159,176,195,0.8)";
ctx.font = "500 9px ui-monospace, monospace";
ctx.textAlign = "right";
ctx.fillText(`max ${max.toFixed(0)}s`, w - 2, 9);
}
