import { authRank, maxDensity, type AuthLevel, type Classification, type RiskState } from "./classification";
import { authorize, entitlementFor, type Grant, type Role, type Subject } from "./policy";
import { assessRisk, CLIENT_SIGNALS, RESPONSES, type ClientSignal, type ResponseAction, type RiskAssessment } from "./risk";
import { issueCapability, sessionBinding, verifyCapability } from "./capability";
import { issueTraceToken, pseudonym, verifyTraceToken } from "./trace";
import { epochFor, layoutFor, rotationSecondsFor, watermarkLines } from "./watermark";
import { signCheckpoint, verifyChain, type AuditEvent, type AuditEventInput, type ChainVerification, type Checkpoint } from "./audit";
import { assetAad, openObject, sealObject, type KeyWrapper } from "./envelope";
import { blobKeyFor, type BlobStore } from "./blobstore";
import { dHash, derivePreview, hamming, inspectUpload } from "./image";
import { canonicalJson, randomId, sha256Hex, signBytes, verifyBytes } from "./crypto";
import { newLoginSecrets, OidcError, type OidcClient, type VerifiedIdentity } from "./oidc";
import { LOGIN_TTL_SECONDS } from "./session";
import type { AegisConfig } from "./config";
import {
  OPEN_INCIDENT_STATUSES,
  type AegisStore,
  type AssetRecord,
  type AuthMethod,
  type CheckpointSigner,
  type IncidentRecord,
  type IncidentStatus,
  type ReceiptRecord,
  type SessionRecord,
  type UserRecord,
} from "./store";

// The customer journey, end to end:
//   requestView -> policy -> risk -> single-use capability (+ watermark spec)
//   serveMedia  -> verify capability -> consume once -> re-run policy -> decrypt
//               -> derive watermarked preview -> sign receipt -> audit
// Every branch, including every refusal, writes to the audit chain.

export const PERCEPTUAL_MATCH_MAX_DISTANCE = 10;

/** last_seen_at is written at most this often, so an active person costs one write a minute, not one per request. */
const TOUCH_EVERY_MS = 60_000;
const CASE_EVIDENCE_LIMIT = 200;
const NOTE_MIN = 10;
const NOTE_MAX = 2000;

export interface NetworkSignals {
  newDevice: boolean;
  impossibleTravel: boolean;
  badAsnReputation: boolean;
}

export interface ServiceDeps {
  config: AegisConfig;
  store: AegisStore;
  blobs: BlobStore;
  wrapper: KeyWrapper;
  /** Present when an OIDC identity provider is configured. */
  oidc?: OidcClient | null;
  now?: () => number;
  /** Integration point for IdP / edge risk feeds. Defaults to "no signal". */
  networkSignals?: (session: SessionRecord) => Promise<NetworkSignals>;
}

export type Refusal = { ok: false; httpStatus: 400 | 401 | 403 | 404 | 409 | 422 | 503; reasons: string[] };

export type ViewRequestResult =
  | {
      ok: true;
      status: "permit";
      viewId: string;
      capability: string;
      mediaPath: string;
      expiresAt: string;
      displayExpiresAt: string;
      title: string;
      altText: string;
      classification: Classification;
      riskState: RiskState;
      watermark: { density: string; rotationSeconds: number; seed: string; lines: [string, string] };
    }
  | { ok: false; status: "step_up"; httpStatus: 401; requiredAuth: AuthLevel; reasons: string[] }
  | (Refusal & { status: "deny" });

export type MediaResult = { ok: true; bytes: Buffer; contentType: string; receiptId: string; width: number; height: number } | Refusal;

type ActiveSession = { session: SessionRecord; user: UserRecord };

// ---- human-reviewed cases ----

export const CASE_ACTIONS = ["claim", "close_no_action", "request_confirmation", "confirm", "reject_confirmation", "reopen"] as const;
export type CaseAction = (typeof CASE_ACTIONS)[number];

/**
 * Every move a case can make, and who may make it. Nothing here runs
 * automatically. Confirming a case needs two people: the one who proposed the
 * finding cannot co-sign it, and nobody can act on a case about themselves.
 */
const CASE_RULES: Readonly<Record<CaseAction, { from: readonly IncidentStatus[]; to: IncidentStatus; roles: readonly Role[]; noteRequired: boolean }>> = {
  claim: { from: ["needs_human_review", "investigating"], to: "investigating", roles: ["investigator"], noteRequired: false },
  close_no_action: { from: ["investigating"], to: "closed_no_action", roles: ["investigator"], noteRequired: true },
  request_confirmation: { from: ["investigating"], to: "confirmation_requested", roles: ["investigator"], noteRequired: true },
  confirm: { from: ["confirmation_requested"], to: "closed_confirmed", roles: ["investigator", "tenant_admin"], noteRequired: true },
  reject_confirmation: { from: ["confirmation_requested"], to: "investigating", roles: ["investigator", "tenant_admin"], noteRequired: true },
  reopen: { from: ["closed_no_action", "closed_confirmed"], to: "investigating", roles: ["investigator"], noteRequired: true },
};

