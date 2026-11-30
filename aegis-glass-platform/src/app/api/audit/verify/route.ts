import { z } from "zod";
import { getRuntime } from "@/lib/runtime";
import { forbiddenOrigin, json, refusal, sameOrigin, sessionIdFrom } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Anchor = z.object({
  seq: z.number().int().positive(),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  ts: z.string().max(40),
  keyId: z.string().regex(/^[a-z0-9-]{1,40}$/),
  signature: z.string().regex(/^[A-Za-z0-9_-]{40,200}$/),
});
const Body = z.object({ anchor: Anchor.nullable().optional() });

/**
 * Investigators and tenant admins: replay the audit hash chain and its signed
 * checkpoints, optionally against an anchor exported earlier.
 */
export async function POST(request: Request) {
  const rt = await getRuntime();
  if (!sameOrigin(request, rt)) return forbiddenOrigin();
  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return json({ error: "invalid_anchor" }, 400);
  await rt.service.checkpointNow();
  const r = await rt.service.verifyAudit(sessionIdFrom(request, rt) ?? "", parsed.data.anchor ?? null);
  if ("httpStatus" in r) return refusal(r);
  return json(
    r.ok
      ? { ok: true, events: r.events, checkpoints: r.checkpoints, headSeq: r.headSeq, anchorSeq: r.anchorSeq, checkedAt: r.checkedAt }
      : { ok: false, failedAtSeq: r.failedAtSeq, reason: r.reason, checkedAt: r.checkedAt },
  );
}
