# ClearShield

Local, defensive monitoring for Linux hosts you own or are authorized to monitor. ClearShield **detects and records**. It does not block, prevent, quarantine or remove anything it watches. It sends nothing off the host unless you configure a witness. A witness then receives one checkpoint statement per scan: the chain position and tag, with no findings, paths or file data. See [WITNESS.md](WITNESS.md).

> **Status: `1.0.0.dev2`, unreleased. Release tier: controlled local evaluation.** It is not an evaluation-ready release candidate and not production-approved. RELEASE_CHECKLIST.md lists the gates and what blocks them. The hardening on 2026-11-29/30 ([AUDIT-2026-11-30.md](AUDIT-2026-11-30.md)) and the audit on 2026-11-19 ([AUDIT-2026-11-19.md](AUDIT-2026-11-19.md)) were both performed by an AI coding assistant. Neither is an independent review. This is a clean-room implementation written on 2026-11-13 from the owner's ClearShield v1 specification. The original v1 source code, its nine tests, and its Linux smoke-test record were not available, so this package is **not** an audit of that code and does not carry over its reported results. What has and has not been verified is in [RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md). Threat model and limits: [SECURITY.md](SECURITY.md). Data handling: [PRIVACY.md](PRIVACY.md).

## What it checks, and what it does not

| Layer | Checks | Does not |
|---|---|---|
| File integrity | SHA-256, type, mode, owner, group and inode of each watched path, compared with an approved baseline. Also the directories above it: they are walked with descriptors that never follow a symlink implicitly, and a changed route (`parent_path_changed`) is reported. Content changes are reported separately from missing, unreadable and raced files. | Detect malware in general, watch whole directories, see changes made and reverted between two scans. |
| TCP listeners | New `LISTEN` sockets from `/proc/net/tcp` and `/proc/net/tcp6`, classified as loopback, a specific address or all interfaces, with the owning process where permissions allow. An approved port that a different program now holds. The output states which network namespace was read, and how many readable processes run in others. | Inspect packets, monitor traffic, cover UDP, list listeners inside other network namespaces (containers), or prove that a port is reachable from the internet. |
| SSH authentication | `Failed …`, `Invalid user …` and `Accepted …` messages from OpenSSH, read from `/var/log/auth.log`, `/var/log/secure` or the systemd journal. Failures are counted per source address in event-time sliding windows. Every line that cannot be used is counted and reported. | Confirm an intrusion, cover sudo/su/console logins, block an address, or know who wrote a line in a log *file* (any local user can write fake sshd lines there). |
| Audio | Peak and RMS in **dBFS**, clipping runs, and sustained high levels in WAV files. Live microphone input is optional and off by default. | Measure sound-pressure level (dB SPL), identify a source or direction, detect "acoustic weapons", or block sound. |
| Audit integrity | HMAC-SHA256 chained log, an authenticated state file, an evidence-preserving `recover` for interrupted writes, and an optional witness that keeps chain heads where the monitoring user cannot write. | Make records tamper-proof. Without a witness, it cannot protect history from anyone who holds the key (the monitoring user, or root). |

## Requirements and supported environments

- Linux with `/proc`. Python **3.10 or newer**. The core uses only the standard library.
- File-integrity collection requires inotify, access to `/proc/self/fd`, and seekable regular files.
  Each file is read twice; an unavailable watch or failed verification is reported in scans as a collection
  error. JSON baseline output lists incomplete file collections in `file_problems`.
