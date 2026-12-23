# Merge queue and the Merge gate check

Added 2026-12-03. The workflows are ready for a GitHub merge queue. The queue
itself is **not switched on**: that is a repository setting the owner changes.

## What is in the repository

- `.github/workflows/baseline-ci.yml` runs on `merge_group` as well as
  `pull_request` and `push`. In a queue, GitHub builds `main` plus the queued
  pull requests on a temporary `gh-readonly-queue/main/...` branch and runs
  Baseline CI there, so a pull request is tested against what `main` will look
  like after it lands, not against the `main` it branched from.
- Baseline CI ends with a `Merge gate` job. It needs every other Baseline CI
  job and runs even when one of them fails. Every job must succeed except that
  `dependency-review` may be skipped on `push`, `merge_group` or
  `workflow_dispatch`. Unexpected skips, failures and cancellations block the
  gate, including a skipped dependency review on a pull request. Require this
  one check instead of listing each job, so adding or renaming a job does not
  break branch protection.
- `tests/test_merge_gate.py` fails the build if a Baseline CI job is missing
  from the gate, if `merge_group` is removed, if `merge_group` is paired with a
  `paths` filter anywhere, or if the Pages deploy is wired to the queue. It also
  executes the actual gate script against synthetic job results to verify that
  only the explicitly allowed dependency-review skips pass. PyYAML is a required
  test dependency; if it is unavailable, test collection fails rather than
  silently skipping these checks.

## What it does not cover

The subsystem workflows (Active Defense, Aegis Glass, Agent Office, ClearGuard,
ClearShield, Guardian Sentinel, Network Audit, Agent Army, Security Drift) use
`paths` filters. GitHub ignores `paths` on `merge_group`, so adding the trigger
there would run every one of them, including the Windows Network Audit jobs, on
every queued merge. They stay on `pull_request` only. They cannot be required
checks either: on a pull request that does not touch their paths they never
report, and a required check that never reports blocks the merge.

## Turning it on (owner)

Settings > Rules > Rulesets > New branch ruleset:

1. Target: the default branch (`main`).
2. Require status checks to pass: add `Merge gate` (source: GitHub Actions).
3. Require merge queue: pick a merge method; keep "Only merge non-failing
   pull requests" on.
4. Block force pushes.

After that, use "Merge when ready" on a pull request instead of the merge
button. Optional: Settings > General > "Automatically delete head branches".
