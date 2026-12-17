# Stations capability contract

Status: incremental implementation, not full production acceptance.

**Parked by owner decision, 2026-12-17.** Add no new station features, adapters or
station UI until the owner lifts the park (proposed review: 2027-01-04).

This document records the owner's full station requirements and the distinction
between merged capabilities, test evidence and remaining work. A green light
must never be used as a substitute for actual execution evidence.

## Assumptions and unresolved inputs

- Existing Python/FastAPI and Next.js/TypeScript office is the canonical target.
- SQLite is the current runtime; PostgreSQL schema support does not prove a
  PostgreSQL production runtime.
- Private local execution, least privilege, existing human approvals and
  append-only audit records remain mandatory.
- The owner must designate the workspace root and reviewed Docker image.
- Proposed cancellation acceptance target: 2 seconds. Not yet agreed or tested.
- Daily token/CPU budgets, concurrency limits and cost rates are not specified.
  No paid provider or purchase is implied by this contract.
- Public website terms, permitted domains and image licensing are separate
  release gates. No automatic publishing or money movement.

## Architecture

Office map / Stations page
  -> authenticated API proxy
  -> mission / task scheduler
  -> Console gate + station grant + scope and budget checks
  -> existing policy and exact-action approval
  -> adapter execution
  -> output verification
  -> immutable audit evidence
  -> station status and task result

The operator controls power, grants, configuration and approvals. Station grants
are additional restrictions, never substitutes for existing policy. Agents
cannot change the locked permission model, IP rules or their own approvals.

## Capability contract and release order

| Station | Existing implementation | Required next work |
| --- | --- | --- |
| 1 Console / COMPUTE | Offline compute gate, scheduler pause, atomic single-runtime admission count/slots, measured Python thread CPU threshold and owner notification | Provider token budget, subprocess/distributed CPU enforcement, reliable cancellation, actual infrastructure cost |
| 2 Intel Cab / FILES | Scoped dataset reads plus bounded private text files, owner read-only/read-write grants, per-agent namespace and version snapshots | Verified target workspace, nested paths, owner history browser/restore, approved deletion |
| 3 Core / MEMORY | Typed memory and confidence, all-layer expiry at read, owner revise/retire, direct and implicit station gating | Full personal-data classification, owner history UI, verified storage erasure |
| 4 Dish / WEB | Owner-reviewed HTTPS domains, exact approval, robots, public-IP pinning, no redirects, cache and fetched URL audit | Approved search provider, target network evidence, broader URL/query support, comprehensive hostile-content isolation |
| 5 Studio / IMAGES | Local procedural PNG, prompt/model/license logging, configurable term denial, structural PNG inspection; listing_eligible=false | Semantic vision, reverse-image provider, actual license review, AI model integration and required labels |
| 6 Workbench / TERMINAL | Fixed approved container probe, exact command/cwd/effect, network disabled, resource limits, polled stop and named cleanup | Reviewed isolated workspace mount, reusable exact session authorization, hard output bounds, actual daemon cleanup and measured cancellation |

Workbench remains last. Arbitrary shell execution, general crawling, unrestricted
image generation and external provider credentials are not implemented here.

## Permission and persistence model

Logical schema (target, not a claim of completed database migrations):

- Stations(id, type, status, config, budget)
- Grants(agent_id, station_id, scope, mode)
- Actions(id, agent_id, station_id, request, decision, result, timestamp)
- Approvals(id, action_id, status, approver, timestamp)
- Memories(id, type, content, source, confidence, expires_at)

Station state: not_built, built, powered, degraded, offline. Default grants:
none except Console, subject to its state. On each action evaluate power,
grant, budget/scope and required approval. Fail closed with a readable reason
and audit record. Do not execute if any required check cannot be established.

Current implementation uses the existing store state, mission/task records,
approval desk and audit ledger rather than creating a parallel approval system.
Remaining schema migrations must preserve prior data and audit history.

## UI acceptance

Existing: Stations page, six records, power and grant controls, probe submission
for Dish/Studio/Workbench, actual mission/task/approval receipts and last probe
evidence.

Physical office map buildings and activity-derived data lines were merged in PR #89.
The Console now exposes recorded pending/running/awaiting-approval task counts for active missions,
and office-wide completed/failed/verification-failed audit counts for the current UTC day.
These are recorded activity counts. The offline pilot also exposes conservative daily admission and
concurrency limits and measured executing-thread CPU time; the threshold blocks new work, not work
already running. Child process CPU, provider tokens, and infrastructure costs are not measured.
Host owner settings: OFFICE_CONSOLE_DAILY_JOBS (default 1000), OFFICE_CONSOLE_CONCURRENCY
(default 1), OFFICE_CONSOLE_THREAD_CPU_MINUTES (default 60). Zero daily limits pause admissions.
Counters are persisted per UTC admission day; an in-flight action may exceed the CPU threshold.
This is single-runtime admission control, not a distributed resource scheduler.
Outstanding: live usage meters, budget controls, action feed and station-scoped
kill control with measured running-action termination. Existing Approval Desk
remains the sole approval path. A power-off control blocks new dispatch. The fixed Workbench probe polls its
Console, Workbench grant, and emergency-stop gates during attached execution,
then requests cleanup of its uniquely named container. Actual termination time
and cleanup on the private host are not proved; do not claim instant kill.

## Acceptance matrix

| Acceptance criterion | Evidence status |
| --- | --- |
| Console off blocks new governed execution and scheduler dispatch | Automated tests; in-flight termination not established |
| Dish without grant cannot retrieve | Station gate; live network and target-runtime evidence outstanding |
| File write outside workspace is blocked and logged | Governed outside-path and symlink/hardlink denial tests; target runtime verification pending |
| Workbench waits for owner approval | HTTP integration approval-hold test binds the command, working directory and effect; actual Docker execution unverified |
| Expired memory never used | Automated long-term expiry and direct/implicit memory gate tests; live target verification pending |
| Flagged image cannot become a listing | Configured flagged terms block generation and all artifacts remain listing-ineligible; reverse-image provider and commercial clearance outstanding |
| Kill switch stops running action within agreed N seconds | Mocked Workbench stop and cleanup request tested; real termination latency not established; proposed N=2 seconds |

The existing CI suite runs in the repository. A passing test involving a mocked
network or subprocess is evidence of control logic, not live adapter execution.
Require a target-runtime probe and its audit receipt before declaring the
relevant capability operational. Do not disable tests or weaken authorization
to obtain a passing status.

## Integration references

- packages/agent_core/station_console.py
- packages/agent_core/station_capabilities.py
- packages/agent_core/station_adapters.py
- packages/agent_core/governance.py
- apps/api/main.py
- apps/web/src/components/station-panel.tsx
- apps/web/src/app/stations/page.tsx
- config/policy.json and config/tools.json
- tests/test_station_console.py
- tests/test_station_capabilities.py
- tests/test_station_adapters.py
- tests/test_station_probe_api.py
- docs/STATION_ADAPTERS.md
- docs/STATIONS_PILOT.md

Release progression: implement -> test -> review -> merge -> private runtime
smoke test -> record evidence -> activate. No paid spend or external credential
changes are authorized by this document.
