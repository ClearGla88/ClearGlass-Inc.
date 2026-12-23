# ClearShield security model

ClearShield is a detection and record-keeping tool. This document says what it protects, against whom, where the protection stops, and how to report a vulnerability. Statements here are backed by tests in `tests/`; where a statement rests on something not tested, it says so.

## Reporting a vulnerability

Don't open a public issue: this repository is public. Report privately to the repository owner. **[DECISION REQUIRED]** The owner needs to choose and publish a private reporting channel (for example, GitHub private vulnerability reporting for this repository, or a dedicated address). None is configured or verified at the time of writing.

## Assets and objectives

| Asset | Objective |
|---|---|
| Watched files | Detect changes relative to an approved baseline |
| Baseline and watch list | Authentic: any change needs the key and is logged |
| HMAC key (`keys/hmac.key`) | Confidential, readable only by the monitoring user |
| Audit log and state | Tamper-evident: modification, reordering, insertion and replay are detectable without the key. Truncation, rollback and rewriting by a key holder are detectable against a witness or an off-host checkpoint, for history it already holds |
| Host availability | ClearShield must not hang, exhaust memory, or fill the disk without saying so |
| People's privacy | No raw audio, no file contents, no attempted passwords; see PRIVACY.md |

## Trust boundaries

| Input | Trust | Handling |
|---|---|---|
| Auth log and journal text | **Untrusted**: remote clients choose usernames | Address taken from the final `from <ip> port <n>` anchored at end of message and validated; output escaped; per-line and per-scan byte caps; every unusable line counted and reported |
| Who wrote a line in an auth log *file* | **Unknown**: any local user can write a line naming sshd (`logger -p auth.info -t sshd ...`) | Not checkable. Results from log files can be spoofed by local users (see threat table) |
| Journal sender fields `_COMM`, `_UID` | Set by journald from the sending process, not by the sender | Entries that claim sshd but were sent by another program are not counted (`auth_untrusted_origin`). Not yet tested against a real journal |
| Witness receipts (stdout of the configured command) | Structure-checked; **not authenticated on the host**, which lacks the witness key | Must answer the statement sent (stream, position, tag); bounded size and time |
| Witness export given to `verify` | Untrusted unless authenticated with `--witness-key` on an auditor's machine | Tag checked with the witness key when supplied; otherwise the output says it was not checked |
| WAV files | **Untrusted** | Own bounded parser; header sizes never drive reads or allocation; size and duration caps |
| `/proc` | Trusted only until root is compromised | A rootkit can hide sockets and files |
| `journalctl` output | Semi-trusted | Run without a shell, minimal environment, hard timeout enforced with `select`, byte cap |
| State directory and key | Trusted only if 0700/0600, owned by the monitoring user, not symlinks | Checked on every command; fails closed |
| Operator commands | Trusted | Baseline replacement, watch changes, rotation, purge and microphone sessions are all logged |

## Required permissions

| Capability | Typically needs | Without it |
|---|---|---|
| Hash `/etc/hosts` and similar | Any user | — |
| Hash `/etc/shadow`, root-only configs | root | Reported as `unreadable`, never as changed |
| Read `/var/log/auth.log` | root or the `adm` group on Debian/Ubuntu (verify on your distribution) | `auth_source_unavailable` |
| Read the system journal | root or `systemd-journal`/`adm` (verify on your distribution) | `auth_source_unavailable` (permission_denied) |
| Listener inventory | Any user | — |
| Process attribution for other users' sockets | root | `unattributed`; verified as `nobody` (76 processes denied in the smoke test) |
| Microphone | Audio-device access, plus both opt-in steps | `microphone_unavailable` |

Run as the least-privileged user that can read what you need to watch. ClearShield never needs setuid and must not be installed setuid.

## Deployment environments

- **Intended:** a single Linux host you own, with commands run by hand or by a scheduler you configure.
- **Not intended:** fleet management, multi-tenant hosts where other users must not see the monitoring results, or containers expected to watch their host. Inside a container, `/proc/net/tcp` shows the container's network namespace, not the host's.

## Attacker capabilities and what survives

| Attacker | Can do | What ClearShield still provides |
|---|---|---|
| Remote, no shell | Guess passwords; put arbitrary text in usernames | Threshold alerts; cannot redirect blame to another address (tested) |
| Local user who is not the monitoring user | Change their own files; open listeners on high ports; write fake sshd lines into syslog *files* | Detects changes to watched files they can write and new listeners. Cannot read the key (0600), so cannot forge records or state. Fake log-file lines can raise false SSH alerts, or flood the tracking table; flooding drops the least active addresses first and is reported. Fake journal lines are excluded by `_COMM` |
| **Holds the monitoring user's privileges** | Read the key; rewrite the log, state, baseline and config; disable the witness or stop submissions | **Nothing on this host is trustworthy from that moment.** History already witnessed, or exported in a checkpoint, stays verifiable: rollback, truncation and rewriting of it are detected (tested). Submissions that stop are visible only at the witness |
| **Root** | Everything above; hide processes, sockets and files from `/proc`; replace the Python interpreter or ClearShield itself | **Nothing local.** Only evidence already off the host, written before the compromise |

