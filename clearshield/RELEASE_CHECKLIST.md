# ClearShield release checklist

## Decision (2026-11-30): controlled local evaluation only

`1.0.0.dev2` meets the **controlled local evaluation** tier. It does **not** meet the evaluation-ready release-candidate tier or the production tier. The hardening work is in [AUDIT-2026-11-30.md](AUDIT-2026-11-30.md). It was performed by an AI coding assistant and is not an independent review.

| Tier | Gate | Status |
|---|---|---|
| Controlled local evaluation | Limited to synthetic inputs and hosts you own; limits and safe invocation documented; no unsupported claims | **Met** |
| Evaluation-ready release candidate | P0 acceptance criteria pass | Met for the event-time windows (P0-B). P0-A passes its protocol tests, but its gate needs a real independent witness: **blocked** |
| | Independent checkpoint integration validated, not only mocked | **Blocked**: the witness ran only as the same user and as a second local account. No SSH forced command, sudoers rule or second machine was exercised |
| | Versioned Linux matrix passes | Partly: 3.11, 3.12 and 3.13 pass on one Ubuntu 24.04 container. Python 3.10 and live IPv6 have not run for `1.0.0.dev2` (CI runs them on a pull request) |
| | No unresolved release-blocking findings in supported features | **Not met**: F6 (`config.json` not authenticated) is still open |
| | Independent review completed | **Not met** |
| | Artifacts and docs match tested source | Met for the artifacts listed in AUDIT-2026-11-30.md, which were built from the committed tree |
| Production-approved | All of the above, plus validated P1 controls on real hosts, least-privilege deployment, backup, recovery and rollback exercises, accepted residual risks, organizational approval | **Not met** |

### Evidence captured 2026-11-30

Container: Ubuntu 24.04.5 LTS, kernel 6.18.44, x86-64 (little-endian), one non-loopback IPv4 address, no IPv6, no journal, no `sshd`, no audio hardware. pytest 9.1.1, ruff 0.16.9. Run from `clearshield/` unless noted. Logs are kept with the session evidence listed in the audit.

| Check | Command | Result |
|---|---|---|
| Baseline before any change (`c9166b0`, `1.0.0.dev1`), 3.13 root | `python3 -m pytest -q -p no:cacheprovider tests` | 204 passed, 2 skipped (206 executions, 177 distinct test functions) |
| Same baseline, 3.11.18 and 3.12.3 root; 3.13 as uid 65534 | same; `setpriv --reuid=65534 ...` | 204 passed, 2 skipped; 204 passed, 2 skipped; 205 passed, 1 skipped |
| The command `PYTHONPATH=. python3 -m unittest discover -s tests -v` | as written | **0 tests ran**: the suite is pytest-style, so this command does not apply |
| `1.0.0.dev2`, Python 3.13.18, root | `python3 -m pytest -q -p no:cacheprovider tests` | 315 passed, 2 skipped (317 executions = 317 unique test ids; 269 distinct test functions with parameters collapsed) |
| `1.0.0.dev2`, Python 3.11.18 and 3.12.3 (venvs), root | same | 315 passed, 2 skipped on each (317 executions, 269 distinct functions) |
| `1.0.0.dev2`, Python 3.13.18, uid 65534 | `setpriv --reuid=65534 --regid=65534 --clear-groups python3 -m pytest -q tests` | 315 passed, 2 skipped (the witness account-separation test needs root; no IPv6). The real-permission test, skipped under root, runs here |
| Linux smoke, root and uid 65534 | `python3 tests/smoke/linux_smoke.py` | PASS for both |
| Lint, compile, hygiene | `ruff check --select E9,F .`; `py_compile` on every tracked ClearShield file (3.11, 3.13); `python3 tools/repo_hygiene.py` | pass; pass; 0 findings |
| Whole repository suite, 3.13 | `python3 -m pytest -q` from the repository root | 10 failed, 652 passed, 2 skipped. The same 10 fail on the untouched `main` (`c9166b0`): `tests/test_homepage.py` and `tests/test_validate_seo.py`, after the upload that replaced the generated `index.html`. They are unrelated to ClearShield and were left alone |
| Wheel build, clean install, uninstall | `pip wheel --no-deps --no-build-isolation` (3.11 venv, setuptools 79.0.1); `pip install --no-index` into a fresh venv; `clearshield --version`; init, baseline, scan, witness init, verify, recover; `pip uninstall` | builds; installs with no dependencies; `ClearShield 1.0.0.dev2`; all commands exit 0; entry point removed. The system Python's Debian setuptools 68.1.2 fails with `install_layout`, an environment problem |
| New tests catch the defects they cover | Each new test file run against the `1.0.0.dev1` module it covers; the ordering fix reverted on its own | windows 27 of 31 fail; integrity paths 12 of 12 fail (some on the missing API); the interrupted-witness test fails with the fix reverted |

