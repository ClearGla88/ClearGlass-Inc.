import { b64url, hmacSha256 } from "./crypto";
import { cookieNameFor, loginCookieNameFor, parseCookies, unsealLoginId, unsealSessionId } from "./session";
import type { Runtime } from "./runtime";
import type { Refusal } from "./service";

// Shared route-handler plumbing: session lookup, CSRF origin checks, rate
// limits, and JSON responses that are never cached.

export const NO_STORE = { "Cache-Control": "no-store, private, max-age=0", Pragma: "no-cache" } as const;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...NO_STORE, ...headers } });
}

export const refusal = (r: Refusal): Response => json({ error: r.reasons[0] ?? "refused", reasons: r.reasons }, r.httpStatus);

export function sessionIdFrom(request: Request, rt: Runtime): string | null {
  const cookies = parseCookies(request.headers.get("cookie"));
  return unsealSessionId(rt.config.keys.session, cookies[cookieNameFor(rt.config.appOrigin)]);
}

export function loginIdFrom(request: Request, rt: Runtime): string | null {
  const cookies = parseCookies(request.headers.get("cookie"));
  return unsealLoginId(rt.config.keys.session, cookies[loginCookieNameFor(rt.config.appOrigin)]);
}

/**
 * CSRF defence for state-changing requests: the Origin header must be ours.
 * Browsers always send Origin on cross-site POSTs, so a missing Origin is only
 * accepted when Fetch Metadata says the request is same-origin.
 */
export function sameOrigin(request: Request, rt: Runtime): boolean {
  const origin = request.headers.get("origin");
  if (origin) return origin === rt.config.appOrigin;
  return request.headers.get("sec-fetch-site") === "same-origin";
}

export const forbiddenOrigin = () => json({ error: "cross_origin_request_refused" }, 403);

/**
 * Shared fixed-window limiter: one atomic counter per bucket and window in
 * PostgreSQL, so a limit holds across every application instance. The bucket
 * is the limiter name plus a keyed hash of the subject (a session id or a
 * network address), so neither is stored in the clear.
 */
export async function rateLimited(rt: Runtime, limiter: string, subject: string, limit: number, windowMs = 60_000): Promise<boolean> {
  const bucket = `${limiter}:${b64url(hmacSha256(rt.config.keys.rateLimit, `${limiter}\u0000${subject}`)).slice(0, 32)}`;
  return (await rt.store.hitRateLimit(bucket, windowMs, Date.now())) > limit;
}

export const tooMany = () => json({ error: "rate_limited" }, 429, { "Retry-After": "60" });

export async function resetRateLimits(rt: Runtime) {
  await rt.store.clearRateLimits();
}

/**
 * The client address for limits on unauthenticated routes. Behind a proxy this
 * is the first X-Forwarded-For hop, which is only trustworthy when the proxy
 * overwrites the header; deployment notes say which platforms do.
 */
export const clientAddress = (request: Request): string => request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
