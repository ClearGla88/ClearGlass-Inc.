# Console truth remediation (draft plan; batch B1 executed)

> **Status: DRAFT, written by an agent on 2026-12-16. Nothing here is approved.**
> The owner authorized "L2 remediation of the R1/R2 truth violations" and execution of "B1". The plan that
> defined those labels was not found: not on any of the repository's 71 branch tips, nor in the owner's
> planning documents, Slack or Notion, nor in the sibling sessions. **The R and B numbers below are this
> draft's own.** The owner confirms or replaces them (decision D1).
>
> Autonomy level L2: code, tests and plans on a branch and a draft pull request. Nothing is merged, sent or
> deployed by an agent, and no adapter is enabled.

## Truth rules enforced

Quoted from the owner's Agent Office production plan and connectivity audit (private documents):

| Id | Rule |
|----|------|
| T1 | "Label any demo or snapshot data as SAMPLE, NOT LIVE so it can never pass as real numbers." |
| T2 | "A tower shows green only when fresh evidence supports it. With no evidence, it shows UNKNOWN." |
| T3 | Phase 4 gate: "no tower can show green on stale or missing data." |

## §1 Reconnaissance (read-only, main at 0f1e8bc, rechecked at f0dcc9e)

Baseline before any change: agent-office pytest 273 passed, 19 skipped; ruff and ruff format clean;
console typecheck and production build pass. The console's one unit test,
`apps/web/tests/office-activity.test.mts`, passes (2/2) but **no CI job runs it**.

How data reaches the console (`apps/web/src/lib/office.ts`, before B1):

- `OFFICE_API_URL` unset: the committed demo snapshot is returned, `live: false`, no note (line 31).
- API set, response 2xx: `live: true` (line 25). The snapshot's `generated_at` is never checked.
- API set, non-2xx or unreachable: the demo snapshot again, with a note (lines 26 and 28).
- `offline()` overrides the demo file's `source` field to `"snapshot"` (lines 34-36).

Facts used by the findings:

- `apps/web/src/data/demo-snapshot.json` is dated 2026-11-06T13:13:14Z. Its 39 agents are 32 idle, 6 completed and
  1 waiting for approval. Line 11254 reads `"source": "live"`.
- Both exporters write `build_snapshot()` output unchanged (`office.py` lines 89 and 113). `build_snapshot()`
  hard-codes `"source": "live"` (`apps/api/snapshot.py:63`).
- The API stamps `generated_at` from the real clock on every request (`apps/api/snapshot.py:62`). `Office`
  defaults to `Clock()` (`packages/agent_core/office.py`). The deterministic clock is used only for demos and tests.
- Every green comes from `var(--cg-ok)`. Tailwind's `ok` utilities resolve to it too (`globals.css`, `@theme inline`).
  The two exceptions are hard-coded `#34d399` in `components/agent-flow.tsx:16` and `:92`.
- Adapters, the baseline that must not move:
  - The stations pilot is off unless `OFFICE_STATIONS_PILOT=1` (`packages/agent_core/station_console.py:20-21`).
  - Each station adapter needs its own flag (`packages/agent_core/station_capabilities.py:48-54`).
  - `config/tools.json` declares 25 tools: 17 internal, 8 dry-run, 0 live.

## Findings

### R1. Fictional demo data can pass as real (violates T1). Severity: high. Fixed in B1.

1. `apps/web/src/app/layout.tsx:85` renders `note ?? "Showing the committed demo snapshot (fictional sample data)…"`.
   When an API is configured but fails, `note` is set, so the only statement that the data is fictional is
   replaced. At runtime the page then contains neither "fictional" nor "SAMPLE" anywhere. It shows only "API
   unreachable; showing the offline snapshot." above the demo office.
2. No console surface said "SAMPLE, NOT LIVE". The header chip read "offline snapshot" (`layout.tsx:66`), which
   reads as "the last copy of my office".
3. The committed demo file declared itself live (finding facts above), masked only by `offline()`.

### R2. Green renders without fresh evidence (violates T2 and T3). Severity: high. Fixed in B1.

1. Any 2xx made the console "live api" in green (`office.ts:25`, `layout.tsx:66`), however old the snapshot.
2. The "audit verified" chip turned green from the snapshot's own chain (`layout.tsx:70-72`). That includes the
   fictional demo's chain, which says nothing about this office.
