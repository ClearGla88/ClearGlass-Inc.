import { getRuntime } from "@/lib/runtime";
import { NO_STORE, clientAddress, json, loginIdFrom, rateLimited, tooMany } from "@/lib/http";
import { clearLoginCookie, sealSessionId, sessionCookie } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// What the sign-in page may tell the person. The specific reason is in the
// audit trail (auth.login_failed); the page never explains which check failed.
const PUBLIC_REASON: Record<string, string> = {
  idp_error: "cancelled",
  no_role_mapped: "no_access",
  tenant_mismatch: "no_access",
  step_up_not_satisfied: "step_up_not_met",
  stale_authentication: "step_up_not_met",
  provider_unavailable: "unavailable",
};

// The identity provider's redirect is a cross-site navigation, so the browser
// would not send the new SameSite=Strict session cookie on a redirect chained
// from it. This page sets the cookie and then navigates from this origin.
const SIGNED_IN_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/">' +
  "<title>Signed in</title></head><body><p>Signed in. <a href=\"/\">Continue to Aegis Glass</a>.</p></body></html>";

/** The identity provider returns here. Consumes the pending sign-in once, whatever the outcome. */
export async function GET(request: Request) {
  const rt = await getRuntime();
  if (!rt.service.oidcEnabled) return json({ error: "not_found" }, 404);
  if (await rateLimited(rt, "callback", clientAddress(request), 30)) return tooMany();
  const headers = new Headers(NO_STORE);
  headers.append("Set-Cookie", clearLoginCookie(rt.config.appOrigin));
  const result = await rt.service.completeOidcLogin(loginIdFrom(request, rt), new URL(request.url));
  if (!result.ok) {
    headers.set("Location", `/?signin=${PUBLIC_REASON[result.reason] ?? "failed"}`);
    return new Response(null, { status: 303, headers });
  }
  headers.append("Set-Cookie", sessionCookie(rt.config.appOrigin, sealSessionId(rt.config.keys.session, result.sessionId), rt.config.sessionTtlSeconds));
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(SIGNED_IN_PAGE, { status: 200, headers });
}
