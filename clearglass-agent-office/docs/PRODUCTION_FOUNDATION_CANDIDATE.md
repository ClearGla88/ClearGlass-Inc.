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
- Legacy API production startup is blocked intentionally. The existing local
  compose example sets OFFICE_ENV=production; do not merge this branch until
  its local-only mode and operational migration plan are reviewed. No deploy.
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
The existing local launcher/compose remain blocked pending a separate local-mode
review. No application instance or database has been deployed.