3. Status colours paint green with no evidence check:
   - `components/ui.tsx:12-14`: completed, executed and approved map to `--cg-ok`. On the demo snapshot, 6 agents
     are green on the office map (`app/page.tsx:25`).
   - `app/page.tsx:66` ("Unapproved external" at 0) and `app/page.tsx:152` (completed task bars).
   - `app/briefing/page.tsx:29` and `app/audit/page.tsx:10` (audit chain).
   - `components/agent-flow.tsx:16` and `:92` (completed agents and operational stations, hard-coded green).
4. Command City drew "recent" completions and station activity whenever the data came from the API
   (`app/command-city/page.tsx:8` and `:12`), including from a stale snapshot.
5. The snapshot age (`as of …`) was hidden below the `md` breakpoint (`layout.tsx:73`), so a phone showed no
   age at all.

### R3. Console unit tests do not gate merges. Severity: medium. Fixed in B1.

The Agent Office CI console job ran typecheck, audit and build, but no tests. B1 adds tests, so it also adds the step.

### Open findings, not fixed (later batches)

- **R4.** On sample or stale data, status words still state a condition. Agents read "completed" and stations
  read "READY", in grey since B1. T2 asks for UNKNOWN. Proposed for B2.
- **R5.** A fresh live snapshot can carry a status whose underlying evidence is old. For example, an agent can
  be "completed" from a task finished days ago. Deciding what "fresh" means for each kind of tower is an owner
  decision. Proposed for B2.
- **R6.** Other consumers of `GET /snapshot` get `source: "live"` and no evidence semantics. The API should
  declare an as-of time per section. Proposed for B3.

## Batches

| Batch | Scope | State |
|-------|-------|-------|
| B1 | R1, R2 and R3 in the console, the exporter label and the CI step. No API, policy, pipeline, approval, audit or adapter code. | Executed on branch `percival/eloquent-bardeen-vmf8xr` |
| B2 | R4 and R5: per-tower evidence age, UNKNOWN status words, and a browser truth test across every route (the Phase 4 gate). | Proposed. Needs D2 and the R5 decision. |
| B3 | R6: the API declares evidence, so every consumer gets the same truth. | Proposed |

## B1 record

Commit: `fix(agent-office-console): label sample data and withhold green without fresh evidence`.

| File | Change | Risk |
|------|--------|------|
| `apps/web/src/lib/evidence.ts` (new) | Classifies a snapshot as live (from the API, at most 5 min old), stale (from the API but older, undated, or more than 60 s in the future) or sample (the committed demo). Provides the chip, banner and audit-chip text. | Low: a pure function with no imports, unit-tested |
| `apps/web/src/lib/office.ts` | `Loaded.evidence` added; `live` keeps its meaning | Low: action gating unchanged |
| `apps/web/src/app/layout.tsx` | Chip, banner and audit chip follow the evidence. Sample data always reads SAMPLE, NOT LIVE, and an API note is added, never substituted. `<main data-evidence>`. Age visible at every width. | Low |
| `apps/web/src/app/globals.css`, `packages/ui/tokens.json` | New `--cg-unknown` token. One rule remaps `--cg-ok` to it for sample and stale data inside page content. | Low: one rule, reverts cleanly |
| `apps/web/src/components/agent-flow.tsx` | The two hard-coded greens become `var(--cg-ok)`. | Low: verified in Chromium that SVG fill and stroke honour the scoped variable |
| `apps/web/src/app/command-city/page.tsx` | Recent completions and station activity need fresh evidence. The header labels sample and stale data. | Low |
| `office.py`, `apps/web/src/data/demo-snapshot.json` | Exporters write `source: "snapshot"`. One field of the demo file is corrected to match. | Low: re-dumping the file was byte-identical before the edit, so the diff is that one line |
| `apps/web/package.json`, `.github/workflows/agent-office-ci.yml` | `npm test` runs the console's node:test files in CI. | Low: zizmor reports no findings |
| `tests/test_console_truth.py` (new), `apps/web/tests/evidence.test.mts` (new) | Truth gates | n/a |

### Tests: red first, then green

| Test | On the code before B1 | After B1 |
|------|-----------------------|----------|
| `tests/test_console_truth.py` (5) | 5 failed: demo file says `live`; exporter writes `live`; hard-coded green at `agent-flow.tsx:16,92`; no CSS rule; `<main>` unscoped and age hidden | 5 passed |
| `apps/web/tests/evidence.test.mts` (6) | failed: module not found | 6 passed |

Checks after B1, on main f0dcc9e: agent-office pytest 290 passed, 19 skipped; ruff and format clean; console
`npm test` 8 passed; typecheck and production build pass; repository hygiene 0 new findings.

### Browser evidence, before and after

