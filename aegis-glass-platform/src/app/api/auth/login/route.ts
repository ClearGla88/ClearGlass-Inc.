import { getRuntime } from "@/lib/runtime";
import { NO_STORE, clientAddress, json, rateLimited, sessionIdFrom, tooMany } from "@/lib/http";
import { LOGIN_TTL_SECONDS, loginCookie, sealLoginId } from "@/lib/session";
import { OidcError } from "@/lib/oidc";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STEP_UP = new Set(["mfa", "phishing_resistant"]);

/**
 * Starts an OIDC sign-in, or a step-up with ?stepUp=mfa|phishing_resistant,
 * by sending the browser to the identity provider. Only a navigation from this
 * site or a typed address may start one; a cross-site page cannot.
 */
export async function GET(request: Request) {
  const rt = await getRuntime();
  if (!rt.service.oidcEnabled) return json({ error: "not_found" }, 404);
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return json({ error: "cross_origin_request_refused" }, 403);
  if (await rateLimited(rt, "login", clientAddress(request), 30)) return tooMany();
  const requested = new URL(request.url).searchParams.get("stepUp");
  const stepUp = requested && STEP_UP.has(requested) ? (requested as "mfa" | "phishing_resistant") : null;
  try {
    const { loginId, authorizationUrl } = await rt.service.beginOidcLogin({ stepUp, currentSessionId: sessionIdFrom(request, rt) });
    return new Response(null, {
      status: 303,
      headers: { ...NO_STORE, Location: authorizationUrl, "Set-Cookie": loginCookie(rt.config.appOrigin, sealLoginId(rt.config.keys.session, loginId), LOGIN_TTL_SECONDS) },
    });
  } catch (err) {
    if (err instanceof OidcError) return new Response(null, { status: 303, headers: { ...NO_STORE, Location: "/?signin=unavailable" } });
    throw err;
  }
}