A locally stored HMAC key and log cannot establish trustworthy history after the monitoring user or root is compromised. A witness ([WITNESS.md](WITNESS.md)) or independently stored checkpoints are required for that, and only for history they received before the compromise. The witness protocol is implemented and tested. Its deployment to another machine has **not** been exercised, so independence is not demonstrated.

## Threat analysis

| Threat | Control | Residual risk |
|---|---|---|
| Unauthorized change to a watched file | SHA-256 plus metadata against the approved baseline | Changes made and reverted between scans are missed; anything outside the watch list is not seen |
| Repeated failed authentication | Per-address event-time sliding window evaluated at every window position, so the result does not depend on scan batching (fixed in `1.0.0.dev2`: a burst followed by a later failure in one scan was missed). Late, future, duplicate and unparseable events are counted and reported. The tail of a rotated log is read from `<log>.1` when its inode matches | Slow or distributed guessing below the threshold; non-SSH services are not covered; rotations that can't be followed are reported as `auth_rotation_gap`, not recovered; tested with synthetic lines only |
| Fake SSH log lines written by local users | Journal: entries whose trusted `_COMM` is not sshd are excluded and reported. Files: none possible. Tracking table: least active addresses evicted first, eviction reported | **File sources can be spoofed**: false alerts, or with enough volume, eviction of a real attacker's partial count (reported as `auth_tracking_capacity_reached`). Prefer the journal where both exist |
| Unexpected listener | Identity diff against the baseline and allowlist, graded by scope; a different executable on an approved port is reported as `listener_owner_changed` | Listeners that open and close between scans; root can hide them; a replacement installed at the same executable path looks unchanged; ownership can't be checked without permission to attribute |
| Audit record modified | HMAC tag over every field | None without the key |
| **Forgery with a retired (leaked) key** | State must carry the active key; one key per segment; a segment keeps its predecessor's key unless that segment ended with a recorded `new_key` rotation; a retired key never signs a later segment; the active segment uses the active key (tested). Fixed 2026-11-19: `1.0.0.dev0` accepted any retired key everywhere | Records written **before** the rotation stay forgeable by whoever holds the old key, by design. Only an off-host checkpoint taken before the leak protects them |
| Record deleted, inserted, replayed, reordered | Sequence number and previous tag inside the MAC | None without the key |
| **Newest records truncated** | State records the chain head; witness; off-host checkpoint | **The remaining prefix verifies on its own.** Detected against state (unless state is also rolled back), against a witness export, and against a checkpoint |
| **State rollback (old log and state restored together)** | Witness (refuses older heads at the next submission; `verify --witness-export` finds the gap); off-host checkpoint | **Undetectable locally** (`test_full_rollback_passes_locally_but_fails_against_offhost_checkpoint`; `test_full_rollback_passes_local_verify_but_fails_against_the_witness`). Records after the newest witnessed head stay unprotected |
| History restarted under a new witness stream | `witness receive --bind-host` takes identity from the channel and refuses a changed stream; exports list other streams under the same label | Without `--bind-host`, only an auditor reading the export sees it |
| Witness compromised, misconfigured, or sharing the monitoring user | Separate account and machine; the host gets only the forced command; the witness key never on the host | A same-user or host-writable witness is **not independent**. Root on the witness, or the witness key, defeats it. Deployment untested |
| Baseline poisoning | Baseline requires an explicit command; replacement shows a diff, needs confirmation, is logged, and keeps the previous baseline | A baseline taken on an already-compromised host is wrong from the start. Compare critical files with package-manager checksums (for example `debsums` or `rpm -V`) before approving |
| Local secret exposure | Key 0600 in a 0700 directory; refused if looser; never printed or logged (tested) | The monitoring user and root can read it |
| Symlink substitution | Path walked from `/` with `O_PATH \| O_NOFOLLOW` directory descriptors; each directory checked, opened and confirmed by `fstat`; symlinks above the file followed explicitly and recorded; a changed route reported as `parent_path_changed` (high). Fixed in `1.0.0.dev2`: a parent swapped for a symlink to a decoy was reported only as `replaced` (info) | A directory above the file replaced by another real directory (no symlink) is not reported by itself. The file then reads as `replaced` (info) or changed. Baselines from `1.0.0.dev1` get the parent check only after `baseline --replace` |
| File-access race | Identity checked at every step; a temporary inotify watch, two hashes and size, mtime and ctime checks cover changes during collection. A failed watch or verification is a collection error | Collection is not atomic. Inotify may miss memory-mapped or remote filesystem writes; a change after the affected bytes of the second read can still be missed if timestamps do not advance, including repeated writes to a dirty mapped page. Deterministic tests cover specific interleavings, not all of them. A FUSE or network filesystem that never answers can block a read |
| Malformed, oversized, unsupported WAV | Own parser, explicit rejection with reasons, caps on bytes and seconds | Analysis time grows with file length (pure Python), bounded by `audio.max_seconds` |
| Microphone loss, permission denial, device change | `microphone_unavailable` and `microphone_lost` events; an all-zero session is flagged | Device changes mid-session are seen only as errors or silence |
| Resource exhaustion | Byte caps on files, logs, journal output and lines; time budgets on attribution and `journalctl`; bounded memory of tracked addresses | — |
| Unbounded log growth | `audit.max_log_bytes` warning; `audit_storage_limit_reached` above `audit.max_total_bytes`; `audit_low_disk_space` below `audit.min_free_bytes`; `rotate` and `purge` | Nothing rotates or deletes automatically, by design: deleting evidence is an operator decision |
| Concurrent commands | Exclusive lock on the state directory | Processes that ignore the lock |
| Interrupted writes | State via temp file, fsync and rename. State is saved after every record, so the log is at most one record ahead. That case is reconciled automatically. A partial final line is repaired only by `recover`, which needs a person: it checks every complete record against the state head, keeps the original segment in `quarantine/`, removes only the partial line, and records the removal | The removed bytes can't be proven harmless, which is why they are kept. Fixed in `1.0.0.dev2`: a witnessed scan appended three records before saving state, so an interruption caused a false integrity failure |