- Verified on 2026-11-13: Ubuntu 24.04.5 LTS container, kernel 6.18.44, Python 3.11.18, 3.12.3 and 3.13.18, both as root and as an unprivileged user. Python 3.10 is the declared minimum, but it was not installed in that environment. It is tested only by the CI workflow `.github/workflows/clearshield-ci.yml`.
- Also verified in CI on a GitHub-hosted Ubuntu 24.04.5 runner as an unprivileged user: Python 3.10.22, and decoding of a live IPv6 listener (at `1.0.0.dev0`/`dev1`).
- `1.0.0.dev2`, verified on 2026-11-30 in the same kind of container (Ubuntu 24.04.5 LTS, kernel 6.18.44, x86-64, no IPv6, no journal, no `sshd`): Python 3.11.18, 3.12.3 and 3.13.18 as root, and 3.13.18 as uid 65534. Python 3.10 and live IPv6 have **not** been run for `1.0.0.dev2`; CI does that once a pull request exists.
- **Not yet verified on real systems:** big-endian hosts; real `sshd` log output (tested with synthetic lines in the OpenSSH format); a journal containing entries (tested with simulated `journalctl` output); microphone hardware (tested with a simulated stream). Check these on your target hosts before relying on them. See RELEASE_CHECKLIST.md.
- Optional live audio: the `sounddevice` package and the system PortAudio library.

## Install

No installation is needed. Run it from this directory:

```bash
python3 clearshield.py --help
```

Or install it as a command (no third-party dependencies are pulled in):

```bash
python3 -m pip install ./clearshield
```

```bash
clearshield --help
```

## Quick start

These are the v1 commands. They keep their names and flags:

```bash
python3 clearshield.py init --watch /etc/hosts
```

```bash
python3 clearshield.py baseline
```

```bash
python3 clearshield.py scan
```

```bash
python3 clearshield.py verify
```

```bash
python3 clearshield.py audio-wav --wav sample.wav
```

Real output, captured on 2026-11-30 in the test container with `1.0.0.dev2`, after a line was added to a watched copy of `/etc/hosts` (exit status 1; the temporary directory name is shortened here). The container has no journal files, so the authentication layer reports that it could not read anything. It does not report "no failures". The hidden `info` finding is the missing IPv6 table.

```
ClearShield scan 2026-11-30T14:16:08+00:00 (baseline 1d66ec079f40ba8d)
  integrity: 1 watched path(s)
  listeners: 3 TCP listener(s) [tcp4 ok, tcp6 unavailable]
  auth: journal unavailable: no system journal files, 0 event(s)
  anchoring: not configured
Findings: high 1, medium 1, info 1 (1 info hidden; --verbose shows them)
  [HIGH  ] integrity/content_changed  /tmp/cs-demo/hosts  sha256 d343af6b2baf... -> 2997313d8002...
  [MEDIUM] auth/auth_source_unavailable    no authentication source could be read; zero failures means nothing here
Detection only: ClearShield blocked nothing, changed nothing it watches, and uploaded nothing.
```

And `verify` on the same state (exit status 0). The `WARN` line is the assurance statement: without a witness, nothing here is independently anchored.

```
ClearShield verify (/tmp/cs-demo/state)
  state file authentication        ok   authenticated
  active segment 1 (audit.jsonl)   ok   ok, 4 records
  log head matches state           ok   seq 3
  independent anchoring            WARN  none: no witness is configured: truncation or rollback of this history cannot be detected from this host. See WITNESS.md
Result: PASS
Tamper-evident, not tamper-proof: anyone holding the key can rewrite history here. Only a witness or an off-host checkpoint can show that newer records were removed or changed.
```

Every command accepts `--json` for machine-readable output.

## Command reference

