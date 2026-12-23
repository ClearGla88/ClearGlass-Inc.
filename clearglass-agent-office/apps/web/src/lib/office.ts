// Server-side data access. The browser never sees the API URL or the operator token.
import demo from "@/data/demo-snapshot.json";
import { classifyEvidence, type Evidence } from "./evidence";
import type { Snapshot } from "./types";

export interface Loaded {
  snap: Snapshot;
  /** The snapshot came from the API. Gates actions; says nothing about freshness. */
  live: boolean;
  note: string | null;
  /** What the screen may claim about this snapshot: live, stale or sample. */
  evidence: Evidence;
}

export function apiConfig(): { url: string; token: string | undefined } | null {
  const url = process.env.OFFICE_API_URL?.replace(/\/+$/, "");
  return url ? { url, token: process.env.OFFICE_API_TOKEN || undefined } : null;
}

export async function loadSnapshot(): Promise<Loaded> {
  const api = apiConfig();
  if (api) {
    try {
      const res = await fetch(`${api.url}/snapshot`, {
        headers: api.token ? { Authorization: `Bearer ${api.token}` } : {},
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) return loaded((await res.json()) as Snapshot, true, null);
      return loaded(offline(), false, `API returned ${res.status}; showing the offline snapshot.`);
    } catch {
      return loaded(offline(), false, "API unreachable; showing the offline snapshot.");
    }
  }
  return loaded(offline(), false, null);
}

function loaded(snap: Snapshot, live: boolean, note: string | null): Loaded {
  return { snap, live, note, evidence: classifyEvidence(live, snap.generated_at, Date.now()) };
}

function offline(): Snapshot {
  return { ...(demo as unknown as Snapshot), source: "snapshot" };
}
