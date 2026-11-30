import { createPublicKey, type KeyObject } from "node:crypto";
import { isAbsolute } from "node:path";
import { fromB64url, generateSigningKeyPair, hmacSha256, randomKey, signingKeyFromJwk, type SigningKeyPair } from "./crypto";
import { ROLES, type Role } from "./policy";

// Configuration fails closed. In production every key must be supplied,
// distinct, and full-length, sign-in must come from an OIDC provider, and the
// risk engine's mode must be chosen explicitly; anything missing stops startup
// with the exact variable name. Development and test generate ephemeral keys.

export class ConfigError extends Error {}

export type AegisEnv = "development" | "test" | "production";

/** "observe" logs what the risk engine would block or pause, without doing it (rollout stage 2). */
export type RiskMode = "enforce" | "observe";

/**
 * Controls that need a legal, privacy, or executive decision before production
 * use. Development and test enable them; production keeps each one off until
 * its variable is set to "enabled". The code cannot record the approval itself:
 * whoever sets the variable is asserting that the approval exists.
 */
export interface ActivationGates {
  /** Honey (canary) assets. Needs legal review of the decoys and the playbook. */
  honeyAssets: boolean;
  /** Browser-reported risk signals (focus, print, copy, automation). Needs privacy review and user notice. */
  clientSignals: boolean;
}

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string;
  /** The one Aegis tenant this identity provider signs people into. */
  tenantId: string;
  tenantName: string;
  /** ID-token claim that carries group or role names. */
  rolesClaim: string;
  /** Claim value to Aegis role. A person with no mapped value cannot sign in. */
  roleMap: ReadonlyMap<string, Role>;
  acrPhishingResistant: readonly string[];
  acrMfa: readonly string[];
  amrPhishingResistant: readonly string[];
  amrMfa: readonly string[];
  /** Plain-http issuer, accepted only outside production (local identity provider, tests). */
  allowInsecureIssuer: boolean;
}

export interface AegisKeys {
  /** HMAC key for media capabilities and session binding. */
  capability: Buffer;
  /** HMAC key for trace-token check symbols. */
  trace: Buffer;
  /** HMAC key for tenant / viewer / session pseudonyms. */
  pseudonym: Buffer;
  /** HMAC key for the session and login cookies. */
  session: Buffer;
  /** Derived from the pseudonym key: hashes rate-limit buckets so no raw ids or addresses are stored. */
  rateLimit: Buffer;
  /** Key-encryption keys by id, and which one wraps new data keys. Retired ids stay for unwrap. */
  keks: Map<string, Buffer>;
  activeKekId: string;
  /** Ed25519 key for view receipts and audit checkpoints. */
  signing: SigningKeyPair;
  /** Public keys by id for verifying receipts and checkpoints, including retired signing keys. */
  verificationKeys: Map<string, KeyObject>;
}

export interface AegisConfig {
  env: AegisEnv;
  appOrigin: string;
  databaseUrl: string | null;
  dataDir: string | null;
  /** Sealed-blob directory. Required in production; it must be persistent and private. */
  blobDir: string | null;
  migrationsDir: string;
  devLogin: boolean;
  oidc: OidcConfig | null;
  sessionTtlSeconds: number;
  sessionIdleSeconds: number;
  riskMode: RiskMode;
  gates: ActivationGates;
  riskEventRetentionDays: number;
  /** Interval of the in-process maintenance job; null disables it. */
  maintenanceIntervalSeconds: number | null;
  keys: AegisKeys;
  ephemeralKeys: boolean;
}

type Env = Record<string, string | undefined>;

const SYMMETRIC = {
  capability: "AEGIS_CAPABILITY_KEY",
  trace: "AEGIS_TRACE_KEY",
  pseudonym: "AEGIS_PSEUDONYM_KEY",
  session: "AEGIS_SESSION_KEY",
} as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID_RE = /^[a-z0-9-]{1,40}$/;

function decode32(name: string, raw: string): Buffer {
  let buf: Buffer;
  try {
    buf = fromB64url(raw);
  } catch {
    throw new ConfigError(`${name} must be base64url`);
  }
  if (buf.length !== 32) throw new ConfigError(`${name} must decode to exactly 32 bytes`);
  return buf;
}

