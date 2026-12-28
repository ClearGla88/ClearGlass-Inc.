import { functionSourceAdapter } from "./index.js";
const PAGE = 50;
export function payloadOf(result) {
let p = result && typeof result === "object" && ("payload" in result || "content" in result) ? result.payload : result;
if (typeof p === "string") {
try { p = JSON.parse(p); } catch {   }
}
if ((p === undefined || p === null) && Array.isArray(result?.content)) {
const text = result.content.filter((c) => c?.type === "text").map((c) => c.text).join("\n");
try { p = JSON.parse(text); } catch { p = text; }
}
return p;
}
// A connector reply flagged as an error is a failed read, never a reading. The runtime
// rejects tool failures, but a reply that arrives with isError set anyway must not be
// parsed as data: an error text holds no threads, so it would count as an empty inbox.
export function connectorResult(result) {
if (result && typeof result === "object" && result.isError === true) {
const text = Array.isArray(result.content)
? result.content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join(" ").trim()
: "";
throw new Error(`the connector reported an error${text ? `: ${text.slice(0, 160)}` : ""}`);
}
return payloadOf(result);
}
export function gmailMetrics(payload) {
const threads = Array.isArray(payload?.threads) ? payload.threads : [];
const metrics = { unread_inbox_threads: threads.length };
const est = Number(payload?.resultCountEstimate);
if (Number.isFinite(est)) metrics.unread_inbox_estimate = est;
return metrics;
}
// Stripe amounts are in the currency's smallest unit. Most currencies have two decimals.
// Stripe's currency documentation lists the zero-decimal and three-decimal ones below. UGX is
// on its zero-decimal list but, like ISK, its amounts stay two-decimal in the API (500 is
// 5 UGX), and HUF and TWD are two-decimal except in payouts, so those four divide by 100.
// Checked 2026-12-28 through search excerpts of docs.stripe.com/currencies and Stripe's help
// pages; the pages themselves could not be opened from the environment that wrote this.
const ZERO_DECIMAL = new Set(["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "VND", "VUV", "XAF", "XOF", "XPF"]);
const THREE_DECIMAL = new Set(["BHD", "JOD", "KWD", "OMR", "TND"]);
export function minorUnitDivisor(currency) {
const code = String(currency).toUpperCase();
return ZERO_DECIMAL.has(code) ? 1 : THREE_DECIMAL.has(code) ? 1000 : 100;
}
// Rows of one currency are summed in whole minor units and divided once, so 10 + 20 cents is 0.3.
export function stripeMetrics(balance) {
const minor = {};
const divisor = {};
for (const [field, list] of [["available", balance?.available], ["pending", balance?.pending]]) {
for (const row of Array.isArray(list) ? list : []) {
if (typeof row?.currency === "string" && Number.isFinite(row?.amount)) {
const key = `${field}_${row.currency.toLowerCase()}`;
minor[key] = (minor[key] ?? 0) + row.amount;
divisor[key] = minorUnitDivisor(row.currency);
}
}
}
return Object.fromEntries(Object.keys(minor).map((key) => [key, minor[key] / divisor[key]]));
}
export function slackMetrics(payload) {
const text = typeof payload === "string" ? payload : typeof payload?.result === "string" ? payload.result : "";
if (!text) throw new Error("Slack reply had no text to count");
if (/no unread conversations/i.test(text)) return { unread_conversations: 0 };
const ids = new Set(text.match(/\b[CDG][A-Z0-9]{8,}\b/g) ?? []);
return { unread_conversations: ids.size };
}
export async function connectorBridge(timeoutMs = 90_000) {
const use = globalThis.window?.claude?.use;
if (typeof use !== "function") return null;
try {
return await Promise.race([use("mcp"), new Promise((r) => setTimeout(() => r(null), timeoutMs))]);
} catch {
return null;
}
}
export function connectorAdapters(mcp, timeoutMs) {
const call = async (server, tool, input) => connectorResult(await mcp.callTool(server, tool, input));
const via = (server) => `claude.ai ${server} connector`;
const make = (kind, server, fn) => {
const a = functionSourceAdapter({ kind, fn, timeoutMs });
return { ...a, describe: via(server) };
};
return {
gmail: make("gmail", "Gmail", async () => {
const p = await call("Gmail", "search_threads", { query: "is:unread in:inbox", pageSize: PAGE, view: "THREAD_VIEW_IDS_ONLY" });
return { as_of: new Date().toISOString(), mode: "live", metrics: gmailMetrics(p) };
}),
stripe: make("stripe", "Stripe", async () => {
const accounts = (await call("Stripe", "list_available_accounts_or_orgs", {}))?.accounts;
const acct = Array.isArray(accounts) ? accounts[0] : null;
if (!acct?.stripe_context) throw new Error("no Stripe account available to the connector");
const balance = await call("Stripe", "stripe_api_read", {
stripe_api_operation_id: "GetBalance", stripe_context: acct.stripe_context, livemode: Boolean(acct.livemode), parameters: {},
});
return { as_of: new Date().toISOString(), mode: balance?.livemode === true ? "live" : "test", metrics: stripeMetrics(balance) };
}),
slack: make("slack", "Slack", async () => {
const p = await call("Slack", "slack_list_unreads", { limit: 100 });
return { as_of: new Date().toISOString(), mode: "live", metrics: slackMetrics(p) };
}),
};
}
export const CONNECTOR_KINDS = Object.freeze(["gmail", "stripe", "slack"]);
export const CONNECTOR_DECLARATION = Object.freeze({
servers: [
{ server: "Gmail", tools: ["search_threads"] },
{ server: "Stripe", tools: ["list_available_accounts_or_orgs", "stripe_api_read"] },
{ server: "Slack", tools: ["slack_list_unreads"] },
],
});