## Decision (2026-11-19)

**Still evaluation-ready, not production-ready.** The 2026-11-19 audit ([AUDIT-2026-11-19.md](AUDIT-2026-11-19.md)) found that `1.0.0.dev0` let a retired key forge state and records. Anyone running `1.0.0.dev0` who has rotated a key with `rotate --new-key` should run `verify --all` with `1.0.0.dev1`. `1.0.0.dev1` fixes that and the other defects listed in the audit. The production blockers below are unchanged.

### Evidence captured 2026-11-19

Same container as below (Ubuntu 24.04.5 LTS, kernel 6.18.44, x86-64, no IPv6, no journal, no `sshd`, no audio hardware), pytest 9.1.1, run from `clearshield/`.

| Check | Command | Result |
|---|---|---|
| Unit and integration, Python 3.13.18, root | `python3 -m pytest tests -q -p no:cacheprovider` | 204 passed, 2 skipped (real-permission test under root; live IPv6) |
| Same, Python 3.11.18 and 3.12.3 (venvs), root | same | 204 passed, 2 skipped on each |
| Same, Python 3.13.18, uid 65534 | `setpriv --reuid=65534 --regid=65534 --clear-groups python3 -m pytest tests -q` | 205 passed, 1 skipped (live IPv6) |
| Linux smoke, root and uid 65534 | `python3 tests/smoke/linux_smoke.py` | PASS for both |
| Whole repository suite, 3.13 | `python3 -m pytest -q` from the repository root | 433 passed, 2 skipped |
| Lint, compile, hygiene | `ruff check --select E9,F clearshield`; `py_compile` on every tracked ClearShield file; `python3 tools/repo_hygiene.py` | pass; pass; 0 findings |
| Package install, Python 3.11 venv | `pip install ./clearshield && clearshield --version` | `ClearShield 1.0.0.dev1`, no dependencies installed |
| New tests catch the defects they cover (fault injection) | Each fix reverted one at a time: state key check, one-key-per-segment, purge refusal, rotated-tail read, owner comparison | 4, 2, 2, 2 and 2 failures; the restored code passes |
| Python 3.10 | — | Not installed locally; CI covers it. Not yet run for this change |

## Decision (2026-11-13)

