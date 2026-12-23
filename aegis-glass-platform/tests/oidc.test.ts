import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "@/lib/config";
import { createRuntime, setRuntime, type Runtime } from "@/lib/runtime";
import { resetRateLimits } from "@/lib/http";
import { mapAuthLevel, mapRoles } from "@/lib/oidc";
import * as login from "@/app/api/auth/login/route";
import * as callback from "@/app/api/auth/callback/route";
import { startMockIdp, type AuthorizeOptions, type MockClaims, type MockIdp } from "./support/mock-idp";

// Sign-in through a real OIDC exchange: an in-process provider on 127.0.0.1
// signs ES256 ID tokens and enforces client secret, single-use codes, and PKCE.

const ORIGIN = "http://localhost:3000";
const TENANT = "6f1d2c3b-0000-4000-8000-00000000c001";
let idp: MockIdp;
let rt: Runtime;
let dir: string;

beforeAll(async () => {
  idp = await startMockIdp({ clientId: "aegis-web", clientSecret: "test secret/with:symbols" });
  dir = await mkdtemp(join(tmpdir(), "aegis-oidc-"));
  const config = loadConfig({
    AEGIS_ENV: "test",
    AEGIS_DEV_LOGIN: "0",
    AEGIS_OIDC_ISSUER: idp.issuer,
    AEGIS_OIDC_CLIENT_ID: "aegis-web",
    AEGIS_OIDC_CLIENT_SECRET: "test secret/with:symbols",
    AEGIS_OIDC_TENANT_ID: TENANT,
    AEGIS_OIDC_TENANT_NAME: "Pilot organisation",
    AEGIS_OIDC_ROLE_MAP: "aegis-members=member, aegis-investigators=investigator, aegis-admins=tenant_admin",
    AEGIS_OIDC_AMR_PHISHING_RESISTANT: "hwk",
  });
  rt = await createRuntime(config, { blobRoot: dir, seed: false });
  setRuntime(rt);
});
afterAll(async () => {
  setRuntime(null);
  await rt.db.close();
  await idp.close();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => resetRateLimits(rt));

const cookiesOf = (res: Response) => res.headers.getSetCookie();
const pair = (setCookie: string) => setCookie.split(";")[0] as string;

async function start(opts: { cookie?: string; stepUp?: string; site?: string } = {}) {
  const headers: Record<string, string> = { "sec-fetch-site": opts.site ?? "same-origin" };
  if (opts.cookie) headers.cookie = opts.cookie;
  const res = await login.GET(new Request(`${ORIGIN}/api/auth/login${opts.stepUp ? `?stepUp=${opts.stepUp}` : ""}`, { headers }));
  return { res, location: res.headers.get("location") ?? "", loginCookie: pair(cookiesOf(res)[0] ?? "") };
}

async function finish(location: string, loginCookie: string | null, claims: MockClaims, opts?: AuthorizeOptions) {
  const cb = idp.authorize(location, claims, opts);
  return callback.GET(new Request(cb.href, { headers: loginCookie ? { cookie: loginCookie } : {} }));
}

async function signIn(claims: MockClaims, opts?: AuthorizeOptions) {
  const s = await start();
  const res = await finish(s.location, s.loginCookie, claims, opts);
  const session = cookiesOf(res).find((c) => c.startsWith("aegis_session="));
  return { res, sessionCookie: session ? pair(session) : null };
}

const sessionIdOf = (cookie: string) => Buffer.from(cookie.split("=")[1]?.split(".")[1] ?? "", "base64url").toString("utf8");

async function lastFailure(): Promise<Record<string, unknown> | undefined> {
  const events = await rt.store.listAudit();
  return events.filter((e) => e.type === "auth.login_failed").at(-1)?.data;
}

describe("OIDC sign-in", () => {
  it("starts a code flow with PKCE S256, state, and nonce, and binds it to the browser with a Lax cookie", async () => {
    const { res, location } = await start();
    expect(res.status).toBe(303);
    const url = new URL(location);
    expect(`${url.origin}${url.pathname}`).toBe(`${idp.issuer}/authorize`);
    const p = url.searchParams;
    expect(p.get("response_type")).toBe("code");
    expect(p.get("client_id")).toBe("aegis-web");
    expect(p.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback`);
    expect(p.get("scope")?.split(" ")).toContain("openid");
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((p.get("state") ?? "").length).toBeGreaterThanOrEqual(43);
    expect((p.get("nonce") ?? "").length).toBeGreaterThanOrEqual(43);
    expect(p.get("prompt")).toBeNull();
    const cookie = cookiesOf(res)[0] ?? "";
    expect(cookie).toMatch(/^aegis_login=v1\./);
    for (const attr of ["HttpOnly", "SameSite=Lax", "Path=/api/auth", "Max-Age=600"]) expect(cookie).toContain(attr);
    // The verifier never leaves the server: the browser sees only its challenge.
    expect(location).not.toContain((await rt.db.query<{ code_verifier: string }>("SELECT code_verifier FROM oidc_logins ORDER BY created_at DESC LIMIT 1")).rows[0]?.code_verifier);
  });

  it("refuses to start a sign-in from a cross-site page", async () => {
    expect((await start({ site: "cross-site" })).res.status).toBe(403);
  });

  it("signs a person in, provisioning an identity with mapped roles and no name or email", async () => {
    const { res, sessionCookie } = await signIn({ sub: "subject-alpha", groups: ["aegis-members", "unrelated-group"], amr: ["pwd", "mfa"], name: "Real Person", email: "real.person@example.com" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain('http-equiv="refresh"');
    expect(sessionCookie).not.toBeNull();
    const setCookies = cookiesOf(res);
    expect(setCookies.find((c) => c.startsWith("aegis_session="))).toContain("SameSite=Strict");
    expect(setCookies.find((c) => c.startsWith("aegis_login="))).toContain("Max-Age=0");

    const session = await rt.store.getSession(sessionIdOf(sessionCookie as string));
    expect(session).toMatchObject({ tenantId: TENANT, authLevel: "mfa", authMethod: "oidc" });
    const user = await rt.store.getUser(session?.userId as string);
    expect(user?.roles).toEqual(["member"]);
    expect(user?.displayName).toMatch(/^V-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    const catalogue = await rt.service.listCatalogue(session?.sessionId as string);
    expect(catalogue.ok).toBe(true);

    // Nothing that identifies the person outside the provider is stored anywhere.
    const dump = JSON.stringify([
      (await rt.db.query("SELECT * FROM users")).rows,
      (await rt.db.query("SELECT * FROM identities")).rows,
      await rt.store.listAudit(),
    ]);
    expect(dump).not.toContain("Real Person");
    expect(dump).not.toContain("real.person@example.com");
    expect(idp.tokenRequests).toBeGreaterThan(0);
  });

  it("consumes a pending sign-in once: replaying the callback fails", async () => {
    const s = await start();
    const cb = idp.authorize(s.location, { sub: "subject-replay", groups: ["aegis-members"] });
    const first = await callback.GET(new Request(cb.href, { headers: { cookie: s.loginCookie } }));
    expect(first.status).toBe(200);
    const again = await callback.GET(new Request(cb.href, { headers: { cookie: s.loginCookie } }));
    expect(again.status).toBe(303);
    expect(again.headers.get("location")).toBe("/?signin=failed");
    expect(await lastFailure()).toMatchObject({ reason: "login_state_invalid" });
  });

  it("binds the sign-in to the browser that started it (login CSRF)", async () => {
    const victim = await start();
    const attacker = await start();
    // The attacker's code, delivered to a browser holding a different pending sign-in.
    const res = await finish(attacker.location, victim.loginCookie, { sub: "subject-attacker", groups: ["aegis-members"] });
    expect(res.headers.get("location")).toBe("/?signin=failed");
    expect(await lastFailure()).toMatchObject({ reason: "invalid_callback" });
    const noCookie = await finish((await start()).location, null, { sub: "subject-x", groups: ["aegis-members"] });
    expect(noCookie.headers.get("location")).toBe("/?signin=failed");
    expect(await lastFailure()).toMatchObject({ reason: "login_state_missing" });
  });

  it("rejects ID tokens with the wrong nonce, audience, or issuer, an expired one, or a forged signature", async () => {
    const cases: Array<[string, AuthorizeOptions]> = [
      ["nonce", { idToken: { nonce: "x".repeat(43) } }],
      ["audience", { idToken: { aud: "another-client" } }],
      ["issuer", { idToken: { iss: "https://evil.example" } }],
      ["expired", { idToken: { exp: Math.floor(Date.now() / 1000) - 600 } }],
      ["future auth_time", { idToken: { auth_time: Math.floor(Date.now() / 1000) + 3600 } }],
      ["forged signature", { forgeSignature: true }],
      ["callback issuer mix-up", { callback: { iss: "https://evil.example" } }],
    ];
    for (const [label, opts] of cases) {
      const { res, sessionCookie } = await signIn({ sub: `subject-${label}`, groups: ["aegis-members"] }, opts);
      expect(sessionCookie, label).toBeNull();
      expect(res.headers.get("location"), label).toBe("/?signin=failed");
      const failure = await lastFailure();
      expect(failure?.reason, label).toBe(label === "callback issuer mix-up" ? "invalid_callback" : "id_token_rejected");
      if (label === "forged signature") expect(String(failure?.detail)).toMatch(/^signature:/);
    }
  });

  it("refuses a person with no mapped group, and reports a cancelled sign-in as such", async () => {
    const before = (await rt.db.query("SELECT count(*) AS n FROM users")).rows[0]?.n;
    const { res } = await signIn({ sub: "subject-nobody", groups: ["everyone"] });
    expect(res.headers.get("location")).toBe("/?signin=no_access");
    expect((await rt.db.query("SELECT count(*) AS n FROM users")).rows[0]?.n).toBe(before);
    const cancelled = await signIn({ sub: "subject-cancel" }, { callback: { error: "access_denied" } });
    expect(cancelled.res.headers.get("location")).toBe("/?signin=cancelled");
    expect(await lastFailure()).toMatchObject({ reason: "idp_error", detail: "access_denied" });
    const junk = await signIn({ sub: "subject-junk" }, { callback: { error: "<script>alert(1)</script>" } });
    expect(junk.res.headers.get("location")).toBe("/?signin=cancelled");
    expect(await lastFailure()).toMatchObject({ detail: "unrecognised_error" });
  });

  it("applies role changes from the provider at the next sign-in, and audits them", async () => {
    const first = await signIn({ sub: "subject-roles", groups: ["aegis-members"] });
    const userId = (await rt.store.getSession(sessionIdOf(first.sessionCookie as string)))?.userId as string;
    const second = await signIn({ sub: "subject-roles", groups: ["aegis-investigators"] });
    expect((await rt.store.getSession(sessionIdOf(second.sessionCookie as string)))?.userId).toBe(userId);
    expect((await rt.store.getUser(userId))?.roles).toEqual(["investigator"]);
    const changed = (await rt.store.listAudit()).filter((e) => e.type === "auth.roles_changed").at(-1);
    expect(changed?.data).toMatchObject({ userId, from: ["member"], to: ["investigator"] });
  });

  it("step-up asks for a fresh, stronger ceremony and replaces the session", async () => {
    const { sessionCookie: old } = await signIn({ sub: "subject-stepup", groups: ["aegis-members"], amr: ["mfa"] });
    const s = await start({ cookie: old as string, stepUp: "phishing_resistant" });
    const p = new URL(s.location).searchParams;
    expect(p.get("prompt")).toBe("login");
    expect(p.get("max_age")).toBe("0");
    expect(p.get("acr_values")).toBe("phr phrh");
    const res = await finish(s.location, s.loginCookie, { sub: "subject-stepup", groups: ["aegis-members"], acr: "phr" });
    const fresh = cookiesOf(res).find((c) => c.startsWith("aegis_session="));
    expect(fresh).toBeDefined();
    expect((await rt.store.getSession(sessionIdOf(pair(fresh as string))))?.authLevel).toBe("phishing_resistant");
    expect((await rt.store.getSession(sessionIdOf(old as string)))?.revokedAt).not.toBeNull();
  });

  it("step-up refuses an authentication older than the request, or weaker than asked, and keeps the old session", async () => {
    const { sessionCookie: old } = await signIn({ sub: "subject-stale", groups: ["aegis-members"], amr: ["mfa"] });
    const stale = await start({ cookie: old as string, stepUp: "phishing_resistant" });
    const r1 = await finish(stale.location, stale.loginCookie, { sub: "subject-stale", groups: ["aegis-members"], acr: "phr", auth_time: Math.floor(Date.now() / 1000) - 300 });
    expect(r1.headers.get("location")).toBe("/?signin=step_up_not_met");
    expect(await lastFailure()).toMatchObject({ reason: "stale_authentication" });
    const weak = await start({ cookie: old as string, stepUp: "phishing_resistant" });
    const r2 = await finish(weak.location, weak.loginCookie, { sub: "subject-stale", groups: ["aegis-members"], amr: ["mfa"] });
    expect(r2.headers.get("location")).toBe("/?signin=step_up_not_met");
    expect(await lastFailure()).toMatchObject({ reason: "step_up_not_satisfied" });
    expect((await rt.store.getSession(sessionIdOf(old as string)))?.revokedAt).toBeNull();
  });

  it("refuses an expired pending sign-in", async () => {
    const loginId = crypto.randomUUID();
    const long = "a".repeat(43);
    await rt.store.insertLogin({ loginId, state: long, nonce: long, codeVerifier: long, requestedAuth: null, replacesSession: null, createdAt: Date.now() - 20 * 60_000, expiresAt: Date.now() - 10 * 60_000 });
    const r = await rt.service.completeOidcLogin(loginId, new URL(`${ORIGIN}/api/auth/callback?code=x&state=${long}`));
    expect(r).toEqual({ ok: false, reason: "login_state_invalid" });
  });
});

describe("claim mapping", () => {
  const cfg = { acrPhishingResistant: ["phr", "phrh"], acrMfa: ["urn:example:mfa"], amrPhishingResistant: ["hwk"], amrMfa: ["mfa"], rolesClaim: "groups", roleMap: new Map([["g-member", "member" as const], ["g-inv", "investigator" as const]]) };
  it("raises authentication strength only for configured values", () => {
    expect(mapAuthLevel(cfg, { acr: "phr" }).level).toBe("phishing_resistant");
    expect(mapAuthLevel(cfg, { amr: ["hwk", "pin"] }).level).toBe("phishing_resistant");
    expect(mapAuthLevel(cfg, { amr: ["pwd", "mfa"] }).level).toBe("mfa");
    expect(mapAuthLevel(cfg, { acr: "urn:example:mfa" }).level).toBe("mfa");
    for (const claims of [{}, { amr: ["otp"] }, { acr: "unknown" }, { amr: "mfa-as-string-is-not-a-list" }, { amr: [1, 2] }]) {
      expect(mapAuthLevel(cfg, claims as Record<string, unknown>).level).toBe("pwd");
    }
  });
  it("grants only mapped roles, from a list, a string, or a nested claim", () => {
    expect(mapRoles(cfg, { groups: ["g-inv", "g-member", "other"] })).toEqual(["investigator", "member"]);
    expect(mapRoles(cfg, { groups: "g-member" })).toEqual(["member"]);
    expect(mapRoles(cfg, { groups: ["other"] })).toEqual([]);
    expect(mapRoles({ ...cfg, rolesClaim: "realm_access.roles" }, { realm_access: { roles: ["g-inv"] } })).toEqual(["investigator"]);
    expect(mapRoles({ ...cfg, rolesClaim: "https://example.com/roles" }, { "https://example.com/roles": ["g-member"] })).toEqual(["member"]);
  });
});
