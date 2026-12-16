// How much the console may claim about a snapshot (docs/TRUTH_REMEDIATION.md, batch B1).
// Green is evidence, not decoration: it is allowed only for a fresh snapshot from the API.
// Kept free of imports so node:test can load it without the Next.js bundler.

export type EvidenceState = "live" | "stale" | "sample";

export interface Evidence {
  state: EvidenceState;
  ageMs: number | null;
  reason: string;
}

export interface Badge {
  text: string;
  color: string;
}

/** An API snapshot older than this is stale. Same five-minute window as recent completions. */
export const FRESH_FOR_MS = 300_000;
/** A snapshot dated further ahead than this means the clocks disagree, so its age is unknown. */
export const MAX_CLOCK_SKEW_MS = 60_000;

const OK = "var(--cg-ok)";
const WARN = "var(--cg-warn)";
const BAD = "var(--cg-bad)";
const UNKNOWN = "var(--cg-unknown)";

const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`;

export function classifyEvidence(fromApi: boolean, generatedAt: unknown, now: number): Evidence {
  if (!fromApi) return { state: "sample", ageMs: null, reason: "committed demo snapshot (fictional sample data)" };
  const taken = typeof generatedAt === "string" ? Date.parse(generatedAt) : Number.NaN;
  if (!Number.isFinite(taken)) return { state: "stale", ageMs: null, reason: "API snapshot has no valid timestamp" };
  const ageMs = now - taken;
  if (ageMs < -MAX_CLOCK_SKEW_MS) {
    return { state: "stale", ageMs: null, reason: "API snapshot is dated in the future; the clocks disagree" };
  }
  if (ageMs > FRESH_FOR_MS) return { state: "stale", ageMs, reason: `API snapshot is ${minutes(ageMs)} old` };
  return { state: "live", ageMs, reason: "fresh API snapshot" };
}

export function evidenceChip(e: Evidence): Badge {
  if (e.state === "live") return { text: "live api", color: OK };
  if (e.state === "stale") return { text: "stale api snapshot", color: WARN };
  return { text: "SAMPLE, NOT LIVE", color: WARN };
}

/** The banner under the header. Sample data always says so; an API failure note is added, never substituted. */
export function evidenceNotice(e: Evidence, note: string | null): string | null {
  if (e.state === "sample") {
    const why = note ?? "No API is configured.";
    return `SAMPLE, NOT LIVE: this is the committed demo snapshot, fictional data that is not your office. ${why} Status lights show UNKNOWN (grey) and actions need a running API.`;
  }
  if (e.state === "stale") {
    return `STALE: ${e.reason}. Status lights show UNKNOWN (grey) until a fresh snapshot arrives.`;
  }
  return null;
}

export function auditChip(e: Evidence, verify: { ok: boolean; count: number; broken_at: number | null }): Badge {
  if (!verify.ok) return { text: `audit broken at #${verify.broken_at} · ${verify.count}`, color: BAD };
  if (e.state === "live") return { text: `audit verified · ${verify.count}`, color: OK };
  return { text: `audit unknown (${e.state === "sample" ? "sample data" : "stale snapshot"}) · ${verify.count}`, color: UNKNOWN };
}