**Evaluation-ready for testing on hosts you own.** ClearShield CI passed on Python 3.10, 3.11, 3.12 and 3.13 on 2026-11-13 (pull request ClearGla88/ClearGlass-Inc.#28, head `0a770fd`), alongside every Baseline CI job. **Not production-ready.**

This is a clean-room `1.0.0.dev0`. It is not the original v1 code, and the results reported for that code (nine tests, one Linux smoke test) were never verified here and are not claimed.

## Evidence captured

Environment: Ubuntu 24.04.5 LTS container, kernel 6.18.44, x86-64 (little-endian), no IPv6, no journal files, no `sshd`, no audio hardware. pytest 9.1.1.

| Check | Command (from the repository root) | Result |
|---|---|---|
| Unit and integration, Python 3.11.18, root | `python3.11 -m pytest -q -p no:cacheprovider clearshield/tests` | 190 passed, 2 skipped: the real-permission test (root ignores permissions) and the live IPv6 test (no IPv6 in this container) |
| Same, Python 3.12.3, root | `python3.12 -m pytest …` | 190 passed, 2 skipped |
| Same, Python 3.13.18, root | `python3.13 -m pytest …` | 190 passed, 2 skipped |
| Same, Python 3.13.18, uid 65534 (`nobody`) | `setpriv --reuid=65534 --regid=65534 --clear-groups python -m pytest … clearshield/tests` | 191 passed, 1 skipped (live IPv6) |
| Whole repository suite (what Baseline CI runs), 3.13 | `python -m pytest -q` | 292 passed, 2 skipped (102 existing tests, all still passing, plus ClearShield's 192) |
| ClearShield CI on a GitHub-hosted Ubuntu 24.04.5 runner (kernel 7.0.0-1017-azure), unprivileged uid 1001, Python 3.10.22 | `.github/workflows/clearshield-ci.yml` | At `0a770fd`: 191 passed (all tests at that commit), smoke PASS with `tcp6 ok` and `/var/log/auth.log` read as `ok`, ruff pass, package installs. 3.11, 3.12 and 3.13 jobs also green. The live IPv6 test was added afterwards and runs in the same workflow |
| Linux smoke, root and uid 65534 | `python3 clearshield/tests/smoke/linux_smoke.py` | PASS for both. As `nobody`, attribution was denied for 76 processes and the listeners were still reported |
| Lint | `ruff check --select E9,F .` (ruff 0.16.9) | pass |
| Compile every tracked file, 3.11 and 3.13 | `git ls-files -z '*.py' \| xargs -0 python -m py_compile` | pass |
| Repository hygiene | `python3 tools/repo_hygiene.py` | 0 findings |
| Package install, Python 3.11 venv | `pip install ./clearshield && clearshield --version` | `ClearShield 1.0.0.dev0`, no dependencies installed |
| Tests catch real defects (fault injection) | Bugs injected one at a time: skipping the record-tag check, skipping the sequence check, decoding IPv4 big-endian, treating 8-bit audio as signed, skipping state authentication, removing the end anchor from the address match | Each made the suite fail (1–5 failures each). A no-op control passed |
| Python 3.10 | — | Not installed locally; verified only in CI (row above) |

## Not yet verified (before relying on these layers)

- [ ] Real OpenSSH log lines on each target distribution, including the `sshd-session` program name used by newer OpenSSH. Only synthetic lines have been parsed. The CI runner's `/var/log/auth.log` was read successfully as a non-root user, but it contained no `sshd` entries.
- [ ] A systemd journal that actually contains entries, read as an unprivileged member of `systemd-journal`/`adm`. Only simulated `journalctl` output has been tested.
- [x] IPv6 listener decoding on a live kernel: `test_live_kernel_ipv6_listener_is_decoded` passed in ClearShield CI at `d8e90f4` (Python 3.10.22, uid 1001: 192 passed, none skipped).
- [ ] A big-endian host.
- [ ] Live microphone hardware: opening, permission denial, unplugging mid-session, a stalled device (no watchdog). Only a simulated stream has been tested. Live audio is **experimental and outside the release scope**.
- [x] Python 3.10: 3.10.22 in CI, 2026-11-13 (`1.0.0.dev0`/`dev1`).
- [ ] Python 3.10 and live IPv6 for `1.0.0.dev2` (CI on the pull request).
- [ ] Journal `_COMM` provenance check, journal cursor recovery, and rsyslog `message repeated` lines, against real output. Only simulated input has been tested.
- [ ] Witness deployment: SSH forced command with `restrict` and `--bind-host`, the sudoers variant, a witness on another machine, clock skew between them. Only a same-user witness and a same-host second account have been tested.

## Manual deployment checks (per host, by a person)

- [ ] The host is in a known-good state before `baseline`. Critical files were compared with package checksums (`debsums -s` or `rpm -Va`, as applicable).
- [ ] `init` was run as the intended monitoring user; `ls -la <state-dir> <state-dir>/keys` shows 0700 directories and 0600 files.
- [ ] `keys/hmac.key` is backed up offline, and the backup has been tested by restoring it to a scratch copy and running `verify`.
- [ ] The watch list covers what matters (for example `/etc/passwd`, `/etc/group`, `/etc/sudoers`, `/etc/ssh/sshd_config`, `/etc/hosts`). Root-only files are readable by the monitoring user, or reported as `unreadable` and accepted.
- [ ] `scan` shows each auth source as `ok`. If it says `unavailable` or `permission_denied`, fix that before relying on SSH monitoring.
- [ ] The first `checkpoint` is copied off the host, and the procedure for doing it again is written down.
- [ ] `audio.live.enabled` is still false, unless microphone monitoring is authorized and the people affected have been told.
- [ ] No scheduler, service, firewall rule or persistent monitoring was installed (none is shipped; adding one is roadmap stage 3).

## Unresolved blockers for production

1. **[DECISION REQUIRED]** A private vulnerability-reporting channel (SECURITY.md).
2. Authenticate `config.json`, or raise the severity when a change disables a layer, widens the allowlist or disables the witness. Also add domain separation between state and record tags. Found in the 2026-11-19 audit, not yet fixed.
3. **[LEGAL REVIEW]** The privacy notice, before monitoring any system other people use, or sending statements to a witness someone else runs (PRIVACY.md).
4. Independent security review of the audit chain, the witness, the state handling and the parsers.
5. Real-host validation of every item under "Not yet verified".
6. A witness deployed on another machine through a restricted channel, with its operation (export, audit, staleness monitoring, unbind) exercised and recorded. The protocol exists (roadmap stage 1, first half). Independence has not been shown.
7. Least-privilege service deployment, recovery and rollback exercises (roadmap stage 3). Nothing is shipped or installed.

## Production roadmap

Effort figures are **estimates** for one engineer familiar with the code. They are not measurements.

| Stage | Problem addressed | Dependencies | Implementation sequence | Acceptance criteria | Operational risks | Rollback | Estimated effort |
|---|---|---|---|---|---|---|---|
| 1. Independently stored audit evidence (**protocol done in `1.0.0.dev2`; deployment open**) | Local history is untrustworthy once the monitoring user or root is compromised; checkpoints depend on a person copying them | Witness protocol and reference store (WITNESS.md) | Write each checkpoint to an append-only remote target over TLS (a remote syslog collector or a write-once bucket); alternatively use journald Forward Secure Sealing with the verification key kept off the host; add `verify --remote` | In a test VM, both a truncation and a full rollback are detected against the remote copy; one week of checkpoints arrive with no gaps | Remote target unavailable (must queue, not block scans); metadata leaving the host (update PRIVACY.md) | Disable export; the local chain is unaffected | 3–5 days |
| 2. Centralized event logging | Findings stay on one host | Stage 1 transport | Emit one JSON line per finding to syslog/journald; publish the event schema; add a schema-validation test | Findings reach the collector within 60 s; schema test passes; no secrets in events (test) | Personal data in transit and in the collector; alert fatigue | Remove the forwarder configuration | 2–3 days |
| 3. Optional service management, least privilege | Manual runs leave gaps | Stable exit codes (done); stages 1–2 recommended | Ship *disabled* systemd service and timer files: a dedicated user, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ReadWritePaths=` limited to the state directory, `PrivateTmp=yes`, `ProtectHome=yes`, a capability bounding set. The operator enables them. Check the directives against the target's systemd version | `systemd-analyze security` reviewed and recorded; scans run on schedule for 7 days; the service cannot write outside the state directory (test) | Over-restriction makes it fail silently (alert on a missed run); under-restriction | `systemctl disable --now`; delete the unit files | 2–3 days |
| 4. Integration with established endpoint detection and response | ClearShield is not EDR and should not grow into one | Stage 2 | Evaluate forwarding into tools already in use (for example Wazuh, osquery or Falco); choose by fit, don't build | Findings correlate in the chosen tool; a documented mapping from ClearShield kinds to that tool's rules | Duplicate alerts; another agent on the host | Stop forwarding | 3–5 days (evaluation) |
| 5. Controlled firewall integration | Detection only, no response | Stages 1–3; a human approval step; a decision on false-positive handling | Generate a proposed nftables rule as text for a person to review; validate with `nft -c`; apply only by hand, with a timed automatic revert; never apply automatically from log content | The proposal is correct in a VM; the timed revert restores the previous ruleset; nothing is applied without approval (test) | **Self-lockout**; blocking innocent addresses (log text is attacker-influenced, though address framing is defended and tested) | Timed revert; console access required before enabling | 3–5 days |

Firewall integration comes last on purpose. Every input it would act on is detection output, and detection is not proof.
