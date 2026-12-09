# ClearGlass Agent Office — Command City / enterprise evolution

Status: proposed target architecture; first read-only UI slice committed for review. No production authorization, deployed capacity, compliance certification or live external connectors implied. Public repository: do not commit customer data, credentials, internal live topology or real telemetry.

## 1. Product and architecture
CLEARGLASS INC. — See Through Everything. One canonical office; no replacement of the nine-step executor. Observe → Detect → Analyze → Verify → Respond → Audit → Improve. The city is an evidence-backed projection, never an authorization source.
```mermaid
flowchart TD
  U[Operator / browser] --> B[Next.js BFF and session]
  B --> A[FastAPI control plane]
  A --> O[Orchestrator / DAG]
  O --> P[Existing policy and approval gate]
  P --> E[Isolated governed executor]
  E --> T[Scoped connector broker]
  E --> L[Append-only audit + evidence]
  O --> D[(PostgreSQL)]
  D --> Q[Transactional outbox relay]
  Q --> W[Redis / Celery workers]
  W --> O
  Q --> R[Read projection and telemetry]
  R --> B
  L --> X[Independent immutable checkpoint]
  E --> M[Model gateway / tenant RAG]
```
Only current runtime components are established in existing ARCHITECTURE.md. Keep installed Next.js 16 / React 19 / Tailwind 4 / Motion rather than downgrade to requested Next 15. Add Three.js/R3F first only after dependency and accessibility review. Do not add overlapping animation/state/chart libraries by default: prefer Motion, React state, TanStack Query for new data fetching, Recharts for standard charts, D3 only for novel graph layouts, GSAP only if measured need.

## 2. Data schema (design, not migration)
Every tenant-scoped table uses tenant_id UUID NOT NULL, composite primary/foreign keys (tenant_id,id), RLS enabled and forced, tenant context bound to authenticated membership per transaction. App role must not own tables or bypass RLS. Existing SQLite runtime needs explicit migration/parity/rollback before enabling tenancy.
| Table | Fields beyond tenant/id |
|---|---|
| tenants / memberships | tenant name; user_id, role, status |
| agents / grants | department, status, version; agent_id, scope, constraints, expiry, revoked_at |
| workflows / workflow_versions | owner, status; graph JSON, digest, version |
| runs / tasks / task_edges | version_id, state, idempotency; run_id, agent_id, attempt, lease; predecessor_id, successor_id |
| approvals / approval_decisions | action_digest, expires_at, policy_version; approver_id, decision, reason, timestamp |
| execution_intents / receipts | task_id, digest, fence; provider_ref, verified_at, outcome |
| audit_events | sequence, actor, event_type, digest, prev_hash, timestamp |
| evidence / evidence_links | source_ref, retrieved_at, hash, classification, retention; decision_id, evidence_id |
| model_runs / evaluations | model/version, tokens, cost_microunits, prompt_digest; dataset_version, outcome, confidence_method |
| assets / asset_edges / telemetry | type, source, last_seen; source_id,target_id,relation; asset_id, metric, timestamp, value |
| incidents / findings | severity, source, state, owner; asset_id, CVE/ref, evidence_id, disposition |
| usage_reservations / outbox | currency, reserved/actual, state; event_type, payload, aggregate_version, published_at |
Partition high-volume events by time; per-tenant sequence and chain-head locking, checkpoint independently. Store sensitive evidence separately from redacted audit metadata; retention/deletion and legal hold policies designed together. Unique keys on tenant+idempotency, approval consumption, provider receipt where applicable.

Illustrative policy (apply to all tenant tables; not deployable as-is):
```sql
ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_tasks ON tasks
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
```
Set transaction-local context only after trusted auth, reset on pool release; test missing, forged and cross-tenant context. RLS complements resource-level authorization; never trust browser tenant header.

## 3. UX wireframes and hierarchy
Desktop: persistent rail | source/freshness/audit/halt bar | KPI grid | city map + agent inspector | operations/security/revenue links. Mobile: scrollable navigation, two-column KPI cards, stacked city and inspector, keyboard-accessible directory, approval and halt visible. Tablet: 3-column metrics and stacked inspector. Use text + status color, reduced motion, 44px controls, screen reader alternative, no mandatory WebGL.
AppShell > SourceBanner / EmergencyControl / Nav > CommandCityPage > MetricGrid / AgentCity > DistrictFilter / Scene / AgentSelector / Inspector > GovernanceLinks.
Current slice: SVG isometric buildings based on current agents/departments, click and keyboard-equivalent selection; no animated data flow, real 3D, streaming or measured model costs yet. Existing HQ and operations pages remain unchanged.