function key32(env: Env, name: string): Buffer {
  const raw = env[name];
  if (!raw) throw new ConfigError(`${name} is required in production (32 random bytes, base64url)`);
  return decode32(name, raw);
}

function intIn(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be an integer from ${min} to ${max}`);
  return n;
}

const list = (raw: string | undefined, fallback: readonly string[]): string[] =>
  raw === undefined ? [...fallback] : raw.split(",").map((v) => v.trim()).filter(Boolean);

function gate(env: Env, name: string, mode: AegisEnv): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "") return mode !== "production";
  if (raw !== "enabled" && raw !== "disabled") throw new ConfigError(`${name} must be "enabled" or "disabled"`);
  return raw === "enabled";
}

/** "groupA=member, groupB=tenant_admin". Every value must be a known role. */
export function parseRoleMap(raw: string | undefined): Map<string, Role> {
  const map = new Map<string, Role>();
  for (const pair of (raw ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const i = pair.lastIndexOf("=");
    const claim = pair.slice(0, i).trim();
    const role = pair.slice(i + 1).trim();
    if (i <= 0 || !claim || !(ROLES as readonly string[]).includes(role)) {
      throw new ConfigError(`AEGIS_OIDC_ROLE_MAP entries must look like claimValue=role, with role one of ${ROLES.join(", ")}`);
    }
    map.set(claim, role as Role);
  }
  if (map.size === 0) throw new ConfigError("AEGIS_OIDC_ROLE_MAP is required: map at least one claim value to an Aegis role");
  return map;
}

function parseOidc(env: Env, appOrigin: string, mode: AegisEnv): OidcConfig | null {
  const issuer = env.AEGIS_OIDC_ISSUER;
  if (!issuer) {
    if (mode === "production") throw new ConfigError("AEGIS_OIDC_ISSUER is required in production: sign-in must come from the organisation's identity provider");
    return null;
  }
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    throw new ConfigError("AEGIS_OIDC_ISSUER must be an absolute URL");
  }
  const local = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  if (url.protocol !== "https:" && !(local && mode !== "production")) {
    throw new ConfigError("AEGIS_OIDC_ISSUER must be an https URL (plain http is accepted only for a local provider outside production)");
  }
  const need = (name: string): string => {
    const v = env[name];
    if (!v) throw new ConfigError(`${name} is required when AEGIS_OIDC_ISSUER is set`);
    return v;
  };
  const tenantId = need("AEGIS_OIDC_TENANT_ID");
  if (!UUID_RE.test(tenantId)) throw new ConfigError("AEGIS_OIDC_TENANT_ID must be a lowercase UUID");
  const rolesClaim = env.AEGIS_OIDC_ROLES_CLAIM ?? "groups";
  if (!/^[A-Za-z0-9_:./-]{1,100}$/.test(rolesClaim)) throw new ConfigError("AEGIS_OIDC_ROLES_CLAIM must be a claim name");
  const scopes = list(env.AEGIS_OIDC_SCOPES, ["openid"]);
  if (!scopes.includes("openid")) scopes.unshift("openid");
  return {
    issuer,
    clientId: need("AEGIS_OIDC_CLIENT_ID"),
    clientSecret: need("AEGIS_OIDC_CLIENT_SECRET"),
    redirectUri: `${appOrigin}/api/auth/callback`,
    scopes: scopes.join(" "),
    tenantId,
    tenantName: (env.AEGIS_OIDC_TENANT_NAME ?? "Organisation").slice(0, 200),
    rolesClaim,
    roleMap: parseRoleMap(env.AEGIS_OIDC_ROLE_MAP),
    // OpenID EAP ACR values for phishing-resistant authentication. Other
    // providers emit their own values; list them here or in AMR below.
    acrPhishingResistant: list(env.AEGIS_OIDC_ACR_PHISHING_RESISTANT, ["phr", "phrh"]),
    acrMfa: list(env.AEGIS_OIDC_ACR_MFA, []),
    amrPhishingResistant: list(env.AEGIS_OIDC_AMR_PHISHING_RESISTANT, []),
    // RFC 8176 "mfa": multiple-factor authentication.
    amrMfa: list(env.AEGIS_OIDC_AMR_MFA, ["mfa"]),
    allowInsecureIssuer: local && mode !== "production",
  };
}

/** Retired signing keys, for verifying old receipts and checkpoints: base64url of {"keys":[{kid, kty:"OKP", crv:"Ed25519", x}]}. */
function parseVerifyJwks(raw: string | undefined): Map<string, KeyObject> {
  const out = new Map<string, KeyObject>();
  if (!raw) return out;
  try {
    const set = JSON.parse(fromB64url(raw).toString("utf8")) as { keys?: Array<Record<string, unknown>> };
    for (const jwk of set.keys ?? []) {
      if (typeof jwk.kid !== "string" || !ID_RE.test(jwk.kid) || jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || "d" in jwk) throw new Error("bad key");
      out.set(jwk.kid, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x } as never, format: "jwk" }));
    }
  } catch {
    throw new ConfigError('AEGIS_SIGNING_VERIFY_JWKS must be base64url JSON {keys:[{kid, kty:"OKP", crv:"Ed25519", x}]} with public keys only');
  }
  return out;
}

/** Retired key-encryption keys kept for unwrapping older assets: "kek-2026-05=<base64url>,kek-2026-08=<base64url>". */
function parseRetiredKeks(raw: string | undefined): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const pair of (raw ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const [id, value] = pair.split("=");
    if (!id || !value || !ID_RE.test(id)) throw new ConfigError("AEGIS_KEK_RETIRED entries must look like kek-id=<base64url 32 bytes>");
    out.set(id, decode32(`AEGIS_KEK_RETIRED (${id})`, value));
  }
  return out;
}

const deriveRateLimitKey = (pseudonymKey: Buffer): Buffer => hmacSha256(pseudonymKey, "aegis-rate-limit-key:v1");

export function loadConfig(env: Env = process.env): AegisConfig {
  // A production build with no AEGIS_ENV is treated as production, so a missed
  // variable fails closed instead of silently enabling development sign-in.
  const mode = (env.AEGIS_ENV ?? (env.NODE_ENV === "test" ? "test" : env.NODE_ENV === "production" ? "production" : "development")) as AegisEnv;
  if (!["development", "test", "production"].includes(mode)) throw new ConfigError(`AEGIS_ENV must be development, test, or production`);
  const appOrigin = env.AEGIS_APP_ORIGIN ?? "http://localhost:3000";
  const migrationsDir = env.AEGIS_MIGRATIONS_DIR ?? `${process.cwd()}/db/migrations`;
  const sessionTtlSeconds = intIn(env, "AEGIS_SESSION_TTL_SECONDS", 8 * 3600, 15 * 60, 24 * 3600);
  const sessionIdleSeconds = intIn(env, "AEGIS_SESSION_IDLE_SECONDS", Math.min(30 * 60, sessionTtlSeconds), 5 * 60, sessionTtlSeconds);
  const riskEventRetentionDays = intIn(env, "AEGIS_RISK_EVENT_RETENTION_DAYS", 30, 1, 3650);
  const maintenance = intIn(env, "AEGIS_MAINTENANCE_INTERVAL_SECONDS", mode === "test" ? 0 : 3600, 0, 7 * 86400);
  const gates: ActivationGates = { honeyAssets: gate(env, "AEGIS_HONEY_ASSETS", mode), clientSignals: gate(env, "AEGIS_CLIENT_SIGNALS", mode) };
  const riskModeRaw = env.AEGIS_RISK_MODE;
  if (riskModeRaw !== undefined && riskModeRaw !== "enforce" && riskModeRaw !== "observe") throw new ConfigError('AEGIS_RISK_MODE must be "enforce" or "observe"');

  if (mode === "production") {
    if (!/^https:\/\/[^/]+$/.test(appOrigin)) throw new ConfigError("AEGIS_APP_ORIGIN must be an https origin with no path in production");
    if (!env.AEGIS_DATABASE_URL) throw new ConfigError("AEGIS_DATABASE_URL is required in production");
    if (env.AEGIS_DEV_LOGIN && env.AEGIS_DEV_LOGIN !== "0") throw new ConfigError("AEGIS_DEV_LOGIN must not be enabled in production");
    const blobDir = env.AEGIS_BLOB_DIR ?? "";
    if (!isAbsolute(blobDir) || blobDir === "/tmp" || blobDir.startsWith("/tmp/")) {
      throw new ConfigError("AEGIS_BLOB_DIR is required in production: an absolute path on a persistent, private, encrypted volume (not /tmp)");
    }
    const sym = Object.fromEntries(Object.entries(SYMMETRIC).map(([k, name]) => [k, key32(env, name)])) as Record<keyof typeof SYMMETRIC, Buffer>;
    const kekId = env.AEGIS_KEK_ID ?? "";
    if (!ID_RE.test(kekId)) throw new ConfigError("AEGIS_KEK_ID is required in production (lowercase id, e.g. kek-2026-11)");
    const kek = key32(env, "AEGIS_KEK");
    const retired = parseRetiredKeks(env.AEGIS_KEK_RETIRED);
    if (retired.has(kekId)) throw new ConfigError("AEGIS_KEK_RETIRED must not contain the active AEGIS_KEK_ID");
    const all = [...Object.values(sym), kek, ...retired.values()].map((b) => b.toString("hex"));
    if (new Set(all).size !== all.length) throw new ConfigError("every Aegis key must be distinct; reuse across purposes is refused");
    if (!env.AEGIS_SIGNING_JWK) throw new ConfigError("AEGIS_SIGNING_JWK is required in production (Ed25519 private JWK, base64url)");
    const signingKeyId = env.AEGIS_SIGNING_KEY_ID ?? "sig-1";
    if (!ID_RE.test(signingKeyId)) throw new ConfigError("AEGIS_SIGNING_KEY_ID must be a lowercase id");
    let signing: SigningKeyPair;
    try {
      signing = signingKeyFromJwk(signingKeyId, env.AEGIS_SIGNING_JWK);
    } catch {
      throw new ConfigError("AEGIS_SIGNING_JWK must be a base64url Ed25519 private JWK");
    }
    const verificationKeys = parseVerifyJwks(env.AEGIS_SIGNING_VERIFY_JWKS);
    if (verificationKeys.has(signingKeyId)) throw new ConfigError("AEGIS_SIGNING_VERIFY_JWKS must not repeat the active AEGIS_SIGNING_KEY_ID");
    verificationKeys.set(signingKeyId, signing.publicKey);
    if (riskModeRaw === undefined) {
      throw new ConfigError('AEGIS_RISK_MODE is required in production: "observe" for the pilot (log, never pause) or "enforce"');
    }
    const oidc = parseOidc(env, appOrigin, mode);
    return {
      env: mode,
      appOrigin,
      databaseUrl: env.AEGIS_DATABASE_URL,
      dataDir: null,
      blobDir,
      migrationsDir,
      devLogin: false,
      oidc,
      sessionTtlSeconds,
      sessionIdleSeconds,
      riskMode: riskModeRaw,
      gates,
      riskEventRetentionDays,
      maintenanceIntervalSeconds: maintenance || null,
      ephemeralKeys: false,
      keys: {
        ...sym,
        rateLimit: deriveRateLimitKey(sym.pseudonym),
        keks: new Map([...retired, [kekId, kek]]),
        activeKekId: kekId,
        signing,
        verificationKeys,
      },
    };
  }

  const pseudonymKey = randomKey();
  const signing = generateSigningKeyPair("sig-dev");
  const dataDir = mode === "test" ? null : (env.AEGIS_DATA_DIR ?? `${process.cwd()}/.aegis-data`);
  return {
    env: mode,
    appOrigin,
    databaseUrl: env.AEGIS_DATABASE_URL ?? null,
    dataDir,
    blobDir: env.AEGIS_BLOB_DIR ?? null,
    migrationsDir,
    devLogin: env.AEGIS_DEV_LOGIN !== "0",
    oidc: parseOidc(env, appOrigin, mode),
    sessionTtlSeconds,
    sessionIdleSeconds,
    riskMode: riskModeRaw ?? "enforce",
    gates,
    riskEventRetentionDays,
    maintenanceIntervalSeconds: maintenance || null,
    ephemeralKeys: true,
    keys: {
      capability: randomKey(),
      trace: randomKey(),
      pseudonym: pseudonymKey,
      session: randomKey(),
      rateLimit: deriveRateLimitKey(pseudonymKey),
      keks: new Map([["kek-dev", randomKey()]]),
      activeKekId: "kek-dev",
      signing,
      verificationKeys: new Map([[signing.keyId, signing.publicKey]]),
    },
  };
}
