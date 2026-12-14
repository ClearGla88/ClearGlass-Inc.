# Production readiness register — release HOLD

No production acceptance is recorded by this file. Passing CI demonstrates
test-environment behavior only. The production startup guard remains mandatory.

| Gate | Evidence needed before acceptance |
| --- | --- |
| 1 Telemetry and financial records | Authenticated production telemetry and independently reconciled live financial records |
| 2 Identity/RBAC | Actual issuer configuration, key rotation, MFA and negative tests against deployed API |
| 3 Tenant/environment isolation | Dedicated runtime roles, cross-tenant and cross-environment adversarial tests |
| 4 Human approvals | Atomic payload-bound approval consumption through PostgreSQL execution path |
| 5 Emergency stop | Stop all distributed workers, leases and queued work in staging drill |
| 6 Audit chain | PostgreSQL append-only chain, concurrent-writer integrity and external anchor |
| 7 Evidence | Source provenance, retention schedule and authorized export/restore |
| 8 Agent/model security | Versioned evaluations, prompt-injection negatives and tool scope tests |
| 9 Independent security | Independent reviewer evidence and closure of release-blocking findings |
| 10 Recovery | Measured PostgreSQL restore, worker recovery, rollback and approved RPO/RTO |
| 11 Budget | Explicit approved operating budget |
| 12 Authorization | Chairman approval identifying exact commit, environment and evidence package |

The new automated SQLite backup/restore drill uses disposable fixtures and
checks that audit integrity, emergency stop and approval state survive recovery.
It does not establish PostgreSQL backup recovery or actual RPO/RTO.

Rollback for this change: close the draft PR or revert its commit. No migration
is automatically applied. No paid infrastructure, financial transaction,
production deployment or acceptance sign-off is included.