## 4. 3D and digital twin
Target: R3F Canvas with orthographic camera, instanced buildings, district layout by stable agent IDs, selective bloom and capped DPR, frustum culling/LOD, adaptive quality, paused offscreen, mobile 2D fallback. Node/edge graph from verified task dependencies and authorized asset inventory; never invent traffic. Edges have typed relation, source, observed_at, confidence method. Only animate observed events; coalesce updates to 5–10Hz, display stale/disconnected state. Selection and filtering share accessible HTML controls; no secrets in client payload. Test WebGL failure, reduced motion and low-end mobile.

## 5. Folder and service boundaries
Existing canonical packages remain. Proposed additions (not created): apps/web/src/components/twin/, apps/api/projections/, packages/model_gateway/, packages/evidence/, packages/telemetry/, packages/tenant_store/, infra/terraform/{aws,azure}, infra/k8s/, tests/{tenancy,load,e2e}. Start modular monolith; split workers, projection/telemetry ingestion and connector gateway only when operational evidence warrants. REST is authoritative; optional GraphQL read-only facade with field authorization, depth/complexity limits, persisted queries.

## 6. API contract (proposed)
Existing GET /snapshot, approval/missions routes remain; new /v1 contracts additive, no direct action endpoint that bypasses executor.
| Method | Path | Semantics |
|---|---|---|
| GET | /v1/agents, /v1/runs, /v1/incidents | tenant-scoped cursor pagination |
| GET | /v1/twin | bounded graph, cursor, as_of, source |
| GET | /v1/metrics | window, currency, provenance, completeness |
| GET | /v1/evidence/{id}, /v1/decisions/{id} | redacted evidence/trace |
| POST | /v1/workflows/validate | dry-run schema/DAG/capability validation |
| POST | /v1/runs | versioned graph, idempotency key; propose-only where required |
| POST | /v1/approvals/{id}/decision | exact digest, reason, expiry, distinct authorized reviewer |
| POST | /v1/control/halt | scoped halt, reason, durable fence |
| WS | /v1/events | authenticated scoped subscription, sequence and resume cursor |
| POST | /v1/ingest | workload identity, signed source, replay protection, quotas |
Return typed errors 401/403/409/422/429/503, correlation ID, no secret values. Reconnect via full snapshot plus monotonic events; reject gaps and stale versions. Use bounded request sizes and rate limits.

## 7. Orchestration and permission model
CEO/Strategy coordinate objectives; Research/SEO/Content/Marketing produce cited drafts; Sales/Billing/Finance propose and reconcile; Support handles scoped cases; Legal/Compliance review and escalate; Operations schedules; Security analyzes authorized assets; Product/Development propose and test isolated changes. Map these capabilities onto existing 39 agents rather than create duplicate identities. No self-grant or self-approval.
Human owner sets policy and budget; operator creates missions; separate approver authorizes high/critical payload; security responder can halt; auditor read-only; viewer sees redacted projections; service principals scoped per action and resource. Agents low-risk internal work only per existing grant; external sends, payments, publishing, deployment and contracts retain current human approval/released-ticket controls. Zero default spend. Critical two-person control target where staffing permits; otherwise block rather than fake separation.
DAG: validate acyclic graph, typed inputs, bounded fan-out/attempts/deadline; ready → leased → running → waiting approval or verifying → terminal. Retries only safe/idempotent, leases fenced, ambiguous external outcomes reconciled, no blind retries. Emergency stop durable generation checked at execution boundary, cancels queued work, in-flight external effects reconciled. Resume requires explicit human authorization.

## 8. Security and governance
OIDC/MFA, short-lived workload identities, scoped credentials via secret broker, default-deny egress, private database/queue, TLS, tenant-isolated object/vector/cache/queue keys, per-tenant quotas, no model-driven tool authority. RAG source classification, citation validation, independent check for material claims, abstention for missing evidence, evaluation dataset versioning, adversarial tests, model drift monitoring by labeled outcome distributions. Confidence is calibrated empirical estimate or null, never model self-rating as fact. Transparency score = verified trace/evidence fields divided by applicable required fields; expose denominator, completeness and policy version; not security/compliance certification. SIEM normalized events with source/time/severity; CVE findings from authorized inventory; risk heatmap likelihood/impact with evidence; no unauthorized probing. Document data processing, residency, retention, deletion, incident response and legal review.

## 9. KPI and telemetry design
Active agents and missions from state; workflow throughput counts terminal runs; daily revenue from verified receipts only, cost from reconciled provider usage in integer minor units, profit margin only if complete revenue/cost data, incidents and alerts from distinct records, SLA from defined SLO windows, API p95/error rate from instrumentation, customer health from versioned rubric. All metrics carry source/window/coverage/as_of; unavailable != zero. Revenue, costs, agent performance, completion, security timeline, infra, customer growth and token usage charts query bounded aggregates. Keep demo fixtures separate and labeled.

