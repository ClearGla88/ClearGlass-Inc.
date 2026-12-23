import { getRuntime } from "@/lib/runtime";
import { UUID_RE, json, rateLimited, refusal, sessionIdFrom, tooMany } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Investigators and tenant admins: one case with its evidence. Each read is audited. */
export async function GET(request: Request, { params }: { params: Promise<{ incidentId: string }> }) {
  const rt = await getRuntime();
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return json({ error: "cross_origin_request_refused" }, 403);
  const { incidentId } = await params;
  if (!UUID_RE.test(incidentId)) return json({ error: "not_found" }, 404);
  const sessionId = sessionIdFrom(request, rt);
  if (!sessionId) return json({ error: "session_required" }, 401);
  if (await rateLimited(rt, "cases", sessionId, 120)) return tooMany();
  const r = await rt.service.getCase(sessionId, incidentId);
  if (!r.ok) return refusal(r);
  const { ok: _ok, ...body } = r;
  return json(body);
}
