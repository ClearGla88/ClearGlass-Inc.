export const ZONES = Object.freeze({
core: { id: "core", title: "Core", long: "Executive & Core Row" },
operations: { id: "operations", title: "Operations", long: "Front Operations Row" },
onDemand: { id: "onDemand", title: "On-Demand", long: "On-Demand Zone" },
});
export const ZONE_IDS = Object.freeze(["core", "operations", "onDemand"]);
export const ROSTER = Object.freeze([
["CEO", "core"], ["STRATEGY", "core"], ["RESEARCH", "core"], ["BILLING", "core"],
["MARKETING", "core"], ["SALES", "core"], ["SEO", "core"],
["FINANCE", "operations"], ["SUPPORT", "operations"], ["OPS", "operations"],
["SECURITY", "operations"], ["CONTENT", "operations"], ["PRODUCT", "operations"], ["DEV", "operations"],
["LEGAL", "onDemand"], ["COMPLIANCE", "onDemand"],
].map(([name, zone]) => Object.freeze({ id: name.toLowerCase(), name, zone })));
export const SOURCE_KINDS = Object.freeze(["gmail", "stripe", "gumroad", "github", "slack"]);
export const SOURCE_TITLES = Object.freeze({
gmail: "Gmail",
stripe: "Stripe",
gumroad: "Gumroad",
github: "GitHub",
slack: "Slack",
});
export const SOURCE_GLYPHS = Object.freeze({
gmail: "@",
stripe: "$",
gumroad: "G",
github: "</>",
slack: "#",
});
export const BRIEF_EDGES = Object.freeze([
{ from: "src:stripe", to: "billing" },
{ from: "billing", to: "finance" },
{ from: "src:gmail", to: "support" },
{ from: "src:gmail", to: "sales" },
{ from: "src:github", to: "dev" },
{ from: "dev", to: "security" },
{ from: "research", to: "content" },
{ from: "content", to: "seo" },
{ from: "seo", to: "marketing" },
{ from: "legal", to: "compliance", bidirectional: true },
].map((edge) => Object.freeze({ bidirectional: false, origin: "brief", ...edge })));
export function briefSourcesFor(agentId) {
return BRIEF_EDGES.filter((e) => e.to === agentId && e.from.startsWith("src:")).map((e) => e.from.slice(4));
}
export function unreadDefinitions() {
return ROSTER.map((r) => ({
id: r.id,
name: r.name,
zone: r.zone,
enabled: true,
cron: null,
cron_time_zone: null,
expected_every_seconds: null,
sources: [],
sources_origin: "unread",
}));
}
export function rosterEntry(id) {
return ROSTER.find((r) => r.id === id) ?? null;
}
export function isSourceNode(id) {
return typeof id === "string" && id.startsWith("src:");
}
export function zoneTitle(zone) {
return ZONES[zone]?.title ?? "Unknown zone";
}
