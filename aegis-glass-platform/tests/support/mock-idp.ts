// A minimal OpenID Connect provider for tests: discovery, JWKS, an
// authorization step the test (or a browser) drives, and a token endpoint that
// enforces client authentication, single-use codes, redirect_uri, and PKCE.
// ID tokens are ES256-signed. Only erasable TypeScript is used, so Node can run
// this file directly for the browser suite.

import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface MockClaims {
  sub: string;
  groups?: string[];
  amr?: string[];
  acr?: string;
  /** Epoch seconds. Defaults to now. Use null to omit the claim. */
  auth_time?: number | null;
  [claim: string]: unknown;
}

export interface AuthorizeOptions {
  /** Replace or add ID-token claims (aud, iss, nonce, exp, ...). */
  idToken?: Record<string, unknown>;
  /** Sign the ID token with a different key that claims the provider's kid. */
  forgeSignature?: boolean;
  /** Callback parameters to override (state, iss) or an error response. */
  callback?: Record<string, string>;
}

interface PendingCode {
  claims: MockClaims;
  opts: AuthorizeOptions;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  nonce: string | null;
  used: boolean;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

function signJwt(payload: Record<string, unknown>, key: KeyObject, kid: string): string {
  const header = b64url(JSON.stringify({ alg: "ES256", typ: "JWT", kid }));
  const body = b64url(JSON.stringify(payload));
  const signature = sign("sha256", Buffer.from(`${header}.${body}`), { key, dsaEncoding: "ieee-p1363" });
  return `${header}.${body}.${b64url(signature)}`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export interface MockIdp {
  issuer: string;
  /** Simulates the person authenticating; returns the callback URL the provider would redirect to. */
  authorize(authorizationUrl: string, claims: MockClaims, opts?: AuthorizeOptions): URL;
  /** Persona used when a browser hits /authorize (browser suite). */
  setBrowserPersona(claims: MockClaims): void;
  tokenRequests: number;
  close(): Promise<void>;
}

export async function startMockIdp(client: { clientId: string; clientSecret: string; port?: number }): Promise<MockIdp> {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const forger = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  const kid = "mock-key-1";
  const jwk = { ...privateKeyToPublicJwk(privateKey), kid, alg: "ES256", use: "sig" };
  const codes = new Map<string, PendingCode>();
  let issuer = "";
  let browserPersona: MockClaims | null = null;
  const state = { tokenRequests: 0 };

  const issueCode = (authorizationUrl: string, claims: MockClaims, opts: AuthorizeOptions): URL => {
    const u = new URL(authorizationUrl);
    if (`${u.origin}${u.pathname}` !== `${issuer}/authorize`) throw new Error(`not this provider's authorization endpoint: ${u.origin}${u.pathname}`);
    const p = u.searchParams;
    const redirectUri = p.get("redirect_uri") ?? "";
    const cb = new URL(redirectUri);
    if (opts.callback?.error) {
      cb.searchParams.set("error", opts.callback.error);
      cb.searchParams.set("state", p.get("state") ?? "");
      cb.searchParams.set("iss", issuer);
      return cb;
    }
    if (p.get("response_type") !== "code" || p.get("code_challenge_method") !== "S256" || !p.get("code_challenge")) throw new Error("expected a code flow with PKCE S256");
    const code = b64url(randomBytes(24));
    codes.set(code, { claims, opts, clientId: p.get("client_id") ?? "", redirectUri, codeChallenge: p.get("code_challenge") ?? "", nonce: p.get("nonce"), used: false });
    cb.searchParams.set("code", code);
    cb.searchParams.set("state", p.get("state") ?? "");
    cb.searchParams.set("iss", issuer);
    for (const [k, v] of Object.entries(opts.callback ?? {})) cb.searchParams.set(k, v);
    return cb;
  };

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", issuer);
      if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
        return json(res, 200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["ES256"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
          authorization_response_iss_parameter_supported: true,
        });
      }
      if (req.method === "GET" && url.pathname === "/jwks") return json(res, 200, { keys: [jwk] });
      if (req.method === "GET" && url.pathname === "/authorize") {
        // Browser suite: approve immediately as the configured persona.
        if (!browserPersona) return json(res, 400, { error: "no_persona" });
        const cb = issueCode(url.href, { ...browserPersona }, {});
        res.writeHead(302, { Location: cb.href });
        return res.end();
      }
      if (req.method === "POST" && url.pathname === "/token") {
        state.tokenRequests += 1;
        const auth = req.headers.authorization ?? "";
        const [id, secret] = Buffer.from(auth.replace(/^Basic /, ""), "base64").toString("utf8").split(":").map((v) => decodeURIComponent(v.replace(/\+/g, " ")));
        if (!auth.startsWith("Basic ") || id !== client.clientId || secret !== client.clientSecret) return json(res, 401, { error: "invalid_client" });
        const form = new URLSearchParams(await readBody(req));
        const pending = codes.get(form.get("code") ?? "");
        if (form.get("grant_type") !== "authorization_code" || !pending || pending.used) return json(res, 400, { error: "invalid_grant" });
        pending.used = true;
        if (pending.clientId !== client.clientId || pending.redirectUri !== form.get("redirect_uri")) return json(res, 400, { error: "invalid_grant" });
        const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (challenge !== pending.codeChallenge) return json(res, 400, { error: "invalid_grant" });
        const now = Math.floor(Date.now() / 1000);
        const { auth_time, ...rest } = pending.claims;
        const payload: Record<string, unknown> = {
          iss: issuer,
          aud: client.clientId,
          iat: now,
          exp: now + 300,
          ...(pending.nonce ? { nonce: pending.nonce } : {}),
          ...(auth_time === null ? {} : { auth_time: auth_time ?? now }),
          ...rest,
          ...pending.opts.idToken,
        };
        const idToken = signJwt(payload, pending.opts.forgeSignature ? forger : privateKey, kid);
        return json(res, 200, { access_token: b64url(randomBytes(24)), token_type: "Bearer", expires_in: 300, id_token: idToken });
      }
      json(res, 404, { error: "not_found" });
    })().catch(() => json(res, 500, { error: "server_error" }));
  });

  await new Promise<void>((resolve) => server.listen(client.port ?? 0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock IdP did not bind");
  issuer = `http://127.0.0.1:${address.port}`;

  return {
    issuer,
    authorize: (authorizationUrl, claims, opts = {}) => issueCode(authorizationUrl, claims, opts),
    setBrowserPersona: (claims) => {
      browserPersona = claims;
    },
    get tokenRequests() {
      return state.tokenRequests;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function privateKeyToPublicJwk(key: KeyObject): Record<string, unknown> {
  const { kty, crv, x, y } = key.export({ format: "jwk" });
  return { kty, crv, x, y };
}
