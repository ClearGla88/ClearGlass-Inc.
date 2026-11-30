import { getRuntime } from "@/lib/runtime";
import { json, rateLimited, refusal, sessionIdFrom, tooMany } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Investigators and tenant admins: the tenant's cases (?open=1 for open ones only). Each listing is audited. */
export async function GET(request: Request) {
  const rt = await getRuntime();
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return json({ error: "cross_origin_request_refused" }, 403);
  const sessionId = sessionIdFrom(request, rt);
  if (!sessionId) return json({ error: "session_required" }, 401);
  if (await rateLimited(rt, "cases", sessionId, 120)) return tooMany();
  const r = await rt.service.listCases(sessionId, { openOnly: new URL(request.url).searchParams.get("open") === "1" });
  return r.ok ? json({ cases: r.cases }) : refusal(r);
}
