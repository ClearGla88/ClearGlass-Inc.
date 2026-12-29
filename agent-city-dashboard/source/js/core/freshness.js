export const LADDER = Object.freeze({
liveUnderMs: 15 * 60_000,
staleOverMs: 60 * 60_000,
maxClockSkewMs: 60_000,
});
export const FRESHNESS = Object.freeze({
live: { id: "live", badge: "LIVE", glow: 1.0 },
aging: { id: "aging", badge: "AGING", glow: 0.55 },
stale: { id: "stale", badge: "STALE >60m", glow: 0.2 },
not_read: { id: "not_read", badge: "AWAITING LIVE READ", glow: 0 },
untrusted: { id: "untrusted", badge: "CLOCK SKEW", glow: 0 },
});
export function parseTime(value) {
if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
if (typeof value !== "string" || value.length < 10) return null;
if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(value.trim())) return null;
const t = Date.parse(value);
return Number.isFinite(t) ? t : null;
}
export function classifyFreshness(asOf, now, ladder = LADDER) {
const t = typeof asOf === "number" ? asOf : parseTime(asOf);
if (t === null || !Number.isFinite(t)) return "not_read";
const age = now - t;
if (age < -ladder.maxClockSkewMs) return "untrusted";
if (age < ladder.liveUnderMs) return "live";
if (age <= ladder.staleOverMs) return "aging";
return "stale";
}
export function msUntilNextBoundary(asOf, now, ladder = LADDER) {
const t = typeof asOf === "number" ? asOf : parseTime(asOf);
if (t === null) return null;
const age = now - t;
if (age < -ladder.maxClockSkewMs) return null;
if (age < ladder.liveUnderMs) return ladder.liveUnderMs - age;
if (age <= ladder.staleOverMs) return ladder.staleOverMs - age;
return null;
}
export const VERDICTS = Object.freeze({
green: { id: "green", label: "Healthy", glyph: "✓" },
amber: { id: "amber", label: "Amber", glyph: "◆" },
grey: { id: "grey", label: "Stale", glyph: "◷" },
red: { id: "red", label: "Failed", glyph: "✕" },
unknown: { id: "unknown", label: "Unknown", glyph: "?" },
});
export function deriveVerdict({ evidence, onDemand, expectedEverySeconds, now, futureSkewMs = 300_000,
amberAfter = 1.5, greyAfter = 3.0 }) {
if (!evidence) return "unknown";
const lastRun = parseTime(evidence.last_run);
if (lastRun === null || lastRun > now + futureSkewMs) return "unknown";
const lastSuccess = parseTime(evidence.last_success);
if (lastSuccess !== null && lastSuccess > now + futureSkewMs) return "unknown";
if (evidence.run_state === "failed") return "red";
if (lastSuccess === null) return "red";
if ((evidence.failure_count ?? 0) > 0 && lastRun > lastSuccess) return "red";
if (onDemand) return "amber";
if (typeof expectedEverySeconds !== "number" || !(expectedEverySeconds > 0)) return "unknown";
const ageMs = now - lastSuccess;
const everyMs = expectedEverySeconds * 1000;
if (ageMs > everyMs * greyAfter) return "grey";
if (ageMs > everyMs * amberAfter) return "amber";
return "green";
}
export function asOfText(value, timeZone = "America/Toronto") {
const t = typeof value === "number" ? value : parseTime(value);
if (t === null) return "not read";
return "as of " + formatClock(t, timeZone);
}
export function formatClock(t, timeZone = "America/Toronto") {
try {
return new Intl.DateTimeFormat("en-US", {
month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone, timeZoneName: "short",
}).format(new Date(t));
} catch {
return new Date(t).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}
}
export function formatAge(ms) {
if (ms === null || !Number.isFinite(ms)) return "unknown age";
const abs = Math.abs(ms);
const s = Math.floor(abs / 1000);
if (s < 60) return `${s}s`;
const m = Math.floor(s / 60);
if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
const h = Math.floor(m / 60);
if (h < 48) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
return `${Math.floor(h / 24)}d ${h % 24}h`;
}
export function formatCountdown(ms) {
if (ms === null || !Number.isFinite(ms) || ms < 0) return "--:--";
const s = Math.floor(ms / 1000);
const h = Math.floor(s / 3600);
const m = Math.floor((s % 3600) / 60);
const sec = s % 60;
return (h ? `${h}:${String(m).padStart(2, "0")}` : String(m)) + ":" + String(sec).padStart(2, "0");
}