const sec = (ms: number) => Math.floor(ms / 1000);
const iso = (ms: number) => new Date(ms).toISOString();
const sameRoles = (a: readonly Role[], b: readonly Role[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);

export class AegisService {
  private readonly now: () => number;
  private readonly networkSignals: (s: SessionRecord) => Promise<NetworkSignals>;
  private readonly signer: CheckpointSigner;

  constructor(private readonly deps: ServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.networkSignals = deps.networkSignals ?? (async () => ({ newDevice: false, impossibleTravel: false, badAsnReputation: false }));
    this.signer = (seq, hash, ts) => signCheckpoint(this.keys.signing, seq, hash, ts);
  }

  get store(): AegisStore {
    return this.deps.store;
  }

  private get keys() {
    return this.deps.config.keys;
  }

  private get riskEnforced(): boolean {
    return this.deps.config.riskMode === "enforce";
  }

  private readonly keyFor = (keyId: string) => this.keys.verificationKeys.get(keyId) ?? null;

  // ---------------------------------------------------------------- audit

  async audit(input: AuditEventInput) {
    return this.deps.store.appendAudit(input, this.now(), this.signer);
  }

  /** Signs a checkpoint at the current head (e.g. before export or at shift change). */
  async checkpointNow(): Promise<number> {
    const head = await this.deps.store.auditHead();
    if (!head) return 0;
    await this.deps.store.insertCheckpoint(this.signer(head.seq, head.hash, head.ts));
    return head.seq;
  }

  async verifyAudit(actorSessionId: string, anchor: Checkpoint | null = null): Promise<(ChainVerification & { checkedAt: string }) | Refusal> {
    const a = await this.activeSession(actorSessionId, { touch: true });
    if ("httpStatus" in a) return a;
    if (!a.user.roles.some((r) => r === "investigator" || r === "tenant_admin")) return refuse(403, "role_required:investigator_or_tenant_admin");
    const result = verifyChain(await this.deps.store.listAudit(), await this.deps.store.listCheckpoints(), this.keyFor, { anchor });
    await this.audit({ type: "audit.verified", tenantId: a.session.tenantId, actor: a.user.userId, severity: result.ok ? "info" : "critical", data: { ...result, anchorProvided: anchor !== null } });
    return { ...result, checkedAt: iso(this.now()) };
  }

  /**
   * A signed checkpoint at the current head, to be stored outside this
   * database (write-once storage, a ticket, a second organisation). Verifying
   * against it later proves the chain was neither rebuilt nor cut short.
   */
  async exportAnchor(actorSessionId: string): Promise<{ ok: true; anchor: Checkpoint; publicKey: Record<string, unknown>; exportedAt: string } | Refusal> {
    const a = await this.activeSession(actorSessionId, { touch: true });
    if ("httpStatus" in a) return a;
    if (!a.user.roles.some((r) => r === "investigator" || r === "tenant_admin")) return refuse(403, "role_required:investigator_or_tenant_admin");
    const seq = await this.checkpointNow();
    const anchor = (await this.deps.store.listCheckpoints()).find((c) => c.seq === seq);
    const key = anchor ? this.keyFor(anchor.keyId) : null;
    if (!anchor || !key) return refuse(409, "nothing_to_anchor");
    await this.audit({ type: "audit.anchor_exported", tenantId: a.session.tenantId, actor: a.user.userId, severity: "notice", data: { seq: anchor.seq, keyId: anchor.keyId } });
    return { ok: true, anchor, publicKey: { kid: anchor.keyId, ...key.export({ format: "jwk" }) }, exportedAt: iso(this.now()) };
  }

  // ------------------------------------------------------------- sessions

  async createSession(input: { tenantId: string; userId: string; authLevel: AuthLevel; authTime?: number; method?: AuthMethod; stepUp?: AuthLevel | null }): Promise<string> {
    const now = this.now();
    const sessionId = randomId();
    const method = input.method ?? "dev";
    await this.deps.store.insertSession({
      sessionId,
      tenantId: input.tenantId,
      userId: input.userId,
      authLevel: input.authLevel,
      authMethod: method,
      authTime: input.authTime ?? now,
      createdAt: now,
      expiresAt: now + this.deps.config.sessionTtlSeconds * 1000,
    });
    await this.audit({
      type: "auth.session_created",
      tenantId: input.tenantId,
      actor: input.userId,
      severity: "info",
      subject: { sessionId },
      data: { authLevel: input.authLevel, method, ...(input.stepUp ? { stepUp: input.stepUp } : {}) },
    });
    return sessionId;
  }

  /**
   * The session behind a request, checked on every call. `touch` marks a
   * person's own action; background polls leave it off, so an unattended open
   * tab still reaches the idle timeout.
   */
  async activeSession(sessionId: string | null, opts: { touch?: boolean } = {}): Promise<ActiveSession | Refusal> {
    if (!sessionId) return refuse(401, "session_required");
    const session = await this.deps.store.getSession(sessionId);
    if (!session) return refuse(401, "session_invalid");
    if (session.revokedAt !== null) return refuse(401, "session_revoked");
    const now = this.now();
    if (session.expiresAt <= now) return refuse(401, "session_expired");
    if (session.pausedAt !== null) return refuse(401, "session_paused");
    if (now - session.lastSeenAt > this.deps.config.sessionIdleSeconds * 1000) return refuse(401, "session_idle_timeout");
    const user = await this.deps.store.getUser(session.userId);
    if (!user || user.tenantId !== session.tenantId) return refuse(401, "session_invalid");
    if (opts.touch && now - session.lastSeenAt >= TOUCH_EVERY_MS) await this.deps.store.touchSession(sessionId, now);
    return { session, user };
  }

  async revokeSession(actorSessionId: string, targetSessionId: string, reason = "requested"): Promise<{ ok: true } | Refusal> {
    const a = await this.activeSession(actorSessionId, { touch: true });
    if ("httpStatus" in a) return a;
    const target = await this.deps.store.getSession(targetSessionId);
    if (!target || target.tenantId !== a.session.tenantId) return refuse(404, "not_found");
    if (target.userId !== a.user.userId && !a.user.roles.includes("tenant_admin")) return refuse(403, "role_required:tenant_admin");
    await this.deps.store.revokeSession(targetSessionId, this.now());
    await this.audit({ type: "auth.session_revoked", tenantId: target.tenantId, actor: a.user.userId, severity: "notice", subject: { sessionId: targetSessionId }, data: { reason } });
    return { ok: true };
  }

  async revokeAsset(actorSessionId: string, assetId: string): Promise<{ ok: true } | Refusal> {
    const a = await this.activeSession(actorSessionId, { touch: true });
    if ("httpStatus" in a) return a;
    const asset = await this.deps.store.getAsset(assetId);
    if (!asset || asset.tenantId !== a.session.tenantId) return refuse(404, "not_found");
    if (asset.ownerId !== a.user.userId && !a.user.roles.includes("tenant_admin")) return refuse(403, "role_required:owner_or_tenant_admin");
    await this.deps.store.revokeAsset(assetId, this.now());
    await this.audit({ type: "asset.revoked", tenantId: asset.tenantId, actor: a.user.userId, severity: "notice", subject: { assetId } });
    return { ok: true };
  }

  // ------------------------------------------------------------- sign-in

  private requireOidc(): OidcClient {
    if (!this.deps.oidc || !this.deps.config.oidc) throw new OidcError("provider_unavailable", "no identity provider is configured");
    return this.deps.oidc;
  }

  get oidcEnabled(): boolean {
    return Boolean(this.deps.oidc && this.deps.config.oidc);
  }

  /** Makes sure the tenant the identity provider signs people into exists. */
  async ensureOidcTenant(): Promise<void> {
    const cfg = this.deps.config.oidc;
    if (!cfg) return;
    await this.deps.store.insertTenant({ tenantId: cfg.tenantId, name: cfg.tenantName, pseudonym: pseudonym(this.keys.pseudonym, "T", cfg.tenantId) });
  }

  /**
   * Starts a sign-in. The pending row holds the state, nonce, and PKCE
   * verifier; the browser gets only a sealed login id. On step-up, the
   * browser's current session (paused ones included) is replaced at the
   * callback, which is how a person clears a pause.
   */
  async beginOidcLogin(input: { stepUp: Exclude<AuthLevel, "pwd"> | null; currentSessionId: string | null }): Promise<{ loginId: string; authorizationUrl: string }> {
    const oidc = this.requireOidc();
    const now = this.now();
    let replaces: string | null = null;
    if (input.currentSessionId) {
      const s = await this.deps.store.getSession(input.currentSessionId);
      if (s && s.revokedAt === null && s.expiresAt > now) replaces = s.sessionId;
    }
    const secrets = await newLoginSecrets();
    const authorizationUrl = await oidc.authorizationUrl({ ...secrets, requestedAuth: input.stepUp, createdAt: now });
    const loginId = randomId();
    await this.deps.store.insertLogin({
      loginId,
      state: secrets.state,
      nonce: secrets.nonce,
      codeVerifier: secrets.codeVerifier,
      requestedAuth: input.stepUp,
      replacesSession: replaces,
      createdAt: now,
      expiresAt: now + LOGIN_TTL_SECONDS * 1000,
    });
    return { loginId, authorizationUrl };
  }

  /**
   * Finishes a sign-in: consumes the pending row once, verifies the response,
   * provisions or refreshes the person, and opens a session. The tenant always
   * comes from configuration, never from the token. Every failure is audited
   * with a reason and no token material.
   */
  async completeOidcLogin(loginId: string | null, callbackUrl: URL): Promise<{ ok: true; sessionId: string } | { ok: false; reason: string }> {
    const oidc = this.requireOidc();
    const cfg = this.deps.config.oidc as NonNullable<AegisConfig["oidc"]>;
    const now = this.now();
    const fail = async (reason: string, detail: string | null = null) => {
      await this.audit({ type: "auth.login_failed", tenantId: cfg.tenantId, actor: "anonymous", severity: "warning", data: { reason, ...(detail ? { detail } : {}) } });
      return { ok: false as const, reason };
    };
    if (!loginId) return fail("login_state_missing");
    const pending = await this.deps.store.consumeLogin(loginId, now);
    if (!pending) return fail("login_state_invalid");

    let identity: VerifiedIdentity;
    try {
      identity = await oidc.completeLogin(callbackUrl, pending);
    } catch (err) {
      if (err instanceof OidcError) return fail(err.reason, err.detail);
      throw err;
    }

    let user = await this.deps.store.findIdentityUser(identity.issuer, identity.subject);
    if (!user) {
      const userId = randomId();
      // Display name is the viewer pseudonym printed on this person's watermarks: no name or email is stored.
      const provisioned = await this.deps.store.provisionIdentity({
        issuer: identity.issuer,
        subject: identity.subject,
        user: { userId, tenantId: cfg.tenantId, displayName: pseudonym(this.keys.pseudonym, "V", cfg.tenantId, userId), roles: identity.roles },
        now,
      });
      user = provisioned.user;
      if (provisioned.created) {
        await this.audit({ type: "auth.identity_provisioned", tenantId: cfg.tenantId, actor: "system", severity: "notice", data: { userId: user.userId, roles: identity.roles } });
      }
    }
    if (user.tenantId !== cfg.tenantId) return fail("tenant_mismatch");
    if (!sameRoles(user.roles, identity.roles)) {
      // The identity provider is the source of truth for roles; a change applies from this sign-in on.
      await this.deps.store.setUserRoles(user.userId, identity.roles);
      await this.audit({ type: "auth.roles_changed", tenantId: cfg.tenantId, actor: "system", severity: "notice", data: { userId: user.userId, from: user.roles, to: identity.roles } });
      user = { ...user, roles: identity.roles };
    }
    await this.deps.store.touchIdentity(identity.issuer, identity.subject, now);
    if (pending.requestedAuth && authRank(identity.authLevel) < authRank(pending.requestedAuth)) {
      return fail("step_up_not_satisfied", `requested ${pending.requestedAuth}, provider asserted ${identity.authLevel}`);
    }

    const sessionId = await this.createSession({ tenantId: cfg.tenantId, userId: user.userId, authLevel: identity.authLevel, authTime: identity.authTime, method: "oidc", stepUp: pending.requestedAuth });
    if (pending.replacesSession && (await this.deps.store.revokeSession(pending.replacesSession, now))) {
      const old = await this.deps.store.getSession(pending.replacesSession);
      await this.audit({ type: "auth.session_revoked", tenantId: old?.tenantId ?? cfg.tenantId, actor: user.userId, severity: "notice", subject: { sessionId: pending.replacesSession }, data: { reason: "replaced_by_sign_in", replacedBy: sessionId } });
    }
    return { ok: true, sessionId };
  }

  // --------------------------------------------------------------- assets

  async registerAsset(input: {
    tenantId: string;
    ownerId: string;
    title: string;
    altText: string;
    classification: Classification;
    compartment: string | null;
    honey: boolean;
    bytes: Buffer;
  }): Promise<string> {
    const meta = await inspectUpload(input.bytes);
    const assetId = randomId();
    const blobKey = blobKeyFor(input.tenantId, assetId);
    const { sealed, keyId } = await sealObject(this.deps.wrapper, input.bytes, assetAad(input.tenantId, assetId));
    await this.deps.blobs.put(blobKey, sealed);
    const record: AssetRecord & { kekId: string } = {
      assetId,
      tenantId: input.tenantId,
      ownerId: input.ownerId,
      title: input.title,
      altText: input.altText,
      classification: input.classification,
      compartment: input.compartment,
      honey: input.honey,
      revoked: false,
      blobKey,
      contentType: meta.contentType,
      width: meta.width,
      height: meta.height,
      originalDhash: await dHash(input.bytes),
      kekId: keyId,
    };
    await this.deps.store.insertAsset(record);
    await this.audit({
      type: "asset.registered",
      tenantId: input.tenantId,
      actor: input.ownerId,
      severity: "info",
      subject: { assetId },
      // The honey flag is recorded for investigators; it is never shown in the catalogue.
      data: { classification: input.classification, compartment: input.compartment, honey: input.honey, width: meta.width, height: meta.height, kekId: keyId },
    });
    return assetId;
  }

  /** Upload through the API: the uploader owns the asset; only investigators may plant honey assets, and only once that gate is on. */
  async uploadAsset(
    actorSessionId: string,
    input: { title: string; altText: string; classification: Classification; compartment: string | null; honey: boolean; bytes: Buffer },
  ): Promise<{ ok: true; assetId: string } | Refusal> {
    const a = await this.activeSession(actorSessionId, { touch: true });
    if ("httpStatus" in a) return a;
    if (input.honey && !this.deps.config.gates.honeyAssets) return refuse(403, "honey_assets_disabled");
    if (input.honey && !a.user.roles.includes("investigator")) return refuse(403, "role_required:investigator");
    const assetId = await this.registerAsset({ ...input, tenantId: a.session.tenantId, ownerId: a.user.userId });
    return { ok: true, assetId };
  }

  async createGrant(grant: Omit<Grant, "grantId" | "revoked">, createdBy: string): Promise<string> {
    const grantId = randomId();
    await this.deps.store.insertGrant({ ...grant, grantId, revoked: false, createdBy });
    await this.audit({
      type: "grant.created",
      tenantId: grant.tenantId,
      actor: createdBy,
      severity: "notice",
      subject: { grantId, ...(grant.assetId ? { assetId: grant.assetId } : {}) },
      data: { subjectUserId: grant.subjectUserId, subjectRole: grant.subjectRole, compartment: grant.compartment, actions: [...grant.actions], purpose: grant.purpose, expiresAt: grant.expiresAt },
    });
    return grantId;
  }

  /**
   * The workspace lists only assets the person is entitled to. Titles of
   * everything else in the tenant stay hidden, consistent with the policy's
   * rule that a refusal never confirms an asset exists. The honey flag is
   * never included.
   */
  async listCatalogue(sessionId: string) {
    const a = await this.activeSession(sessionId, { touch: true });
    if ("httpStatus" in a) return a;
    const subject = this.subject(a);
    const grants = await this.deps.store.listActiveGrants(a.session.tenantId);
    const now = sec(this.now());
    const assets = (await this.deps.store.listAssetRecords(a.session.tenantId))
      .filter((asset) => entitlementFor(subject, "view", asset, grants, now) !== null)
      .map((asset) => ({ assetId: asset.assetId, title: asset.title, classification: asset.classification }));
    return { ok: true as const, user: a.user, session: a.session, assets };
  }

  // ----------------------------------------------------------------- risk

  private async assess(session: SessionRecord): Promise<RiskAssessment> {
    const now = this.now();
    const { counts, distinctAssetsLast5m } = await this.deps.store.riskCounts(session.sessionId, now);
    const net = await this.networkSignals(session);
    const clientSignalsLast15m: Partial<Record<ClientSignal, number>> = {};
    for (const k of CLIENT_SIGNALS) clientSignalsLast15m[k] = counts[k]?.last15m ?? 0;
    const assessment = assessRisk({
      ...net,
      sessionAgeSeconds: (now - session.createdAt) / 1000,
      failedAuthzLast15m: (counts.authz_denied?.last15m ?? 0) + (counts.capability_rejected?.last15m ?? 0),
      viewRequestsLastMinute: counts.view_request?.last1m ?? 0,
      distinctAssetsLast5m,
      clientSignalsLast15m,
    });
    const changed = assessment.state !== session.lastRiskState;
    if (changed) {
      await this.deps.store.setSessionRisk(session.sessionId, assessment.state);
      await this.audit({
        type: "risk.state_changed",
        tenantId: session.tenantId,
        actor: "system",
        severity: assessment.state === "CRITICAL" ? "critical" : assessment.state === "HIGH" ? "warning" : "notice",
        subject: { sessionId: session.sessionId },
        data: { from: session.lastRiskState, to: assessment.state, score: assessment.score, contributions: assessment.contributions, enforced: this.riskEnforced },
      });
    }
    if (assessment.state === "CRITICAL") {
      if (this.riskEnforced && session.pausedAt === null) {
        // Automatic, reversible containment: pause the session and void its views.
        // Judging the person is left to a human; the case starts in needs_human_review.
        await this.deps.store.pauseSession(session.sessionId, now);
        await this.audit({ type: "auth.session_paused", tenantId: session.tenantId, actor: "system", severity: "critical", subject: { sessionId: session.sessionId }, data: { score: assessment.score } });
        await this.openIncident({ tenantId: session.tenantId, kind: "critical_risk", sessionId: session.sessionId, viewId: null, assetId: null, summary: `Session paused at risk score ${assessment.score}; review the contributing signals before any action.` });
      } else if (!this.riskEnforced && changed) {
        // Observe-only rollout: record exactly what enforcement would have done, and do none of it.
        await this.audit({ type: "risk.response_suppressed", tenantId: session.tenantId, actor: "system", severity: "warning", subject: { sessionId: session.sessionId }, data: { mode: "observe", score: assessment.score, suppressed: [...RESPONSES.CRITICAL] } });
        await this.openIncident({ tenantId: session.tenantId, kind: "critical_risk", sessionId: session.sessionId, viewId: null, assetId: null, summary: `Observe-only mode: the session reached risk score ${assessment.score} and would have been paused. Nothing was paused; review the signals to calibrate.` });
      }
    }
    return assessment;
  }

  async recordClientSignal(sessionId: string, viewId: string, kind: string): Promise<{ ok: true; riskState: RiskState; score: number; actions: readonly ResponseAction[] } | Refusal> {
    if (!this.deps.config.gates.clientSignals) return refuse(404, "client_signals_disabled");
    if (!(CLIENT_SIGNALS as readonly string[]).includes(kind)) return refuse(422, "unknown_signal");
    const a = await this.activeSession(sessionId);
    if ("httpStatus" in a) return a;
    const view = await this.deps.store.getView(viewId);
    if (!view || view.sessionId !== sessionId) return refuse(404, "not_found");
    await this.deps.store.addRiskEvent(sessionId, kind, this.now(), view.assetId);
    await this.audit({ type: "risk.signal_recorded", tenantId: a.session.tenantId, actor: a.user.userId, severity: "info", subject: { sessionId, viewId }, data: { kind, source: "client_untrusted" } });
    const assessment = await this.assess((await this.deps.store.getSession(sessionId)) as SessionRecord);
    const actions = this.riskEnforced ? RESPONSES[assessment.state] : RESPONSES[assessment.state].filter((x) => x !== "pause_session" && x !== "revoke_capabilities");
    return { ok: true, riskState: assessment.state, score: assessment.score, actions };
  }

  private async openIncident(i: { tenantId: string; kind: "honey_access" | "critical_risk" | "leak_report"; sessionId: string | null; viewId: string | null; assetId: string | null; summary: string }) {
    const incidentId = randomId();
    await this.deps.store.insertIncident({ incidentId, ...i }, this.now());
    await this.audit({ type: "incident.opened", tenantId: i.tenantId, actor: "system", severity: i.kind === "leak_report" ? "warning" : "critical", subject: { incidentId, ...(i.viewId ? { viewId: i.viewId } : {}), ...(i.sessionId ? { sessionId: i.sessionId } : {}) }, data: { kind: i.kind, status: "needs_human_review" } });
    return incidentId;
  }

  // ---------------------------------------------------------------- views

  private subject(a: ActiveSession): Subject {
    return { userId: a.user.userId, tenantId: a.session.tenantId, roles: a.user.roles, authLevel: a.session.authLevel, authTime: sec(a.session.authTime) };
  }

  private watermarkFor(a: { tenantPseudonym: string; viewerPseudonym: string; sessionId: string; traceToken: string; classification: Classification; issuedAt: number }) {
    return watermarkLines({
      classification: a.classification,
      tenantPseudonym: a.tenantPseudonym,
      viewerPseudonym: a.viewerPseudonym,
      sessionFragment: pseudonym(this.keys.pseudonym, "S", a.sessionId),
      traceToken: a.traceToken,
      issuedAt: iso(a.issuedAt),
    });
  }

  async requestView(sessionId: string | null, assetId: string, purpose: string | null): Promise<ViewRequestResult> {
    const now = this.now();
    const a = await this.activeSession(sessionId, { touch: true });
    if ("httpStatus" in a) return { ...a, status: "deny" };
    const sid = a.session.sessionId;
    const tenantId = a.session.tenantId;

    const asset = await this.deps.store.getAsset(assetId);
    if (!asset || asset.tenantId !== tenantId) {
      // Same answer for "missing" and "other tenant's", so ids cannot be probed.
      await this.deps.store.addRiskEvent(sid, "authz_denied", now, null);
      await this.audit({ type: "authz.deny", tenantId, actor: a.user.userId, severity: "warning", subject: { sessionId: sid }, data: { reasons: [asset ? "tenant_isolation" : "not_found"], requestedAssetId: assetId } });
      return { ok: false, status: "deny", httpStatus: 404, reasons: ["not_found"] };
    }

    await this.deps.store.addRiskEvent(sid, "view_request", now, assetId);
    const risk = await this.assess(a.session);
    if (risk.state === "CRITICAL" && this.riskEnforced) return { ok: false, status: "deny", httpStatus: 401, reasons: ["session_paused"] };

    const grants = await this.deps.store.listActiveGrants(tenantId);
    const decision = authorize(this.subject(a), "view", asset, grants, { now: sec(now), riskState: risk.state, purpose, riskEnforced: this.riskEnforced });

    if (decision.effect === "deny") {
      await this.deps.store.addRiskEvent(sid, "authz_denied", now, assetId);
      await this.audit({ type: "authz.deny", tenantId, actor: a.user.userId, severity: "warning", subject: { assetId, sessionId: sid }, data: { reasons: decision.reasons, riskState: risk.state, policyVersion: decision.policyVersion } });
      return { ok: false, status: "deny", httpStatus: 403, reasons: decision.reasons };
    }
    if (decision.effect === "step_up") {
      await this.audit({ type: "auth.step_up_required", tenantId, actor: a.user.userId, severity: "notice", subject: { assetId, sessionId: sid }, data: { reasons: decision.reasons, requiredAuth: decision.requiredAuth } });
      return { ok: false, status: "step_up", httpStatus: 401, requiredAuth: decision.requiredAuth, reasons: decision.reasons };
    }

    const o = decision.obligations;
    const viewId = randomId();
    const capabilityId = randomId();
    const traceToken = issueTraceToken(this.keys.trace);
    const viewerPseudonym = pseudonym(this.keys.pseudonym, "V", tenantId, a.user.userId);
    const tenantPseudonym = (await this.deps.store.tenantPseudonym(tenantId)) ?? pseudonym(this.keys.pseudonym, "T", tenantId);
    const expiresAt = now + o.capabilityTtlSeconds * 1000;
    const displayExpiresAt = now + o.displayTtlSeconds * 1000;
    const mediaPath = `/api/media/${viewId}`;

    await this.deps.store.insertView({
      viewId,
      tenantId,
      assetId,
      sessionId: sid,
      userId: a.user.userId,
      viewerPseudonym,
      traceToken,
      capabilityId,
      capabilityExpiresAt: expiresAt,
      displayExpiresAt,
      watermarkDensity: o.watermark,
      rotationSeconds: o.rotationSeconds,
      maxWidth: o.maxWidth,
      riskState: risk.state,
      riskEnforced: this.riskEnforced,
      policyVersion: decision.policyVersion,
      decisionReasons: decision.reasons,
      purpose: purpose?.trim() || null,
      createdAt: now,
    });

    const capability = issueCapability(this.keys.capability, {
      v: 1,
      cid: capabilityId,
      vid: viewId,
      aid: assetId,
      tid: tenantId,
      sb: sessionBinding(this.keys.capability, sid),
      path: mediaPath,
      iat: sec(now),
      exp: sec(expiresAt),
    });

    await this.audit({
      type: "view.capability_issued",
      tenantId,
      actor: a.user.userId,
      severity: "info",
      subject: { assetId, viewId, sessionId: sid },
      data: { traceToken, classification: asset.classification, reasons: decision.reasons, obligations: { ...o }, riskScore: risk.score, riskEnforced: this.riskEnforced, policyVersion: decision.policyVersion },
    });

    if (o.alert === "honey_access") {
      // The viewer sees an ordinary permit; the alert goes to investigators only.
      await this.audit({ type: "honey.accessed", tenantId, actor: a.user.userId, severity: "critical", subject: { assetId, viewId, sessionId: sid }, data: { traceToken } });
      await this.openIncident({ tenantId, kind: "honey_access", sessionId: sid, viewId, assetId, summary: "Canary asset opened. Preserve evidence and review context before contacting anyone." });
    }

    return {
      ok: true,
      status: "permit",
      viewId,
      capability,
      mediaPath,
      expiresAt: iso(expiresAt),
      displayExpiresAt: iso(displayExpiresAt),
      title: asset.title,
      altText: asset.altText,
      classification: asset.classification,
      riskState: risk.state,
      watermark: {
        density: o.watermark,
        rotationSeconds: o.rotationSeconds,
        seed: traceToken,
        lines: this.watermarkFor({ tenantPseudonym, viewerPseudonym, sessionId: sid, traceToken, classification: asset.classification, issuedAt: now }),
      },
    };
  }

  async serveMedia(sessionId: string | null, viewId: string, capabilityToken: string | null): Promise<MediaResult> {
    const now = this.now();
    const a = await this.activeSession(sessionId, { touch: true });
    if ("httpStatus" in a) return a;
    const sid = a.session.sessionId;

    const reject = async (httpStatus: 401 | 403 | 404, reason: string) => {
      await this.deps.store.addRiskEvent(sid, "capability_rejected", now, null);
      await this.audit({ type: "view.capability_rejected", tenantId: a.session.tenantId, actor: a.user.userId, severity: "warning", subject: { viewId, sessionId: sid }, data: { reason } });
      return refuse(httpStatus, reason);
    };

    const check = verifyCapability(this.keys.capability, capabilityToken, { now: sec(now), path: `/api/media/${viewId}`, sessionId: sid });
    if (!check.ok) return reject(403, `capability_${check.reason}`);
    if (check.claims.vid !== viewId || check.claims.tid !== a.session.tenantId) return reject(403, "capability_wrong_view");

    const view = await this.deps.store.consumeCapability(viewId, check.claims.cid, sid, now);
    if (!view) return reject(403, "capability_replayed_revoked_or_expired");
    if (now >= view.displayExpiresAt) return reject(403, "view_expired");

    // Zero trust at delivery: policy is evaluated again, with the risk as it is now.
    const asset = await this.deps.store.getAsset(view.assetId);
    if (!asset) return reject(404, "not_found");
    const risk = await this.assess((await this.deps.store.getSession(sid)) as SessionRecord);
    const decision = authorize(this.subject(a), "view", asset, await this.deps.store.listActiveGrants(asset.tenantId), {
      now: sec(now),
      riskState: risk.state,
      purpose: view.purpose,
      riskEnforced: this.riskEnforced,
    });
    if (decision.effect !== "permit") return reject(403, `policy_changed:${decision.reasons.join(",")}`);

    // Obligations only tighten between issue and delivery.
    const density = maxDensity(view.watermarkDensity, decision.obligations.watermark);
    const maxWidth = Math.min(view.maxWidth, decision.obligations.maxWidth);
    const rotation = rotationSecondsFor(density);

    const original = await openObject(this.deps.wrapper, await this.deps.blobs.get(asset.blobKey), assetAad(asset.tenantId, asset.assetId));
    const tenantPseudonym = (await this.deps.store.tenantPseudonym(asset.tenantId)) ?? "T-UNKNOWN";
    const lines = this.watermarkFor({ tenantPseudonym, viewerPseudonym: view.viewerPseudonym, sessionId: sid, traceToken: view.traceToken, classification: asset.classification, issuedAt: view.createdAt });
    let derived;
    try {
      derived = await derivePreview(original, { maxWidth, density, lines, layout: layoutFor(view.traceToken, epochFor(now, rotation), density) });
    } finally {
      original.fill(0);
    }
    await this.deps.store.setDerivativeHash(viewId, derived.dhash);

    const receiptId = randomId();
    const payload = {
      v: 1,
      receiptId,
      viewId,
      assetId: asset.assetId,
      tenantPseudonym,
      viewerPseudonym: view.viewerPseudonym,
      traceToken: view.traceToken,
      classification: asset.classification,
      issuedAt: iso(view.createdAt),
      servedAt: iso(now),
      displayExpiresAt: iso(view.displayExpiresAt),
      derivativeDhash: derived.dhash,
      width: derived.width,
      height: derived.height,
      watermark: density,
      policyVersion: decision.policyVersion,
      decisionReasons: view.decisionReasons,
    };
    const receipt: ReceiptRecord = {
      receiptId,
      viewId,
      payload,
      keyId: this.keys.signing.keyId,
      signature: signBytes(this.keys.signing.privateKey, Buffer.from(canonicalJson(payload))),
    };
    await this.deps.store.insertReceipt(receipt);
    await this.audit({
      type: "view.started",
      tenantId: asset.tenantId,
      actor: a.user.userId,
      severity: "info",
      subject: { assetId: asset.assetId, viewId, sessionId: sid, receiptId },
      data: { traceToken: view.traceToken, derivativeDhash: derived.dhash, width: derived.width, watermark: density },
    });
    return { ok: true, bytes: derived.bytes, contentType: derived.contentType, receiptId, width: derived.width, height: derived.height };
  }

  /** Verifies with the key the receipt names, so receipts signed before a key rotation still verify. */
  verifyReceipt(receipt: ReceiptRecord): boolean {
    const key = this.keyFor(receipt.keyId);
    return key !== null && verifyBytes(key, Buffer.from(canonicalJson(receipt.payload)), receipt.signature);
  }

  async viewStatus(sessionId: string | null, viewId: string): Promise<{ ok: true; active: boolean; reason: string | null } | Refusal> {
    const a = await this.activeSession(sessionId);
    if ("httpStatus" in a) return { ok: true, active: false, reason: a.reasons[0] ?? "session_invalid" };
    const view = await this.deps.store.getView(viewId);
    if (!view || view.sessionId !== a.session.sessionId) return refuse(404, "not_found");
    if (view.revokedAt !== null) return { ok: true, active: false, reason: "view_revoked" };
    if (this.now() >= view.displayExpiresAt) return { ok: true, active: false, reason: "view_expired" };
    const asset = await this.deps.store.getAsset(view.assetId);
    if (!asset || asset.revoked) return { ok: true, active: false, reason: "asset_revoked" };
    return { ok: true, active: true, reason: null };
  }

  // ---------------------------------------------------------- leak intake

  async leakIntake(
    investigatorSessionId: string | null,
    input: { image: Buffer | null; traceToken: string | null },
  ): Promise<
    | {
        ok: true;
        confidence: "confirmed_cryptographic_trace" | "likely_perceptual_match" | "inconclusive";
        incidentId: string;
        trace: Record<string, unknown>;
        perceptual: Record<string, unknown>;
        notes: string[];
      }
    | Refusal
  > {
    const a = await this.activeSession(investigatorSessionId, { touch: true });
    if ("httpStatus" in a) return a;
    if (!a.user.roles.includes("investigator")) return refuse(403, "role_required:investigator");
    const tenantId = a.session.tenantId;
    const notes: string[] = [];

    let trace: Record<string, unknown> = { status: "not_provided" };
    let tracedAssetId: string | null = null;
    if (input.traceToken) {
      const t = verifyTraceToken(this.keys.trace, input.traceToken);
      if (!t.valid) {
        trace = { status: "invalid_token", reason: t.reason };
      } else {
        const view = await this.deps.store.findViewByTrace(tenantId, t.token);
        if (!view) {
          trace = { status: "unknown_token", token: t.token };
        } else {
          const receipt = await this.deps.store.getReceiptForView(view.viewId);
          const receiptValid = receipt !== null && this.verifyReceipt(receipt);
          tracedAssetId = view.assetId;
          trace = {
            status: receiptValid ? "confirmed" : "issued_not_served",
            token: t.token,
            viewId: view.viewId,
            assetId: view.assetId,
            viewerPseudonym: view.viewerPseudonym,
            resolvedUserId: view.userId,
            issuedAt: iso(view.createdAt),
            receiptId: receipt?.receiptId ?? null,
            receiptSignatureValid: receiptValid,
          };
          // Resolving a pseudonym to a person is itself an audited act.
          await this.audit({ type: "leak.trace_resolved", tenantId, actor: a.user.userId, severity: "warning", subject: { viewId: view.viewId, assetId: view.assetId }, data: { token: t.token, receiptValid } });
        }
      }
    }

    let perceptual: Record<string, unknown> = { status: "not_provided" };
    let perceptualAssetId: string | null = null;
    if (input.image) {
      await inspectUpload(input.image);
      const h = await dHash(input.image);
      const idx = await this.deps.store.perceptualIndex(tenantId);
      const scored = [
        ...idx.assets.map((x) => ({ kind: "original", assetId: x.assetId, viewId: null as string | null, distance: hamming(h, x.dhash) })),
        ...idx.views.map((x) => ({ kind: "derivative", assetId: x.assetId, viewId: x.viewId as string | null, distance: hamming(h, x.dhash) })),
      ].sort((p, q) => p.distance - q.distance);
      const best = scored[0];
      if (best && best.distance <= PERCEPTUAL_MATCH_MAX_DISTANCE) {
        perceptualAssetId = best.assetId;
        perceptual = {
          status: "match",
          assetId: best.assetId,
          bestDistance: best.distance,
          threshold: PERCEPTUAL_MATCH_MAX_DISTANCE,
          // Derivatives of one asset look alike; these rank candidates, they do not identify a viewer.
          candidateViews: scored.filter((s) => s.viewId && s.assetId === best.assetId && s.distance <= PERCEPTUAL_MATCH_MAX_DISTANCE).slice(0, 10).map((s) => ({ viewId: s.viewId, distance: s.distance })),
        };
        notes.push("Perceptual similarity identifies the asset, not the person. Use the trace token printed in the image to attribute a view.");
      } else {
        perceptual = { status: "no_match", bestDistance: best?.distance ?? null, threshold: PERCEPTUAL_MATCH_MAX_DISTANCE };
        notes.push("No registered image is within the match threshold. Heavy crops, rotations, and re-photographed screens often fall outside it.");
      }
    }

    let confidence: "confirmed_cryptographic_trace" | "likely_perceptual_match" | "inconclusive" = "inconclusive";
    if (trace.status === "confirmed" && (perceptual.status === "not_provided" || perceptualAssetId === tracedAssetId)) {
      confidence = "confirmed_cryptographic_trace";
    } else if (trace.status === "confirmed") {
      notes.push("The trace token is genuine but the submitted image does not match the traced asset. Treat as inconclusive until reviewed.");
    } else if (perceptual.status === "match") {
      confidence = "likely_perceptual_match";
    }

    const incidentId = await this.openIncident({ tenantId, kind: "leak_report", sessionId: null, viewId: (trace.viewId as string | undefined) ?? null, assetId: tracedAssetId ?? perceptualAssetId, summary: `Leak report: ${confidence}. Requires human review before any contact or action.` });
    await this.audit({ type: "leak.intake_submitted", tenantId, actor: a.user.userId, severity: "warning", subject: { incidentId }, data: { confidence, traceStatus: trace.status, perceptualStatus: perceptual.status } });
    return { ok: true, confidence, incidentId, trace, perceptual, notes };
  }

  // ---------------------------------------------------------------- cases

  private canReadCases(user: UserRecord): boolean {
    return user.roles.includes("investigator") || user.roles.includes("tenant_admin");
  }

  private viewerPseudonymOf(tenantId: string, actor: string): string | null {
    return isUuid(actor) ? pseudonym(this.keys.pseudonym, "V", tenantId, actor) : null;
  }

  /** The person a case is about, if any: the viewer of the view, or the owner of the session. */
  private async caseSubjectUserId(incident: IncidentRecord): Promise<string | null> {
    if (incident.viewId) return (await this.deps.store.getView(incident.viewId))?.userId ?? null;
    if (incident.sessionId) return (await this.deps.store.getSession(incident.sessionId))?.userId ?? null;
    return null;
  }

  /** Why `actor` may not take `action` now, or null when they may. */
  private caseBlocker(actor: UserRecord, incident: IncidentRecord, subjectUserId: string | null, action: CaseAction): Refusal | null {
    const rule = CASE_RULES[action];
    if (!rule.from.includes(incident.status)) return refuse(409, "invalid_transition");
    if (!rule.roles.some((r) => actor.roles.includes(r))) return refuse(403, `role_required:${rule.roles.join("_or_")}`);
    if (subjectUserId !== null && subjectUserId === actor.userId) return refuse(403, "conflict_of_interest");
    if ((action === "close_no_action" || action === "request_confirmation") && incident.assigneeUserId !== actor.userId) return refuse(403, "assignee_required");
    if ((action === "confirm" || action === "reject_confirmation") && incident.proposedBy === actor.userId) return refuse(403, "second_person_required");
    if (action === "claim" && incident.assigneeUserId === actor.userId) return refuse(409, "already_assigned");
    return null;
  }

  private caseView(incident: IncidentRecord, actor: UserRecord) {
    const tenant = incident.tenantId ?? "";
    return {
      incidentId: incident.incidentId,
      kind: incident.kind,
      status: incident.status,
      open: OPEN_INCIDENT_STATUSES.includes(incident.status),
      summary: incident.summary,
      version: incident.version,
      createdAt: iso(incident.createdAt),
      updatedAt: iso(incident.updatedAt),
      assignee: incident.assigneeUserId ? this.viewerPseudonymOf(tenant, incident.assigneeUserId) : null,
      assignedToMe: incident.assigneeUserId === actor.userId,
      proposedBy: incident.proposedBy ? this.viewerPseudonymOf(tenant, incident.proposedBy) : null,
    };
  }

  /** Investigators and tenant admins. Listing cases is itself recorded: case data is personal data. */
  async listCases(sessionId: string | null, opts: { openOnly?: boolean } = {}) {
    const a = await this.activeSession(sessionId, { touch: true });
    if ("httpStatus" in a) return a;
    if (!this.canReadCases(a.user)) return refuse(403, "role_required:investigator_or_tenant_admin");
    const items = await this.deps.store.listIncidents(a.session.tenantId, opts.openOnly ? OPEN_INCIDENT_STATUSES : undefined);
    await this.audit({ type: "incident.listed", tenantId: a.session.tenantId, actor: a.user.userId, severity: "info", data: { count: items.length, openOnly: opts.openOnly ?? false } });
    return { ok: true as const, cases: items.map((i) => this.caseView(i, a.user)) };
  }

  /** The evidence behind one case: related audit events, notes, the view and its signed receipt. Every read is audited. */
  async getCase(sessionId: string | null, incidentId: string) {
    const a = await this.activeSession(sessionId, { touch: true });
    if ("httpStatus" in a) return a;
    if (!this.canReadCases(a.user)) return refuse(403, "role_required:investigator_or_tenant_admin");
    const incident = await this.deps.store.getIncident(incidentId);
    if (!incident || incident.tenantId !== a.session.tenantId) return refuse(404, "not_found");
    const tenantId = a.session.tenantId;
    const [notes, events, subjectUserId, view, receipt] = await Promise.all([
      this.deps.store.listNotes(incidentId),
      this.deps.store.auditEventsFor({ tenantId, incidentId, sessionId: incident.sessionId, viewId: incident.viewId, limit: CASE_EVIDENCE_LIMIT }),
      this.caseSubjectUserId(incident),
      incident.viewId ? this.deps.store.getView(incident.viewId) : Promise.resolve(null),
      incident.viewId ? this.deps.store.getReceiptForView(incident.viewId) : Promise.resolve(null),
    ]);
    await this.audit({ type: "incident.viewed", tenantId, actor: a.user.userId, severity: "info", subject: { incidentId }, data: { events: events.length, notes: notes.length } });
    const describe = (e: AuditEvent) => ({ seq: e.seq, ts: e.ts, type: e.type, severity: e.severity, actor: e.actor, actorPseudonym: this.viewerPseudonymOf(tenantId, e.actor), subject: e.subject, data: e.data });
    return {
      ok: true as const,
      case: this.caseView(incident, a.user),
      subject: subjectUserId ? { userId: subjectUserId, pseudonym: this.viewerPseudonymOf(tenantId, subjectUserId) } : null,
      view: view
        ? { viewId: view.viewId, assetId: view.assetId, traceToken: view.traceToken, viewerPseudonym: view.viewerPseudonym, riskState: view.riskState, riskEnforced: view.riskEnforced, issuedAt: iso(view.createdAt), served: view.consumedAt !== null }
        : null,
      receipt: receipt ? { receiptId: receipt.receiptId, keyId: receipt.keyId, signatureValid: this.verifyReceipt(receipt) } : null,
      notes: notes.map((n) => ({ noteId: n.noteId, action: n.action, author: this.viewerPseudonymOf(tenantId, n.authorId), body: n.body, sha256: n.bodySha256, createdAt: iso(n.createdAt) })),
      timeline: events.map(describe),
      timelineTruncated: events.length >= CASE_EVIDENCE_LIMIT,
      actions: CASE_ACTIONS.filter((x) => this.caseBlocker(a.user, incident, subjectUserId, x) === null),
    };
  }

  /**
   * One human decision. The status change, the note, and the audit event are
   * written in one transaction, and only if the case is still at the version
   * the person was looking at.
   */
  async transitionCase(sessionId: string | null, incidentId: string, input: { action: CaseAction; note: string | null; expectedVersion: number }) {
    const a = await this.activeSession(sessionId, { touch: true });
    if ("httpStatus" in a) return a;
    if (!this.canReadCases(a.user)) return refuse(403, "role_required:investigator_or_tenant_admin");
    const incident = await this.deps.store.getIncident(incidentId);
    if (!incident || incident.tenantId !== a.session.tenantId) return refuse(404, "not_found");
    if (incident.version !== input.expectedVersion) return refuse(409, "case_changed");
    const subjectUserId = await this.caseSubjectUserId(incident);
    const blocked = this.caseBlocker(a.user, incident, subjectUserId, input.action);
    if (blocked) return blocked;

    const rule = CASE_RULES[input.action];
    const body = (input.note ?? "").trim();
    if (rule.noteRequired && body.length < NOTE_MIN) return refuse(422, "note_required");
    if (body.length > NOTE_MAX) return refuse(422, "note_too_long");

    const me = a.user.userId;
    const next = {
      claim: { assignee: me, proposedBy: null },
      close_no_action: { assignee: incident.assigneeUserId, proposedBy: null },
      request_confirmation: { assignee: incident.assigneeUserId, proposedBy: me },
      confirm: { assignee: incident.assigneeUserId, proposedBy: incident.proposedBy },
      reject_confirmation: { assignee: incident.assigneeUserId, proposedBy: null },
      reopen: { assignee: me, proposedBy: null },
    }[input.action];
    const now = this.now();
    const noteSha256 = body ? sha256Hex(body) : null;
    const updated = await this.deps.store.transitionIncident(
      { incidentId, tenantId: a.session.tenantId, expectedVersion: incident.version, status: rule.to, assigneeUserId: next.assignee, proposedBy: next.proposedBy, now },
      body ? { noteId: randomId(), incidentId, authorId: me, action: input.action, body, bodySha256: noteSha256 as string } : null,
      {
        type: "incident.transitioned",
        tenantId: a.session.tenantId,
        actor: me,
        severity: input.action === "confirm" ? "warning" : "notice",
        subject: { incidentId },
        data: { action: input.action, from: incident.status, to: rule.to, noteSha256, version: incident.version + 1 },
      },
      this.signer,
    );
    if (!updated) return refuse(409, "case_changed");
    return { ok: true as const, case: this.caseView(updated, a.user) };
  }

  // ---------------------------------------------------------- maintenance

  /**
   * Retention for operational telemetry: rate-limit windows and pending
   * sign-ins after an hour, risk events after the configured days (default 30,
   * pending privacy review) unless the session is tied to an open case.
   * Evidence is never deleted here. The run is itself audited.
   */
  async runMaintenance() {
    const now = this.now();
    const days = this.deps.config.riskEventRetentionDays;
    const result = await this.deps.store.prune({ rateLimitsBefore: now - 3_600_000, loginsBefore: now - 3_600_000, riskEventsBefore: now - days * 86_400_000 });
    await this.audit({ type: "maintenance.completed", tenantId: null, actor: "system", severity: "info", data: { ...result, riskEventRetentionDays: days } });
    return result;
  }
}

export function refuse(httpStatus: Refusal["httpStatus"], ...reasons: string[]): Refusal {
  return { ok: false, httpStatus, reasons };
}