Production build, Chromium, phone (390 px) and desktop (1440 px), Home and Command City. "Green paints" counts
elements whose computed colour, background, border, fill, stroke or shadow is the ok green. The live and stale
modes use a local stub that serves the committed demo snapshot stamped now or 120 minutes ago. The real API
stamps the real time.

| Mode | Header chip | Audit chip | Green paints, header | Green paints, Home / City | Age on phone |
|------|-------------|------------|----------------------|---------------------------|--------------|
| No API: before | offline snapshot | audit verified (green) | 1 | 23 / 36 | hidden |
| No API: after | SAMPLE, NOT LIVE | audit unknown (sample data) | 0 | 0 / 0 | shown |
| API down: before | offline snapshot | audit verified (green) | 1 | 23 / 36 | hidden |
| API down: after | SAMPLE, NOT LIVE | audit unknown (sample data) | 0 | 0 / 0 | shown |
| API, 120 min old: before | live api (green) | audit verified (green) | 2 | 23 / 36 | hidden |
| API, 120 min old: after | stale api snapshot | audit unknown (stale snapshot) | 0 | 0 / 0 | shown |
| API, fresh: before | live api | audit verified | 2 | 23 / 36 | hidden |
| API, fresh: after | live api | audit verified | 2 | 23 / 36 | shown |

API down, banner before: "API unreachable; showing the offline snapshot."
After: "SAMPLE, NOT LIVE: this is the committed demo snapshot, fictional data that is not your office. API
unreachable; showing the offline snapshot. Status lights show UNKNOWN (grey) and actions need a running API."

### Rollback verification

1. `git revert --no-commit` of the B1 commit, in a scratch worktree, applied cleanly. The resulting tree was
   identical to the pre-B1 base (`git diff --cached --quiet <base>`).
2. The reverted tree passed the baseline suite: 273 passed, 19 skipped. Typecheck and build also passed.
3. With B1's tests dropped onto the reverted tree, all 5 Python truth tests failed and the node test failed. The
   tests catch a rollback or regression.
4. The browser check on the reverted build reproduced every "before" row above.
5. B1 persists no state and changes no schema, configuration or data, beyond the demo file's one label. Rollback
   is `git revert <commit>`, with no runtime switch and no migration.

### Adapters stayed disabled

B1 changes nothing under `packages/` except the colour token, nothing under `config/`, and no environment
default. After B1 the stations pilot flag, the per-station flags and the tool connectors (17 internal, 8
dry-run, 0 live) are unchanged. The console still refuses station readiness on sample data
(`components/agent-city.tsx:33`).

## Decision log

| Id | Decision | Why | Status |
|----|----------|-----|--------|
| D1 | The R and B labels are this draft's. | The owner's plan was not found anywhere searched. | [DECISION REQUIRED] confirm or replace |
| D2 | Fresh means at most 5 minutes old. | Matches the console's existing five-minute windows (recent completions, station activity) and leaves room for its 30 s refresh and 5 s fetch timeout. | [CONFIRM] |
| D3 | Up to 60 s of clock skew is tolerated. A snapshot dated further ahead is stale, because its age is unknown. | The web server and the API keep separate clocks. | [CONFIRM] |
| D4 | One CSS rule over page content, rather than an evidence prop on every component. | One place to review, no call sites that can drift, and it covers Tailwind utilities and SVG. The header chips are handled in the layout. The sign-in chip reflects the request, not the snapshot, so it keeps its colour. | Taken |
| D5 | A broken audit chain stays red on sample or stale data. | Red never gives false comfort; T2 restricts green only. | Taken |
| D6 | `live` still means "the data came from the API", so a stale API snapshot does not disable actions. | Actions go through the API, which checks current state itself. Changing gating was out of scope. | [CONFIRM] |
| D7 | Files are labelled `source: "snapshot"`; no new `"sample"` value is added to the type. | No type churn. The console's evidence state carries "sample". | Taken |
| D8 | The demo file was corrected in one field, not regenerated. | Regeneration rewrites about 11,000 lines. A test pins both the exporter and the file. | Taken |
| D9 | `npm test` added to Agent Office CI. | Tests that never run do not protect anything. | Taken |
| D10 | Unknown grey is `#94a3b8`, added to `packages/ui/tokens.json`. | The same grey agent-flow already used for an unknown station. | Taken |
| D11 | Status words on sample or stale data are left for B2. | B1 changes colours and labels only, so it stays small and reversible. | Taken |

Owner decisions needed before B2: D1, D2, D6, and what "fresh" means for each kind of tower (R5).