## 10. Infrastructure and CI/CD
Initial local compose; staging private network with managed PostgreSQL backups, queue, isolated workers and observability. AWS: EKS/ECS, RDS, ElastiCache, KMS, object storage; Azure: AKS/Container Apps, PostgreSQL Flexible Server, managed Redis equivalent, Key Vault, Blob. Alternatives, not provisioned. Terraform separate state and environments, no plaintext secrets. Kubernetes network policies, restricted pods, HPA on queue depth/age, resource limits and workload identities. CI existing agent-office gates; future: unit/integration/PostgreSQL parity, type/build, browser WCAG tests, dependency/SBOM/signatures, tenant isolation, load and fault injection. Pin actions, read-only PR tokens, no production credentials, protected environment approval, immutable artifact promotion. No workflow edits or dispatch in this slice.

## 11. Capacity plan and release gates
1M workflows/day = 11.57/s average; assume 10x burst = 116/s, 8 tasks/workflow = 926 tasks/s peak, 10s mean task runtime => ~9,260 concurrent task slots if peak sustained. These are assumptions not benchmark results. Separate model/provider rate limits and budget from queue throughput; backpressure, fair scheduling, per-tenant reservations, dead-letter queue, outbox replay and consumer dedup. At 10 audit events/workflow ~10M events/day (more if per task); size using measured event bytes and retention; partition and archive. Proposed SLO: 99.9% control-plane availability, p95 read <300ms excluding model work, queue age objective per tier, RPO ≤5min/RTO ≤1h; validate via restore and load drills before claims.

## 12. Implementation and deployment
- Gate 0 (this slice): review source, verify build/typecheck, keyboard, mobile, stale/offline handling; no merge until checks pass.
- Days 1–30: PostgreSQL runtime parity, OIDC, bounded projection API, tenancy tests, instrument one governed revenue path with verified receipts.
- Days 31–60: transactional outbox, Celery queue, tenant budgets, event stream, evidence and model gateway, isolated connectors still dry-run, 3D prototype.
- Days 61–90: security feeds, asset topology, approved pilot, accessibility audit, load/chaos/restore, independent security review. Only after gates: progressive rollout with canary, feature flags and rollback to prior artifact; migrations expand/contract and reversible where possible.
- Enterprise: scale partitions/workers, per-tenant keys/retention, independent audit checkpoints, regional deployment and customer SLOs. Costs require owner authorization; no cloud provisioned.
User journeys: executive opens city → selects district/agent → inspects evidence → routes to existing mission; operator drafts graph → validates → approval desk → governed execution → receipt; security reviewer opens alert → verifies evidence → escalates or halts; auditor follows decision to policy version, approval, intent and outcome.

## 13. Red-team register
| Risk | Severity | Mitigation / proof gate |
|---|---|---|
| Tenant leakage through snapshot/cache/RAG/queue | Critical | Auth-bound tenant RLS + adversarial cross-tenant tests |
| Approval race, replay, stale payload, halt race | Critical | Atomic consumption, fences, immutable digest, concurrency tests |
| Prompt injection / exfiltration | Critical | typed tools, output schema, deny egress, untrusted data isolation |
| SQLite single writer / queue duplicate effects | High | PG parity, outbox, idempotency, external reconciliation |
| Hash chain rewritten by privileged DB admin | High | independent signed checkpoint and restore verification |
| Fake or stale revenue/telemetry | High | provenance, freshness, null values, reconciliation |
| Unbounded model cost / provider throttling | High | atomic reservations, quotas, circuit breaker, budget=0 default |
| WebGL mobile/accessibility failure | Medium | 2D equivalent, reduced motion, performance budgets |
| Excess complexity / dual cloud spend | High | modular-first, one pilot deployment, measured split gates |
| Unverified compliance / drift | High | legal review, evidence-based controls, versioned evals, abstention |

## 14. Verification status
Current change provides code for a read-only isometric view, source label, agent inspector and links into existing governance pages. No new permission paths or dependency changes. No claim of passed tests; run existing Python tests and web npm ci/typecheck/build, then browser keyboard/mobile tests and inspect actual CI. No live 3D, SIEM, cloud, multi-tenancy, model expansion, capacity or WCAG conformance verified. No screenshots were available with this request; visual choices follow written brief. Architecture is a proposal, not a release.

### Workflow belts and moving agent markers

Command City now shows a top-down workflow floor. Belts and agent markers animate from the existing snapshot's `working` status, not network traffic or verified physical routes. Other statuses stay at their stations, and an emergency halt stops visual movement. Connected Command City refreshes read-only snapshots every 30 seconds while visible. It does not enqueue tasks, write data or modify approvals.

Select a district or an agent with the keyboard controls. Pause motion independently of actual work; reduced-motion preferences and background tabs also stop animation. In offline mode, **Rehearse motion** can animate up to three idle fixture markers, visibly labeled as rehearsal without altering reported statuses.