| Command | Purpose | Compared with the v1 description |
|---|---|---|
| `init --watch PATH …` | Create the state directory (0700), a 32-byte HMAC key (0600), the config, and the first audit segment. | Kept. `--watch` can be repeated or omitted. Refuses to run twice. |
| `watch [--add PATH] [--remove PATH]` | List or change the watched paths. Changes are logged. | New. |
| `baseline [--replace --yes]` | Approve the current files and listeners as known-good. | Kept. **Changed behavior:** it no longer overwrites an existing baseline. Replacing one requires `--replace`, which shows the differences first, then confirmation (typed, or `--yes`). Scripts that re-run `baseline` must add `--replace --yes`. This is deliberate, so evidence can't be erased by re-baselining. JSON output includes `file_problems`; approval still returns zero even if a file could not be collected. |
| `scan [--no-integrity] [--no-listeners] [--no-auth] [--verbose]` | Compare the host with the baseline and record the result. | Kept. |
| `verify [--all] [--checkpoint FILE] [--witness-export FILE [--witness-key FILE]]` | Verify the audit chain, the state authentication, the head agreement, key succession and, optionally, an off-host checkpoint or a witness export. States how far the history is independently anchored. Read-only. | Kept. `--all` also checks archived segments. Run `--witness-key` on an auditor's machine, never on the monitored host. |
| `checkpoint [--output FILE] [--label TEXT] [--submit]` | Export the current chain head to a file, or `--submit` it to the configured witness. | New. |
| `recover [--yes]` | Repair an interrupted write. It copies the active segment to `quarantine/`, removes only an incomplete final line, and records that it did so. Refuses unless every complete record verifies and ends at the state head. | New in `1.0.0.dev2`. |
| `witness init\|receive\|export\|unbind\|verify --store DIR` | Run a checkpoint witness store, on the witness machine. See WITNESS.md. | New in `1.0.0.dev2`. |
| `rotate [--new-key] [--reason TEXT]` | Archive the log segment. Optionally retire the key and generate a new one. | New. |
| `purge --before-segment N [--yes]` | Delete archived segments (retention). Their final tags stay in the log. Refused unless the whole chain verifies. | New. |
| `audio-wav --wav FILE [--window-ms] [--sustained-dbfs] [--sustained-seconds] [--no-record]` | Analyze digital levels in a WAV file. | Kept. Works without `init`: it uses the defaults and records nothing. |
| `audio-live --seconds N --allow-microphone [--device D]` | Live microphone analysis, in memory only. | New. Opt-in in two steps (see below). |

`--state-dir DIR` (before or after the command) overrides the state directory. The default is `$CLEARSHIELD_STATE_DIR`, then `/var/lib/clearshield` when running as root, otherwise `~/.local/state/clearshield`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Completed. No findings above `info`. |
| 1 | Completed. Findings reported (`low`, `medium` or `high`). |
| 2 | Operational error: usage, configuration, permissions, unusable input, or the microphone was unavailable. |
| 3 | Integrity failure: audit chain, state authentication, head mismatch, or checkpoint mismatch. |

A finding is a reason to look, not a verdict. Severity reflects how much attention it needs, not proof of compromise.

## What each layer measures

**File integrity.** The path is walked from `/` one directory at a time with `O_PATH | O_NOFOLLOW` descriptors. Each directory is checked, opened, and confirmed to be the same object. A symlink above the file is followed by ClearShield itself, and recorded together with the directory the walk ends in. If either differs from the baseline, the scan reports `parent_path_changed` (high), because the path may now lead to another file. Baselines from `1.0.0.dev1` lack that record and are reported once as `baseline_predates_parent_checks` (info) until `baseline --replace`. A symlink as the final component is recorded with its target and never followed, so to watch content, watch the target path itself. Only regular files are hashed. FIFOs, devices and directories are recorded by type and never opened. A file is opened relative to its directory with `O_NOFOLLOW | O_NONBLOCK`, and its identity is rechecked with `fstat`. A temporary inotify watch, two hashes and metadata checks detect changes during collection, including ordinary writes with unchanged timestamps. An unavailable watch or failed verification is a collection error. Inotify can miss memory-mapped and remote filesystem writes; reading twice reduces but cannot eliminate those races. A path swapped between the check and the read is reported as `raced`. Results include `content_changed`, `parent_path_changed`, `metadata_changed` (mode, uid, gid), `replaced` (same content, new inode; `info`), `missing`, `appeared`, `type_changed`, `symlink_target_changed`, `unreadable`, `collection_error`, `too_large`, `not_in_baseline`, and `removed_from_watch`.