## HMAC tags are not digital signatures

The audit log uses HMAC-SHA256: a tag computed with a secret key shared between whoever writes and whoever verifies. **Anyone who can verify a tag can also create one.** A public-key signature (for example Ed25519) separates the two: the verifier holds only a public key and cannot forge. That helps when a third party must check records. It does not help against an attacker on this host, because the signing key would be stored on the same host. Neither scheme detects deleted newest records by itself.

## Key management

| Topic | Policy |
|---|---|
| Generation | `secrets.token_bytes(32)` at `init`, written with `O_CREAT \| O_EXCL`, mode 0600 |
| Storage | `keys/hmac.key` in the 0700 state directory. Commands refuse to run if it is group/other-readable, owned by someone else, a symlink, or not 32 bytes |
| Identification | Records carry a key id: the first 16 hex digits of HMAC(key, constant). It does not reveal the key |
| Backup | **Back the key up offline at `init`** (removable media kept elsewhere). Without it, existing records can never be verified |
| Rotation | `rotate --new-key` closes the segment with the old key and writes the new key to `keys/hmac.key.next`. It then moves the old key to `keys/retired/<kid>.key`, renames the new key into place, and starts the next segment with it. A crash at any step leaves a state that the next writing command completes (each step is tested). Retired keys verify only the segments written before the rotation. They are never accepted for state, for the active segment, or for any later segment |
| Suspected compromise | Rotate the key, export a checkpoint immediately, and treat records written between the compromise and the rotation as untrusted |
| Loss | Old segments can't be verified. Re-initialize in a new state directory and keep the old one read-only as evidence |
| Never | Print, log, transmit, or commit the key. The repository is public |

Forward-secure logging would evolve the key with every segment and erase the old one, so a later compromise could not forge earlier segments. ClearShield does not do this. Where journald is available, its Forward Secure Sealing (`journalctl --setup-keys`, `--verify`) is an existing implementation of the idea. Its options were confirmed in `journalctl --help` (systemd 255), but it has not been tested with ClearShield.

## Explicit non-goals

Prevention or blocking; firewall changes; malware scanning; packet capture or traffic analysis; monitoring people, devices or accounts you are not authorized to monitor; identifying the source of a sound; measuring sound-pressure level; collecting raw audio; remote reporting (not implemented).

## Known limitations

- Periodic scans, not continuous monitoring. Nothing runs between scans.
- Only SSH authentication messages in the OpenSSH format are parsed, and they were tested with synthetic lines, not a live `sshd`. The journal `_COMM` check, cursor recovery and rsyslog `message repeated` handling were tested only with simulated input.
- The witness has been exercised only on one host: as the same user (protocol), and as a separate local account (operating-system separation, root-only test). An SSH forced command, a sudoers rule and a witness on another machine are untested. Until they are tested, nothing here demonstrates independent anchoring.
- `1.0.0.dev2` has not been run on Python 3.10 or on a host with live IPv6. CI does both once a pull request exists.
- IPv6 parsing is tested with fixture tables and with one live `[::1]` listener in CI. No other IPv6 configuration (global addresses, IPv4-mapped sockets on a live kernel) has been tested.
- Big-endian hosts are untested.
- The live microphone path was tested with a simulated stream only.
- Commands other than `verify` check only the final audit record before appending. Tampering in the middle of the log is found by `verify`, so run `verify --all` on a schedule, not only after an incident.
- `config.json` is not authenticated. A change is reported only as `config_changed_since_baseline` (low), even when the change disables a layer or widens the listener allowlist.
- `audio-live` uses a blocking read with no watchdog. If a device stalls without raising an error, the command can hang. Untested on hardware.
- State records and audit records share one HMAC key without a domain-separation prefix. Their field sets differ, so a tag can't be moved between them, but an explicit prefix would be more robust.
- The 2026-11-19 audit was performed by an AI coding assistant at the owner's request. It is not an independent third-party security review.
