import { getRuntime } from "@/lib/runtime";
import { forbiddenOrigin, json, rateLimited, refusal, sameOrigin, sessionIdFrom, tooMany } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Investigators and tenant admins: download a signed checkpoint of the current
 * chain head, to keep outside this database. Verifying against it later
 * detects a rebuilt chain or removed recent events.
 */
export async function POST(request: Request) {
  const rt = await getRuntime();
  if (!sameOrigin(request, rt)) return forbiddenOrigin();
  const sessionId = sessionIdFrom(request, rt);
  if (!sessionId) return json({ error: "session_required" }, 401);
  if (await rateLimited(rt, "anchor", sessionId, 10)) return tooMany();
  const r = await rt.service.exportAnchor(sessionId);
  if (!r.ok) return refusal(r);
  return json(
    { format: "aegis-audit-anchor/v1", anchor: r.anchor, publicKey: r.publicKey, exportedAt: r.exportedAt },
    200,
    { "Content-Disposition": `attachment; filename="aegis-audit-anchor-${r.anchor.seq}.json"` },
  );
}
