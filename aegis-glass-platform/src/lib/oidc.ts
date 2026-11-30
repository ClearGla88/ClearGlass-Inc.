import * as oauth from "oauth4webapi";
import type { AuthLevel } from "./classification";
import type { OidcConfig } from "./config";
import type { Role } from "./policy";

// OpenID Connect relying party: Authorization Code flow with PKCE (S256),
// state, and nonce, built on oauth4webapi (OpenID Certified, no dependencies).
//
// What oauth4webapi checks for us: discovery issuer match, the callback's
// state and RFC 9207 "iss", ID-token alg against provider metadata, presence
// of iss/sub/aud/exp/iat, issuer, audience, azp, exp and nbf with a 30 s
// tolerance, nonce, and auth_time against max_age on step-up.
// What this module adds: the ID-token signature verified against the
// provider's JWKS (oauth4webapi otherwise relies on TLS to the token
// endpoint), refusal of an auth_time in the future, proof that a step-up
// authentication happened after the step-up began, and the mapping of acr/amr
// and group claims onto Aegis auth levels and roles, both failing closed.

export type OidcFailure =
  | "provider_unavailable"
  | "idp_error"
  | "invalid_callback"
  | "token_exchange_failed"
  | "id_token_rejected"
  | "stale_authentication"
  | "no_role_mapped";

export class OidcError extends Error {
  constructor(
    readonly reason: OidcFailure,
    readonly detail: string | null = null,
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
  }
}

export interface PendingLogin {
  state: string;
  nonce: string;
  codeVerifier: string;
  /** Set on step-up: the strength the viewer asked for. */
  requestedAuth: Exclude<AuthLevel, "pwd"> | null;
  /** Epoch ms when this sign-in started. */
  createdAt: number;
}

export interface VerifiedIdentity {
  issuer: string;
  subject: string;
  roles: Role[];
  authLevel: AuthLevel;
  /** Epoch ms of the authentication ceremony at the identity provider. */
  authTime: number;
  acr: string | null;
  amr: string[];
}

/** max_age window oauth4webapi applies on step-up; the stricter check is that auth_time follows the start of the sign-in. */
const STEP_UP_MAX_AGE_SECONDS = 600;
const CLOCK_TOLERANCE_SECONDS = 30;
const HTTP_TIMEOUT_MS = 10_000;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;

type Claims = Readonly<Record<string, unknown>>;

