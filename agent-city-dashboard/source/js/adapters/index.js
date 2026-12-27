import { parseCityFeed, parseSourceBody, FeedError } from "../core/feed.js";
import { SOURCE_KINDS } from "../core/roster.js";
export const DEFAULT_TIMEOUT_MS = 8000;
export async function sha256Hex(text) {
const subtle = globalThis.crypto?.subtle;
if (!subtle) return null;
const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export function withTimeout(signal, timeoutMs) {
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(new DOMException(`timed out after ${Math.round(timeoutMs / 1000)} s`, "TimeoutError")), timeoutMs);
const onAbort = () => controller.abort(signal.reason);
if (signal) {
if (signal.aborted) controller.abort(signal.reason);
else signal.addEventListener("abort", onAbort, { once: true });
}
return {
signal: controller.signal,
done() {
clearTimeout(timer);
signal?.removeEventListener("abort", onAbort);
},
};
}
function reasonText(err) {
if (err?.name === "TimeoutError") return err.message;
if (err?.name === "AbortError") return "read cancelled";
if (err instanceof FeedError) return "invalid response: " + err.message;
return err?.message ? String(err.message).slice(0, 200) : "read failed";
}
async function fetchText(url, { headers = {}, signal, fetchImpl = globalThis.fetch }) {
const res = await fetchImpl(url, { headers: { Accept: "application/json", ...headers }, cache: "no-store",
credentials: "same-origin", signal });
const text = await res.text();
if (!res.ok) throw new Error(`HTTP ${res.status}`);
return text;
}
export function httpSourceAdapter({ kind, url, headers, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl }) {
if (!SOURCE_KINDS.includes(kind)) throw new Error(`unknown source kind ${kind}`);
if (typeof url !== "string" || !url) throw new Error(`${kind}: url is required`);
return {
kind,
describe: url,
simulated: false,
async read(signal) {
const t = withTimeout(signal, timeoutMs);
const requestedAt = new Date();
try {
const text = await fetchText(url, { headers, signal: t.signal, fetchImpl });
const respondedAt = new Date();
let json;
try { json = JSON.parse(text); } catch { throw new FeedError("body is not JSON"); }
const body = parseSourceBody(kind, json);
return {
kind,
as_of: body.as_of,
mode: body.mode,
metrics: body.metrics,
latency_ms: respondedAt - requestedAt,
evidence: {
source: url,
requested_at: requestedAt.toISOString(),
responded_at: respondedAt.toISOString(),
response_sha256: await sha256Hex(text),
simulated: false,
},
};
} catch (err) {
throw new Error(reasonText(err));
} finally {
t.done();
}
},
};
}
export function httpFeedAdapter({ url, mode = "live", headers, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl }) {
if (typeof url !== "string" || !url) throw new Error("feed url is required");
if (mode !== "live" && mode !== "snapshot") throw new Error("feed mode must be live or snapshot");
return {
mode,
describe: url,
simulated: false,
async read(signal) {
const t = withTimeout(signal, timeoutMs);
const requestedAt = new Date();
try {
const text = await fetchText(url, { headers, signal: t.signal, fetchImpl });
let json;
try { json = JSON.parse(text); } catch { throw new FeedError("body is not JSON"); }
const feed = parseCityFeed(json);
return { ...feed, read_meta: { url, requested_at: requestedAt.toISOString(), responded_at: new Date().toISOString(),
response_sha256: await sha256Hex(text), mode } };
} catch (err) {
throw new Error(reasonText(err));
} finally {
t.done();
}
},
};
}
export function functionSourceAdapter({ kind, fn, timeoutMs = DEFAULT_TIMEOUT_MS }) {
if (!SOURCE_KINDS.includes(kind)) throw new Error(`unknown source kind ${kind}`);
if (typeof fn !== "function") throw new Error(`${kind}: adapter must be a function`);
return {
kind,
describe: `AgentCityConfig.adapters.${kind}()`,
simulated: false,
async read(signal) {
const t = withTimeout(signal, timeoutMs);
const requestedAt = new Date();
try {
const raw = await Promise.race([
Promise.resolve().then(() => fn({ signal: t.signal })),
new Promise((_, reject) => t.signal.addEventListener("abort", () => reject(t.signal.reason), { once: true })),
]);
const respondedAt = new Date();
const body = parseSourceBody(kind, raw);
return {
kind, as_of: body.as_of, mode: body.mode, metrics: body.metrics, latency_ms: respondedAt - requestedAt,
evidence: { source: `AgentCityConfig.adapters.${kind}`, requested_at: requestedAt.toISOString(),
responded_at: respondedAt.toISOString(), response_sha256: await sha256Hex(JSON.stringify(raw)), simulated: false },
};
} catch (err) {
throw new Error(reasonText(err));
} finally {
t.done();
}
},
};
}
export function functionFeedAdapter({ fn, mode = "live", timeoutMs = DEFAULT_TIMEOUT_MS }) {
if (typeof fn !== "function") throw new Error("feed loader must be a function");
return {
mode,
describe: "AgentCityConfig.loadSnapshot()",
simulated: false,
async read(signal) {
const t = withTimeout(signal, timeoutMs);
const requestedAt = new Date();
try {
const raw = await Promise.race([
Promise.resolve().then(() => fn({ signal: t.signal })),
new Promise((_, reject) => t.signal.addEventListener("abort", () => reject(t.signal.reason), { once: true })),
]);
const feed = parseCityFeed(raw);
return { ...feed, read_meta: { url: "AgentCityConfig.loadSnapshot", requested_at: requestedAt.toISOString(),
responded_at: new Date().toISOString(), response_sha256: await sha256Hex(JSON.stringify(raw)), mode } };
} catch (err) {
throw new Error(reasonText(err));
} finally {
t.done();
}
},
};
}
export function adaptersFromConfig(config = {}, { fetchImpl } = {}) {
const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs >= 1000 ? config.timeoutMs : DEFAULT_TIMEOUT_MS;
const sources = {};
const errors = [];
for (const kind of SOURCE_KINDS) {
const entry = config.sources?.[kind] ?? config.adapters?.[kind];
if (!entry) continue;
try {
if (typeof entry === "function") sources[kind] = functionSourceAdapter({ kind, fn: entry, timeoutMs });
else if (entry.url) sources[kind] = httpSourceAdapter({ kind, url: entry.url, headers: entry.headers, timeoutMs, fetchImpl });
} catch (err) {
errors.push(`${kind}: ${err.message}`);
}
}
let feed = null;
const loader = typeof config.feed?.load === "function" ? config.feed.load : typeof config.loadSnapshot === "function" ? config.loadSnapshot : null;
if (loader) {
try {
feed = functionFeedAdapter({ fn: loader, mode: config.feed?.mode ?? "live", timeoutMs });
} catch (err) {
errors.push(`feed: ${err.message}`);
}
} else if (config.feed?.url) {
try {
feed = httpFeedAdapter({ url: config.feed.url, mode: config.feed.mode ?? "live", headers: config.feed.headers,
timeoutMs, fetchImpl });
} catch (err) {
errors.push(`feed: ${err.message}`);
}
}
return { feed, sources, errors, timeoutMs };
}
