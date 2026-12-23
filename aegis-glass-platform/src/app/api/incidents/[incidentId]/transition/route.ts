import { z } from "zod";
import { getRuntime } from "@/lib/runtime";
import { UUID_RE, forbiddenOrigin, json, rateLimited, refusal, sameOrigin, sessionIdFrom, tooMany } from "@/lib/http";
import { CASE_ACTIONS } from "@/lib/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  action: z.enum(CASE_ACTIONS),
  note: z.string().max(2000).nullable().optional(),
  expectedVersion: z.number().int().positive(),
});

/** One human decision on a case. The note is required for every decision except claiming. */
export async function POST(request: Request, { params }: { params: Promise<{ incidentId: string }> }) {
  const rt = await getRuntime();
  if (!sameOrigin(request, rt)) return forbiddenOrigin();
  const { incidentId } = await params;
  if (!UUID_RE.test(incidentId)) return json({ error: "not_found" }, 404);
  const sessionId = sessionIdFrom(request, rt);
  if (!sessionId) return json({ error: "session_required" }, 401);
  if (await rateLimited(rt, "case-write", sessionId, 30)) return tooMany();
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ error: "invalid_request" }, 400);
  const r = await rt.service.transitionCase(sessionId, incidentId, { action: parsed.data.action, note: parsed.data.note ?? null, expectedVersion: parsed.data.expectedVersion });
  return r.ok ? json({ case: r.case }) : refusal(r);
}