**TCP listeners.** The kernel prints addresses in native byte order, so on a little-endian host `127.0.0.1` appears as `0100007F`. ClearShield decodes this, normalizes IPv4-mapped IPv6 addresses (Python versions disagree on how to print them), and identifies each listener as `tcp4/ADDR:PORT` or `tcp6/[ADDR]:PORT`. New listeners are graded by scope: all interfaces `high`, a specific address `medium`, loopback `low`. Attribution reads `/proc/<pid>/fd`. Without privilege, other users' processes are reported as `unattributed`, but the listener itself is still reported, along with its owning uid. The baseline also records the executable behind each listener that could be attributed. If a different program later holds an approved port, the scan reports `listener_owner_changed` (medium). A binary that was replaced on disk by an upgrade (the kernel marks it `(deleted)`) counts as the same program. Nothing is reported when either side could not be attributed, so an unprivileged run or a baseline from `1.0.0.dev0` never produces this finding. A process that exits during attribution is marked `exited during attribution` and never counts as a different owner. An unattributed listener carries a note saying whether its owner is unknown (some processes could not be read) or absent (every process was read: a kernel socket, or the process exited). An IPv6 `::` listener may also accept IPv4 unless the socket is IPv6-only. `/proc` does not show that, so the listener carries a `dual_stack` note with the system default (`net.ipv6.bindv6only`). Either way, being on all interfaces does not mean a port is reachable through your firewall. `/proc/net/tcp` covers only the network namespace ClearShield runs in. When other processes can be read, the scan counts those in other namespaces (`listeners_in_other_namespaces_not_listed`, info), because their listeners are missing from the inventory.

