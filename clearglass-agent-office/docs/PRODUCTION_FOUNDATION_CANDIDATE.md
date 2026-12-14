# Production foundation — draft, not accepted

This additive branch provides a candidate PostgreSQL document store and durable,
leased internal-job queue, issuer-pinned signed access-token verification, and
a fail-closed legacy API startup guard. It is not a complete migration of Office.

## Boundaries

- Apply the separate hardening SQL only to a disposable PostgreSQL instance.
  Use a non-owner, non-superuser, non-BYPASSRLS runtime role with only schema
  USAGE, SELECT on role_bindings, and SELECT/INSERT/UPDATE on records and jobs.
  Assign one dedicated database login role per tenant/environment, with no
  membership in other runtime or privileged roles. The migration owner inserts
  role_bindings; the runtime must never be able to modify that table.
  The application checks the database role binding against the verified
  identity and RLS independently checks both the role and session scope.
  Changing session tenant settings alone cannot cross tenants. Database
  owner/superuser compromise and unauthorized role grants remain out of scope.
- Configure a trusted HTTPS issuer, API audience, pinned RSA public keys by kid,
  tenant/environment claims, subject mapping and operator MFA assurance value.
  This is access-token validation, not an OIDC login flow or automatic JWKS
  rotation. No identity provider has been provisioned.
- Candidate queue is staging-only, accepts only two internal draft/briefing job
  kinds, rejects altered duplicate IDs and fences completion. An expired
  lease fails rather than silently replaying. No external connector or worker
  dispatch is wired. The existing Office policy and audit gates must be
  integrated before any real job execution.
- Existing SQLite approval and audit data remains untouched. Full normalized
  PostgreSQL store and ledger adapters, migration parity, emergency-stop
  integration, durable dispatcher, operator session flow, tenant-role grants,
  audit anchoring, production recovery drill and independent testing remain open.
- Legacy API production startup is blocked intentionally. The local launcher
  and compose use explicit authenticated local mode with offline providers;
  the compose daily-loop worker is opt-in. No deploy.
- Rollback: discard the draft branch; no data migration is run automatically.
  If the candidate schema was applied to a disposable DB, discard that DB
  rather than touching the legacy database. No production data should be used.

## Validation

Existing Agent Office CI includes a disposable PostgreSQL 16 service. The
candidate tests exercise signed access-token rejection, tenant-scoped reads,
viewer restrictions, idempotent queue insertion and lease fencing. A green CI
run is test evidence only, not production acceptance or deployment approval.

## Staging API and CLI boundary

`apps.api.staging_foundation.create_staging_app` explicitly composes the trusted
access-token verifier with PostgreSQL scoped drafts and job enqueue. It has no
external connector, approval, payment, dispatch or production endpoints and is
not the legacy app entrypoint. The CLI also refuses production mode. The local
legacy auto-start test uses authenticated test mode; production is still denied.
The local launcher/compose now use authenticated local mode. No application
instance or database has been deployed.

## Queue admission and staging receipts

For a disposable staging database, apply `002_job_events.sql` after
`001_runtime.sql`. Give each dedicated runtime login SELECT and INSERT on
`cg_runtime.job_events`, with no update, delete, truncate, trigger, or owner
privileges. The candidate uses a 100-job outstanding cap per tenant/environment,
counts both queued and leased jobs, and returns HTTP 429 on capacity. Identical
retries remain idempotent at capacity. Receipt writes and queue transitions
commit together; receipts carry the verified actor subject and never store
tokens, the payload, or the result body. These are staging job receipts, not a
replacement for the production audit ledger or human approval integration. This
cap bounds outstanding work, not request frequency, completed-job storage, or
external work. Existing candidate databases populated before the migration must
not be treated as having historical attribution. For this disposable candidate,
recreate the database rather than fabricating old events.

### Bounded worker proof

For the staging-only offline briefing, the queue response returns the exact
payload fingerprint. A signed operator request can approve that fingerprint
once at `POST /jobs/{job_id}/approval`. The staging smoke worker picks up
approved briefings only and writes the outcome with the lease fence. It does
not invoke OpenAI, publish, call other tools, run a scheduler, or accept real
production data. The lease and receipt test runs on disposable PostgreSQL.
This is not the production approval, distributed stop, or execution path.
