import { EntityStore } from "./entityStore.js";
import { TelemetryClient, sseTransport, pollingTransport } from "./client.js";
import { bridgeConnectorSources } from "./connectorEvents.js";
import { ROSTER } from "../core/roster.js";
export function consoleFlag(config = {}, hash = globalThis.location?.hash ?? "") {
if (hash === "#console-mock") return { on: true, mock: true };
if (hash === "#console") return { on: true, mock: false };
return { on: config.console?.enabled === true, mock: false };
}
export const DEFAULT_THRESHOLDS = Object.freeze({ default: 30_000, "source:": 6 * 60_000 });
async function holdTabLock(name) {
const locks = globalThis.navigator?.locks;
if (!locks?.request) return true;
return new Promise((resolve) => {
locks.request(name, { ifAvailable: true }, (lock) => {
resolve(Boolean(lock));
return lock ? new Promise(() => {}) : undefined;
}).catch(() => resolve(true));
});
}
export async function startConsoleTelemetry({ config = {}, appStore, log = () => {}, banner = null }) {
const flag = consoleFlag(config);
if (!flag.on) return null;
const entities = new EntityStore();
const thresholds = { ...DEFAULT_THRESHOLDS, ...(config.console?.staleMs ?? {}) };
const stopBridge = bridgeConnectorSources(appStore, entities);
log("Console telemetry on: connector reads are mirrored as source events.");
let transport = null;
const c = config.console ?? {};
if (c.streamUrl && c.snapshotUrl) {
transport = c.transport === "poll" ? pollingTransport({ snapshotUrl: c.snapshotUrl }) : sseTransport({ streamUrl: c.streamUrl, snapshotUrl: c.snapshotUrl });
} else if (flag.mock) {
const { mockTransport } = await import("./mockStream.js");
transport = mockTransport({ ids: ROSTER.map((r) => `agent:${r.id}`), faults: c.mockFaults ?? { duplicateRate: 0.05, reorderRate: 0.05, dropRate: 0.02, badRate: 0.03, skewMs: 4000, disconnectEveryMs: 45_000 } });
if (banner) { banner.dataset.telemetrySim = "1"; banner.hidden = false; }
} else {
log("No telemetry stream configured: agents stay not read until a real endpoint exists.");
}
let client = null;
if (transport) {
const mine = await holdTabLock("agent-city-telemetry");
if (!mine) log("Another tab already holds the telemetry stream; this tab will not open a second one.");
else {
client = new TelemetryClient({
transport, store: entities, opts: { staleAfterMs: thresholds.default, reconnectAfterMs: Math.max(60_000, thresholds.default * 2) },
onChange: (st) => log(`Telemetry ${st.transport}: ${st.state}${st.reason ? " · " + st.reason : ""}`),
});
document.addEventListener("visibilitychange", () => client.dispatch({ type: document.visibilityState === "hidden" ? "hidden" : "visible" }));
window.addEventListener("online", () => client.dispatch({ type: "online" }));
window.addEventListener("offline", () => client.dispatch({ type: "offline" }));
client.start();
}
}
const api = { entities, client, thresholds, status: () => client?.status() ?? { state: "no_stream" },
retry() { client?.dispatch({ type: "retry" }); appStore.rereadAll?.(); }, stop() { client?.stop(); stopBridge(); } };
globalThis.agentCityTelemetry = api;
return api;
}