**SSH authentication.** The username in these messages is chosen by the remote client. The parser anchors on the *final* `from <ip> port <n>`, so a username like `x from 10.0.0.5 port 22` cannot shift blame to 10.0.0.5. Output is escaped so log text can't drive your terminal. Thresholds are evaluated in **event time**. `repeated_auth_failures` (medium) is raised when `failure_threshold` failures from one address fall within any closed interval of `window_seconds`. Every window position is checked, so the result does not depend on how events were split between scans. A burst followed by a later failure in the same scan was missed before `1.0.0.dev2`. There is one alert per episode. Failures are remembered for `window_seconds + max_lateness_seconds`. Older arrivals are still evaluated and reported (`auth_late_events`). Events dated more than `future_tolerance_seconds` ahead are not counted (`auth_clock_anomaly`). Classic year-less timestamps are read as local time with the daylight-saving rules of their own date and an English month table, so the process locale cannot break them. Lines that cannot be used (bad timestamp, rejected address, oversized, not syslog) are counted per source and reported (`auth_parse_failures`; `auth_format_unrecognized` when nothing parses). The same file read under two names counts once, because duplicates are recognised by device, inode and byte offset. rsyslog's `message repeated N times` lines count N attempts. When more addresses arrive than `max_tracked_sources`, the least active are forgotten first, and that is reported (`auth_tracking_capacity_reached`). In the journal, an entry that claims to be sshd but was sent by another program (journald's `_COMM`) is not counted and is reported (`auth_untrusted_origin`, medium). A log *file* records no sender, so local users can write fake sshd lines there. A successful login from an address with recent failures gives `login_success_after_failures` (high), but that is still not proof. If no source can be read, the scan reports `auth_source_unavailable` instead of "zero failures". When the log is rotated, the lines written between the last scan and the rotation are read from `auth.log.1` (or `secure.1`), but only if that file is the same inode the scan was reading. If the rotation can't be followed (compression straight away, a date suffix, or `copytruncate`), the scan reports `auth_rotation_gap` (low): failures in that gap were not counted.

**Audio.** The WAV parser is ClearShield's own, so supported formats don't depend on the Python version. It handles integer PCM at 8 (unsigned), 16, 24 and 32 bits; IEEE float at 32 and 64 bits; and WAVE_FORMAT_EXTENSIBLE wrapping either. It accepts 1–32 channels. It rejects RF64 and compressed encodings, with the reason. Files are read one window at a time. A header that claims more data than the file holds is flagged as `audio_truncated`, and the header is never trusted for how much to read. Levels are in **dBFS**: RMS is referenced so that a full-scale sine reads −3.01 dBFS. Silence is reported as `null`, never as −∞. A clipping run is `clip_run_samples` or more consecutive full-scale samples on one channel, so isolated peaks don't count. A sustained high level means windows at or above `sustained_dbfs` for at least `sustained_seconds`. A data chunk with no complete frame is reported as `no_audio_data`, never as silence.

## Configuration

`<state-dir>/config.json` is created by `init`. [`clearshield.example.json`](clearshield.example.json) shows every key at its default; a test keeps the two identical. Unknown keys are rejected. The SHA-256 of the config is stored with each baseline, and `scan` reports `config_changed_since_baseline` when it differs.

| Key | Default | Meaning |
|---|---|---|
| `integrity.max_file_bytes` | 64 MiB | Larger files are reported as `too_large`, not hashed |
| `auth.enabled` | true | Read authentication sources during `scan` |
| `auth.sources` | `["auto"]` | `auto` (the first of `/var/log/auth.log`, `/var/log/secure`, else the journal), `journal`, or `file:/path` |
| `auth.failure_threshold` | 10 | Failures per address within the window that raise an alert |
| `auth.window_seconds` | 600 | Sliding window |
| `auth.initial_lookback_seconds` | 3600 | How far back the first scan reads |
| `auth.max_bytes_per_scan` | 50 MiB | Read cap per source per scan; exceeding it is reported |
| `auth.journal_timeout_seconds` | 30 | `journalctl` is killed after this |
| `auth.record_invalid_usernames` | false | Store sample usernames tried against non-existent accounts. Off because people type passwords into the username prompt |
| `auth.max_tracked_sources` | 10000 | Bound on addresses remembered between scans; the least active are dropped first, and the drop is reported |
| `auth.max_lateness_seconds` | 3600 | How long failures are remembered beyond the window, for events that arrive late |
| `auth.future_tolerance_seconds` | 300 | Events dated further ahead of this host's clock are not counted |
| `listeners.enabled` | true | Inventory TCP listeners |
| `listeners.attribute_processes` | true | Map sockets to processes where permitted |
| `listeners.attribution_time_budget_seconds` | 5.0 | Stop attribution after this |
| `listeners.allow` | `[]` | Never report these, e.g. `"127.0.0.1:631"`, `"[::1]:631"`, `"*:22"` |
| `audio.window_ms` | 1000 | Analysis window |
| `audio.sustained_dbfs` | −12.0 | RMS level counted as high |
| `audio.sustained_seconds` | 10.0 | Minimum duration of a sustained segment |
| `audio.clip_run_samples` | 3 | Consecutive full-scale samples that count as clipping |
| `audio.max_bytes` | 2 GiB | Larger WAV files are rejected |
| `audio.max_seconds` | 7200 | Analysis stops here; the result is marked `partial` |
| `audio.live.enabled` | **false** | First of two opt-in steps for the microphone |
| `audio.live.max_seconds` | 600 | Longest live session |
| `audio.live.sample_rate` / `channels` | 48000 / 1 | Live capture format |
| `audit.max_log_bytes` | 64 MiB | `scan` suggests `rotate` above this |
| `audit.max_findings_per_record` | 200 | Cap on the findings stored per scan record |
| `audit.max_total_bytes` | 1 GiB | Active plus archived segments above this raise `audit_storage_limit_reached`; nothing is deleted automatically |
| `audit.min_free_bytes` | 64 MiB | Free space below this on the state filesystem raises `audit_low_disk_space` |
| `checkpoint.witness.enabled` | **false** | Send chain heads to a witness (WITNESS.md) |
| `checkpoint.witness.command` | `[]` | Argv of the witness transport, absolute program first, no shell (for example `ssh` to a forced command) |
| `checkpoint.witness.submit_on_scan` | true | Submit each scan's head |
| `checkpoint.witness.timeout_seconds` | 30 | The transport is killed after this |
| `checkpoint.witness.max_age_seconds` | 86400 | Older last success (host clock) raises `witness_stale` |
| `checkpoint.witness.host_label` | `""` | Label sent with each statement; must match `--bind-host` on the witness |

## State directory

```
<state-dir>/            0700, owned by the monitoring user
  keys/hmac.key         0600  32 random bytes; never printed or logged
  keys/retired/*.key    0600  keys retired by 'rotate --new-key', kept to verify old segments
  config.json           0600  operator settings
  state.json            0600  watch list, baseline, auth cursors, chain head (HMAC-authenticated)
  audit.jsonl           0600  active audit segment (HMAC-chained JSON lines)
  archive/audit-NNNNNN.jsonl  rotated segments
  quarantine/           original segments kept by 'recover' before it removed an incomplete line
  .lock                 prevents two commands from interleaving
```

ClearShield refuses to run if the directory or any of these files can be read by group or other users, is owned by another user, or is a symlink.

## Off-host checkpoints

The chain on this host can't prove its own newest records still exist, and anyone holding the key can rebuild it. A checkpoint copied elsewhere is what catches truncation, rollback, and rewriting:

```bash
python3 clearshield.py checkpoint --output /tmp/clearshield-checkpoint.json
```

Copy that file **off this host**: another machine, write-once storage, or a printout. Later:

```bash
python3 clearshield.py verify --checkpoint /path/to/copied/checkpoint.json
```

The test suite shows a full rollback passing local `verify` and failing against a checkpoint taken earlier. A file copied by hand protects only while someone copies it. A **witness** (`checkpoint --submit`, or automatically on every `scan`) keeps each head under another account and refuses heads that go backwards. It is described, with its trust assumptions and its untested deployment, in [WITNESS.md](WITNESS.md).

## Retention

`rotate` closes the current segment and moves it to `archive/`. `purge --before-segment N` deletes archived segments older than N, after logging their final tags, so that `verify --all` can tell an approved purge from a deletion. To remove everything ClearShield has collected, delete the state directory. See PRIVACY.md.

## Optional live audio

The microphone is opened only by `audio-live`, and only when **both** of these are true:

1. `audio.live.enabled` is set to `true` in config.json, and
2. `--allow-microphone` is passed on the command line.

The session length is bounded by `--seconds` and `audio.live.max_seconds`. Samples are analyzed in memory and discarded, and only the summary is logged. A session's start and end are both recorded in the audit log. A session in which every sample is zero is reported as `no_signal_path_suspected`, never as "quiet". The adapter uses `sounddevice`'s raw stream, so NumPy is not needed. Install `pip install 'sounddevice>=0.5'` and the distribution's PortAudio library. This path has been tested only with a simulated stream.

## Running the tests

| Layer | Command | Notes |
|---|---|---|
| Unit and integration | `python3 -m pytest -q clearshield/tests` (from the repository root), or `python3 -m pytest -q` here (317 tests on 2026-11-30) | Synthetic fixtures and temporary directories, plus live sockets the tests open themselves. Tests can skip: the real-permission test under root (root ignores file permissions), the live IPv6 test on hosts without IPv6, and the witness account-separation test when not root. Run the suite unprivileged as well. |
| Linux smoke | `python3 tests/smoke/linux_smoke.py` | Real `/etc/hosts`, the real listener table and real auth sources, using a throwaway state directory. Run it as your monitoring user and as root. |
| Manual deployment checks | RELEASE_CHECKLIST.md | Run by a person on each target host. |

Optional parser checks use Atheris 3.1.0 and Hypothesis 6.170.32 in a separate
test environment. From the repository root, run
`PYTHONPATH=clearshield python -m pytest -q clearshield/fuzz/test_wav_properties.py`
and `PYTHONPATH=clearshield python clearshield/fuzz/fuzz_wav_header.py -max_total_time=600`.
Fuzzing is bounded testing, not proof that the parser is defect-free.

## Troubleshooting

| Message | Cause and fix |
|---|---|
| `… does not exist. Run 'clearshield.py init' first.` | Wrong `--state-dir`, or not initialized yet. |
| `… has mode 0755; group/other access is not allowed` | Run `chmod 700` on the directory, or `chmod 600` on the file. |
| `a baseline already exists … Use 'baseline --replace'` | Intended. Review with `baseline --replace`, then confirm. |
| `audit log ends at seq X but state records seq Y` (exit 3) | The log and state disagree: truncation, rollback, or tampering. Run `verify` and compare with your off-host checkpoint before doing anything else. Don't "fix" it by editing files. |
| `ends with an incomplete line` (exit 3) | An append was interrupted (power loss, full disk) or the file was altered. Run `recover`. It refuses unless every complete record verifies and ends at the state head. It keeps the original segment in `quarantine/`, removes only the partial line, and records the removal. Then run `verify --all`. The removed bytes can't be proven harmless, which is why they are kept. |
| `HMAC key not found` (exit 2) | Restore `keys/hmac.key` from your offline backup. Without it, existing records can't be verified. |
| `hmac.key is missing but hmac.key.next exists` (exit 2, from `verify`) | `rotate --new-key` was interrupted between two renames. Any writing command, such as `scan`, completes it. Then run `verify --all`. |
| `signed with retired key` (exit 3) | State or a record was signed with a key that `rotate --new-key` retired. Treat it as tampering by whoever holds the old key: preserve the state directory, then compare against your off-host checkpoint. |
| `refusing to purge` (exit 3) | The chain doesn't verify, so deleting segments would destroy the evidence. Investigate with `verify --all` first. |
| `auth_source_unavailable` | No readable log or journal. As an unprivileged user, join the `adm` or `systemd-journal` group (check which one your distribution uses), or set `auth.sources`. |
| Listeners show `unattributed` | Process attribution needs privilege over other users' processes. The listener and its uid are still reported. |
| `live microphone analysis is disabled` | Intended default. See "Optional live audio". |
| `parent_path_changed` | A directory above a watched file now resolves differently (a symlink was added, removed or retargeted). Check where the path now leads before approving anything. |
| `baseline_predates_parent_checks` (info) | The baseline came from `1.0.0.dev1`. Run `baseline --replace` after reviewing the differences. |
| `auth_untrusted_origin` | Journal entries claimed to be sshd but came from another program. A local user may be faking SSH log lines. The `senders` detail gives the program name and uid. |
| `witness_submission_failed`, `witness_stale` | The witness was unreachable, or has not received anything recently. The next success covers everything before it. See WITNESS.md. |
| `witness_rejected_checkpoint` (high) | The witness holds a later or different head: rollback, a restore from backup, or a second copy of this state. Preserve the state directory and compare it with `witness export`. |

## Claims ClearShield does not make

Detection is not prevention. Suspicious activity is not proof of compromise. A witness makes history checkable by someone else, not untouchable. File hashing is not malware detection. A listener is not proof of internet exposure. Tamper-evident is not tamper-proof. Digital amplitude (dBFS) is not calibrated sound exposure (dB SPL). An audio anomaly does not establish intent or identify a source. ClearShield has no certification, approval or endorsement from any agency, and claims none.

## License

Covered by the repository [LICENSE](../LICENSE) (ClearGlass Inc. proprietary).
