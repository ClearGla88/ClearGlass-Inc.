# ClearGlass Agent Office

**Your company, operated by intelligence.**

A governed headquarters where ClearGlass Inc.'s AI agents work as a company: 39 agents in 7 departments, missions run
as dependency graphs, and every action passes a nine-step policy pipeline. Agents draft, research, analyze, review, and
plan on their own. Anything that sends, publishes, deploys, pays, signs, deletes, or touches credentials stops at the
Approval Desk until a named human approves that exact payload.

CLEARGLASS: See Through Everything

## Status (verified 2026-11-20)

| Area | State | Verified by |
|---|---|---|
| Policy engine, nine-step pipeline, risk tiers, hard blocks | Runs | `tests/test_policy_engine.py`, control tests in every security review |
| Approval Desk (payload-bound, reason required, append-only history, modify-and-approve) | Runs | `tests/test_approvals.py` |
| Hash-chained audit ledger with database-level append-only triggers | Runs | `tests/test_audit_ledger.py`, `/ready` |
| Emergency stop (pause all, cancel open approvals, preserve state, incident record, notify) | Runs | `tests/test_emergency_stop.py` |
| Grant limits (spend caps, parameter allow-lists, expiry, revocation; a clone keeps its parent's limits) | Runs | `tests/test_governance_controls.py`, `tests/test_postgres_schema.py` |
| Risk escalation (sensitive data and irreversible actions are high; any payment is critical) | Runs | `tests/test_governance_controls.py`, control tests |
| Production deploy needs a passing sandbox test run from the same mission | Runs. The runner executes allow-listed suites in a subprocess; it is **not** a container or network sandbox | `tests/test_governance_controls.py` |
| Mission pause, resume, cancel; simulation-mode missions cannot act externally or on production | Runs | `tests/test_governance_controls.py`, `tests/test_api.py` |
| Intent sealed before a tool runs; incident raised if the outcome record fails | Runs | `tests/test_governance_controls.py` |
| Approval integrity (immutable request, one decision, one use, duplicate requests merged) | Runs | `tests/test_governance_controls.py`, `tests/test_postgres_schema.py` |
| Shadow policies (evaluated on every request, never enforced) with a divergence report | Runs | `tests/test_governance_controls.py`, `GET /policy/shadow-report` |
| Idempotency keys (replay, conflict, retry after failure) | Runs | `tests/test_governance_controls.py`, `tests/test_api.py` |
| Plan-first missions (research, analysis and drafts only; every send, publish, record write and spend is denied) | Runs | `tests/test_plan_first.py`, `tests/test_postgres_schema.py` |
| Plan-first contract check for a revenue plan payload (`office.py plan-check`) | Runs. The stored plan is valid and **not ready**: approval is pending | `tests/test_plan_first.py`, [docs/REVENUE_GATEWAY.md](docs/REVENUE_GATEWAY.md) |
| Revenue Floor: one governed sales path from an authorized lead to a verified payment and a delivery handoff; seven desks; money kept in separate categories | Runs. Approved emails and invoices are released as tickets a person executes through the connector, then recorded and verified. No live sale yet: offer approval and sender identity wait on the owner | `tests/test_revenue_ops.py`, [docs/REVENUE_OPERATIONS.md](docs/REVENUE_OPERATIONS.md) |
| Consent (CASL) and suppression checks, per-action parameter schemas, outbound content check | Runs for the Revenue Floor's actions, at request and again at release | `tests/test_revenue_ops.py` |
| Credential scan of external actions' parameters at the gate | Runs (step 4) | `tests/test_revenue_ops.py` |
| Budget reservation ledger | **Not built.** No revenue path spends; required before any paid acquisition. See [docs/REVENUE_GATEWAY.md](docs/REVENUE_GATEWAY.md) | — |
| Workflow engine (DAG, waves, retries, downstream blocking, input references) | Runs | `tests/test_workflow.py` |
| Daily Operations Loop (8 agents, 4 departments, 1 approval, briefing, end-of-day report) | Runs | `tests/test_daily_loop.py`, CI smoke run |
| Memory (task memory, operator-approved company memory, secret rejection) | Runs | `tests/test_memory_and_simulation.py` |
| Simulation Chamber (4 seeded scenario types, sandbox-only) | Runs | `tests/test_memory_and_simulation.py` |
| FastAPI API (operator/viewer roles, fails closed in production, rate limits) | Runs | `tests/test_api.py` |
| Console: 10 views, dark-glass UI, server-side action proxy, passphrase sign-in | Builds; checked in Chromium | `npm run build`, Playwright run in this session |
| Station floor (Stations pilot): props placed in a room decide that room's station access; a bay needs a PC to run; build mode at `/station-floor`; home desk chosen at hire | Runs locally behind `OFFICE_STATIONS_PILOT=1`. It only narrows access: a prop never grants a tool, powers a station or skips an approval. Bays report capacity; runs are still one at a time per process | `tests/test_station_floor.py`, `tests/test_station_floor_api.py`, `apps/web/tests/station-floor.test.mts`, [docs/STATION_FLOOR.md](docs/STATION_FLOOR.md) |
| PostgreSQL 16 schema with append-only triggers and integrity checks | Applies to a real server | `tests/test_postgres_schema.py` (CI service container) |
| External connectors (publish, email, deploy, payments, contracts) | **Dry-run only.** Approved actions produce a receipt; nothing leaves the machine. | `tests/test_approvals.py` |
| Runtime on PostgreSQL, Redis queue, OIDC sign-in, live connectors | **Not built.** See [docs/ROADMAP.md](docs/ROADMAP.md). | — |
| Docker images and compose stack | Written, **not built in this session** (no Docker daemon available). | — |

Agents run on deterministic skills by default, so CI and the demo need no model access. Setting
`OFFICE_LLM_PROVIDER=claude` lets drafting skills ask Claude (`claude-opus-5-5`) to rewrite a template; the provider
returns text only, and a rewrite that adds figures absent from the template is discarded.

## Run it

```bash
cd clearglass-agent-office
python3 -m pip install -r requirements-dev.txt

python office.py daily-loop                 # run today's loop against var/office.db
python office.py serve                      # API on http://127.0.0.1:8000 (docs at /docs)

cd apps/web && npm ci
OFFICE_API_URL=http://127.0.0.1:8000 npm run dev    # console on http://localhost:3000
```

### Connected local console (no Docker or cloud account)

From this directory, use Bash 4.3+, Python 3.11+, Node 22+ and curl:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
(cd apps/web && npm ci)
OFFICE_PYTHON="$PWD/.venv/bin/python" bash infra/run-local-office.sh
```

Open `http://127.0.0.1:3000` and use the generated terminal passphrase. The API and console bind to loopback, share a persistent local SQLite data file, and use offline skills and the existing dry-run connectors. The launcher automatically advances eligible existing tasks on startup and checks every three seconds while running. It does not create demo missions or start new daily loops. To see activity in a fresh office, create a mission in **Mission Control** or use **Run daily loop** to explicitly start the bundled demonstration. Visit **Approval Desk**, **Command City**, and **Audit Ledger** to see the same runtime state. Lime parcels on the belts reflect recorded completions from the latest five minutes, not agents still running. A dry-run receipt is labeled separately from an external action.

Auto-start handles allowlisted offline drafts, reports, analysis, scoring and internal messages or content scheduling, using the existing task dependency and risk checks. Manual review remains required for external, high-risk, unlisted, already approval-bound, and otherwise ineligible actions. Paused agents and missions stay paused. Emergency stop prevents additional work from starting; it cannot undo work already completed. Set `OFFICE_AUTO_START=0` when running the launcher to disable automatic dispatch. Use only one API process and do not run a separate worker/CLI against the same local SQLite database.

Ctrl+C stops the stack. To start with a clean database, supply an unused file path via `OFFICE_LOCAL_DB`. Remove or back up the local data only at your discretion. Never expose this setup to the network or treat its SQLite runtime as a production deployment.

Without `OFFICE_API_URL` the console renders the committed demo snapshot (fictional sample data) read-only.
`python office.py demo` rebuilds that snapshot from a fresh deterministic run.

Other commands: `verify-audit`, `approve <id> --reason ...`, `emergency-stop --reason ...`, `release-stop --reason ...`,
`plan-check <plan.json>` (validates a plan-first payload; exit 0 ready, 2 valid but blocked, 1 invalid).

### Checks

```bash
ruff check . && ruff format --check .
python -m pytest -rs                                       # 232 tests; 12 more with a PostgreSQL server:
OFFICE_TEST_PG_URL=postgresql://user:pass@localhost:5432/postgres python -m pytest -rs
cd apps/web && npm audit --audit-level=high && npm run typecheck && npm run build
```

`.github/workflows/agent-office-ci.yml` runs all of these on Python 3.11 and 3.13 with a PostgreSQL 16 service.

### Production settings

| Variable | Where | Meaning |
|---|---|---|
| `OFFICE_ENV=production` | API, console | API refuses to start without `OFFICE_OPERATOR_TOKEN` (32+ chars); console refuses actions without sign-in |
| `OFFICE_OPERATOR_TOKEN`, `OFFICE_VIEWER_TOKEN` | API | Bearer tokens for the two roles |
| `OFFICE_API_URL`, `OFFICE_API_TOKEN` | console (server only) | Where the API is and the operator token the action proxy forwards |
| `OFFICE_CONSOLE_PASSPHRASE`, `OFFICE_SESSION_SECRET` | console | Operator sign-in; signed HttpOnly SameSite=Strict cookie |
| `OFFICE_LLM_PROVIDER=claude` | API, worker | Optional Claude rewrites of drafts (needs `pip install anthropic` and credentials) |

## Deliverables

| # | Deliverable | Where |
|---|---|---|
| 1 | Product vision and positioning | [docs/PRODUCT.md](docs/PRODUCT.md) |
| 2 | System architecture | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| 3 | Repository file tree | [docs/ARCHITECTURE.md#repository-layout](docs/ARCHITECTURE.md#repository-layout) |
| 4 | Database schema | [infra/db/postgres/](infra/db/postgres/) (`001_init.sql`, `002_governance_controls.sql`), [docs/DATABASE.md](docs/DATABASE.md) |
| 5 | API specification | [docs/API.md](docs/API.md); live OpenAPI at `/docs` |
| 6 | Agent schema and permission model | [docs/AGENT_MODEL.md](docs/AGENT_MODEL.md), [config/org.json](config/org.json), [config/policy.json](config/policy.json) |
| 7 | Workflow engine design | [docs/WORKFLOW_ENGINE.md](docs/WORKFLOW_ENGINE.md) |
| 8 | UI/UX specification | [docs/UI_SPEC.md](docs/UI_SPEC.md) |
| 9 | Core code scaffolding | `packages/`, `apps/api`, `apps/worker`, `apps/web` |
| 10 | First working multi-agent workflow | `apps/worker/daily_loop.py`, [demo/missions.json](demo/missions.json) |
| 11 | Security threat model | [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) |
| 12 | 30-day implementation roadmap | [docs/ROADMAP.md](docs/ROADMAP.md) |
| 13 | KPIs | [docs/KPIS.md](docs/KPIS.md) |
| 14 | Revenue Floor: governed sales path, connector inventory, runbook, status | [docs/REVENUE_OPERATIONS.md](docs/REVENUE_OPERATIONS.md) |

## Layout

```
clearglass-agent-office/
  office.py            CLI: daily-loop, serve, demo, verify-audit, approve, emergency-stop
  config/              company.json, org.json (7 departments, 39 agents, 12 rooms), policy.json, tools.json,
                       revenue.json (offer, lead sources, consent and content rules, connector inventory),
                       policy.shadow.json (candidate rules, never enforced), sandbox.json (allow-listed test suites)
  plans/               plan-first payloads awaiting approval, with their decision records and mission templates
  demo/                demo missions and a fictional prospect list
  packages/
    agent_core/        models, office runtime, governed executor, approval desk, workflow engine, skills, reports
    policy_engine/     policy-as-code loader and the gate (steps 1-6), output verification (step 8)
    audit_ledger/      hash-chained append-only ledger, canonical JSON, secret redaction
    memory_vault/      task memory and operator-approved company memory
    tool_registry/     tool registry, dry-run connector, secret references
    simulation/        seeded what-if scenarios (no imports from the runtime)
    plan_contract/     strict validator for a plan-first payload (no imports from the runtime)
    revenue_ops/       Revenue Floor: sales-path rules, message templates, skills, and the RevenueDesk
    ui/                design tokens for the console
  apps/
    api/               FastAPI service
    worker/            Daily Operations Loop
    web/               Next.js console
  infra/               PostgreSQL schema, Dockerfiles, compose stack
  docs/                the deliverables above
  tests/               244 tests (12 need PostgreSQL)
```

The brief named the Python packages `agent-core`, `policy-engine`, `memory`, `tools`, and `audit`. They are
`agent_core`, `policy_engine`, `memory_vault`, `tool_registry`, and `audit_ledger` here: hyphens cannot be imported in
Python, and `memory`, `tools`, and `audit` would collide with other modules (the repository root already has `tools/`).

### Opt-in OpenAI drafting (not a production release)

The server-only Responses API provider rewrites draft text. It has no tools,
cannot approve work, and falls back to the offline template on error or
incomplete output. Install the optional OpenAI Python SDK in the isolated
runtime, select a model approved for your API project, and supply the API key
through the host's secret store. Never paste keys in chat or put them in a UI,
repository, or build log. The provider requires `OFFICE_LLM_PROVIDER=openai`,
`OFFICE_OPENAI_LIVE=1`, `OFFICE_OPENAI_MODEL`, and `OPENAI_API_KEY`.
Keep the flag off until the host, data allowed to leave it, and API budget
are approved. The provider caps each request; it does not enforce a project
budget. Use synthetic drafts for the first smoke test. No change to the
production guard or staging dispatcher is made here.

## Optional Cloudflare Agent Skills adapter

The opt-in [governed skill catalog](packages/cloudflare-skill-catalog/README.md) adds locally tested progressive-disclosure skills for the eight proposed Agent City assessment districts. It does not activate agents, modify runtime grants, or deploy a Worker.