const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Exact claim name first (namespaced claims such as "https://example.com/roles" contain dots), then a dotted path ("realm_access.roles"). */
function claimAt(claims: Claims, name: string): unknown {
  if (name in claims) return claims[name];
  let cur: unknown = claims;
  for (const part of name.split(".")) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Unknown or missing values map to the weaker level: a claim this deployment does not recognise never raises strength. */
export function mapAuthLevel(cfg: Pick<OidcConfig, "acrPhishingResistant" | "acrMfa" | "amrPhishingResistant" | "amrMfa">, claims: Claims) {
  const acr = typeof claims.acr === "string" ? claims.acr : null;
  const amr = strings(claims.amr);
  let level: AuthLevel = "pwd";
  if ((acr !== null && cfg.acrPhishingResistant.includes(acr)) || amr.some((m) => cfg.amrPhishingResistant.includes(m))) level = "phishing_resistant";
  else if ((acr !== null && cfg.acrMfa.includes(acr)) || amr.some((m) => cfg.amrMfa.includes(m))) level = "mfa";
  return { level, acr, amr };
}

/** Only mapped claim values grant a role. A person with none cannot sign in. */
export function mapRoles(cfg: Pick<OidcConfig, "rolesClaim" | "roleMap">, claims: Claims): Role[] {
  const roles = new Set<Role>();
  for (const value of strings(claimAt(claims, cfg.rolesClaim))) {
    const role = cfg.roleMap.get(value);
    if (role) roles.add(role);
  }
  return [...roles].sort();
}

/** Library messages are fixed strings, but they are trimmed to printable ASCII anyway before reaching the audit trail. */
const detailOf = (err: unknown): string => (err instanceof Error ? err.message.replace(/[^\x20-\x7e]/g, "?").slice(0, 200) : "unknown error");

/** The callback's "error" parameter is attacker-controllable text; only RFC 6749-shaped codes are kept. */
const errorCode = (value: string): string => (/^[a-z_]{1,64}$/.test(value) ? value : "unrecognised_error");

export class OidcClient {
  private discovery: { at: number; server: Promise<oauth.AuthorizationServer> } | null = null;
  private readonly client: oauth.Client;

  constructor(
    readonly cfg: OidcConfig,
    private readonly now: () => number = Date.now,
  ) {
    this.client = { client_id: cfg.clientId, [oauth.clockTolerance]: CLOCK_TOLERANCE_SECONDS };
  }

  private options() {
    return {
      signal: () => AbortSignal.timeout(HTTP_TIMEOUT_MS),
      ...(this.cfg.allowInsecureIssuer ? { [oauth.allowInsecureRequests]: true } : {}),
    };
  }

  /** Provider metadata, cached for an hour; a failed discovery is retried on the next sign-in. */
  authorizationServer(): Promise<oauth.AuthorizationServer> {
    if (this.discovery && this.now() - this.discovery.at < DISCOVERY_TTL_MS) return this.discovery.server;
    const issuer = new URL(this.cfg.issuer);
    const server = (async () => {
      let as: oauth.AuthorizationServer;
      try {
        as = await oauth.processDiscoveryResponse(issuer, await oauth.discoveryRequest(issuer, { ...this.options(), algorithm: "oidc" }));
      } catch (err) {
        throw new OidcError("provider_unavailable", detailOf(err));
      }
      if (!as.authorization_endpoint || !as.token_endpoint || !as.jwks_uri) {
        throw new OidcError("provider_unavailable", "discovery document lacks an authorization, token, or JWKS endpoint");
      }
      return as;
    })();
    this.discovery = { at: this.now(), server };
    server.catch(() => {
      if (this.discovery?.server === server) this.discovery = null;
    });
    return server;
  }

  /** The URL to send the browser to. Step-up asks for a fresh ceremony at the requested strength. */
  async authorizationUrl(login: PendingLogin & { codeChallenge: string }): Promise<string> {
    const as = await this.authorizationServer();
    const url = new URL(as.authorization_endpoint as string);
    const p = url.searchParams;
    p.set("client_id", this.cfg.clientId);
    p.set("redirect_uri", this.cfg.redirectUri);
    p.set("response_type", "code");
    p.set("scope", this.cfg.scopes);
    p.set("state", login.state);
    p.set("nonce", login.nonce);
    p.set("code_challenge", login.codeChallenge);
    p.set("code_challenge_method", "S256");
    if (login.requestedAuth) {
      p.set("prompt", "login");
      p.set("max_age", "0");
      const acr = login.requestedAuth === "phishing_resistant" ? this.cfg.acrPhishingResistant : this.cfg.acrMfa;
      if (acr.length > 0) p.set("acr_values", acr.join(" "));
    }
    return url.href;
  }

  /** Validates the callback, redeems the code, verifies the ID token, and maps it. Throws OidcError on any failure. */
  async completeLogin(callbackUrl: URL, login: PendingLogin): Promise<VerifiedIdentity> {
    const as = await this.authorizationServer();

    let params: URLSearchParams;
    try {
      params = oauth.validateAuthResponse(as, this.client, callbackUrl, login.state);
    } catch (err) {
      if (err instanceof oauth.AuthorizationResponseError) throw new OidcError("idp_error", errorCode(err.error));
      throw new OidcError("invalid_callback", detailOf(err));
    }

    let response: Response;
    try {
      response = await oauth.authorizationCodeGrantRequest(as, this.client, oauth.ClientSecretBasic(this.cfg.clientSecret), params, this.cfg.redirectUri, login.codeVerifier, this.options());
    } catch (err) {
      throw new OidcError("provider_unavailable", detailOf(err));
    }

    let result: oauth.TokenEndpointResponse;
    try {
      result = await oauth.processAuthorizationCodeResponse(as, this.client, response, {
        expectedNonce: login.nonce,
        requireIdToken: true,
        ...(login.requestedAuth ? { maxAge: STEP_UP_MAX_AGE_SECONDS } : {}),
      });
    } catch (err) {
      if (err instanceof oauth.ResponseBodyError) throw new OidcError("token_exchange_failed", errorCode(err.error));
      throw new OidcError("id_token_rejected", detailOf(err));
    }
    try {
      await oauth.validateApplicationLevelSignature(as, response, this.options());
    } catch (err) {
      throw new OidcError("id_token_rejected", `signature: ${detailOf(err)}`);
    }
    const claims = oauth.getValidatedIdTokenClaims(result);
    if (!claims) throw new OidcError("id_token_rejected", "no ID token");

    const now = this.now();
    const authTimeSeconds = typeof claims.auth_time === "number" ? claims.auth_time : null;
    // A future auth_time would make every freshness rule pass, so it is refused, not trusted.
    if (authTimeSeconds !== null && authTimeSeconds * 1000 > now + CLOCK_TOLERANCE_SECONDS * 1000) {
      throw new OidcError("id_token_rejected", "auth_time is in the future");
    }
    if (login.requestedAuth && (authTimeSeconds === null || authTimeSeconds * 1000 < login.createdAt - CLOCK_TOLERANCE_SECONDS * 1000)) {
      throw new OidcError("stale_authentication", "the provider did not re-authenticate after the step-up began");
    }
    const roles = mapRoles(this.cfg, claims);
    if (roles.length === 0) throw new OidcError("no_role_mapped");
    const { level, acr, amr } = mapAuthLevel(this.cfg, claims);
    return {
      issuer: claims.iss,
      subject: claims.sub,
      roles,
      authLevel: level,
      authTime: Math.min(now, authTimeSeconds !== null ? authTimeSeconds * 1000 : now),
      acr,
      amr,
    };
  }
}

/** Random values and the PKCE challenge for a new sign-in. */
export async function newLoginSecrets(): Promise<{ state: string; nonce: string; codeVerifier: string; codeChallenge: string }> {
  const codeVerifier = oauth.generateRandomCodeVerifier();
  return {
    state: oauth.generateRandomState(),
    nonce: oauth.generateRandomNonce(),
    codeVerifier,
    codeChallenge: await oauth.calculatePKCECodeChallenge(codeVerifier),
  };
}
