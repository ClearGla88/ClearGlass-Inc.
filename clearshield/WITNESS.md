# ClearShield checkpoint witness

The audit chain on a monitored host cannot prove its own newest records still exist. Anyone holding the monitoring user's privileges holds the HMAC key, the log, the state file and any checkpoint copied to the same host. They can roll all of it back together, and local `verify` passes. The test suite demonstrates this (`test_full_rollback_passes_local_verify_but_fails_against_the_witness`).

A witness keeps a copy of each chain head where that user cannot write. This document explains the protocol, what it guarantees under which assumptions, how to deploy it, and what has and has not been tested.

> **Status (1.0.0.dev2): protocol implemented and tested on one host. Independence has not been demonstrated.** In the tests, the witness runs as the same user (protocol only) and, in one root-only test, as a separate local account (operating-system separation only). No deployment to another machine has been exercised. The release gate that needs an independent witness stays **blocked** until one has been run and recorded (RELEASE_CHECKLIST.md).

## What gets sent

One statement per submission. JSON goes to the witness command's standard input:

| Field | Meaning |
|---|---|
| `stream` | 32 random hex digits that the host generates once and keeps in its state |
| `host` | Operator label from `checkpoint.witness.host_label` |
| `segment`, `seq`, `tag`, `kid` | Position, HMAC tag and key id of the newest audit record |
| `record_v` | Audit record format version |
| `issued_at` | Host clock. Advisory only |

Nothing else leaves the host: no file paths, addresses, usernames or findings. A tag reveals nothing about the record it authenticates to someone without the host key.

## What the witness decides

The witness appends every decision to its own HMAC-chained log. That log is keyed with the **witness key**, which never leaves the witness. Each answer is a receipt tagged with the same key.

| Statement | Decision | Recorded |
|---|---|---|
| New stream, or a position after the stream's latest | `accepted` | yes |
| Same position and tag as the latest (a retry after a lost receipt) | `duplicate`, with the original receipt values | no (nothing new happened) |
| Same position, different tag | `rejected: conflicting_head` | yes, as evidence |
| Earlier position than the latest | `rejected: older_than_latest` (rollback or restore) | yes |
| Channel bound to another stream (`--bind-host`) | `rejected: stream_changed` | yes |
| Host label differs from the channel's (`--bind-host`) | `rejected: host_mismatch` | yes |
| Not exactly the protocol | `rejected: malformed` | yes (size and SHA-256 only) |

The witness cannot check that a new head extends the previous one: that needs the host key. A key holder can therefore submit made-up heads. They still cannot remove or change heads the witness already holds, and the auditor's comparison finds the difference.

## Trust assumptions

| Assumption | Why it matters | Who can break it |
|---|---|---|
| The witness store belongs to another account, preferably on another machine | Otherwise the monitoring user can rewrite it, and nothing is independent | Root on the witness machine, or the witness account |
| The host's only access is `witness receive --bind-host LABEL` | Any wider access, such as a shell or file writes, lets the host rewrite or delete history | Whoever configures the SSH key or sudoers rule |
| The witness key stays on the witness, plus offline copies for auditors | It authenticates receipts and exports. With it, someone could forge them | Anyone who obtains a copy |
| The witness's clock is roughly right | `received_at` is the only trustworthy time for freshness | The witness machine's administrator |

**Identity comes from the channel.** `--bind-host LABEL` in the forced command fixes the host label. On first use it also fixes the stream. Without it, someone holding the host key could start a fresh stream and leave the witnessed history behind. `test_without_channel_binding_a_restarted_stream_is_exposed_by_the_export` shows that an export still reveals this, but only when an auditor looks. After a legitimate reinstall, the witness operator runs `witness unbind --host LABEL`, which is recorded.

## What it does and does not establish

Given an intact witness store, an auditor can detect:

- truncation of witnessed records, and rollback of the log and state together;
- rewriting of witnessed records, even by someone holding the host key;
- a history restarted under a new stream (refused with `--bind-host`, and shown in exports either way);
- equivocation: two different heads claimed for one position.

It cannot:

- protect records written after the newest witnessed head and before a compromise. Each scan submits its own head, so this window is normally one scan interval. The record of the submission's outcome is covered by the next submission;
- detect that submissions stopped. Silence is visible only at the witness: compare `received_at` of the newest checkpoint with the export time. `verify` warns when the gap exceeds `checkpoint.witness.max_age_seconds`;
- make up for a witness its operator does not protect, or for root on the witness machine;
- make the host's own view trustworthy. Its record of the last successful submission is advisory, because an attacker on the host can edit it.

## Deployment (reference; not exercised in this release)

On the witness machine, as a dedicated account (here `cswitness`):

```bash
python3 /opt/clearshield/clearshield.py witness init --store /var/lib/clearshield-witness
```

Back up `/var/lib/clearshield-witness/keys/hmac.key` offline. It must never be copied to a monitored host.

In `~cswitness/.ssh/authorized_keys`, allow the monitored host's key to run exactly one command:

```
command="/usr/bin/python3 /opt/clearshield/clearshield.py witness receive --store /var/lib/clearshield-witness --bind-host web-01",restrict ssh-ed25519 AAAA... clearshield@web-01
```

`restrict` (OpenSSH 7.2 and later) turns off forwarding and terminal allocation. `command=` runs that command whatever the client asks for. Use one key and one `--bind-host` label per monitored host. Check both options against your OpenSSH version's `sshd(8)` manual. Those options and their effects have not been tested with ClearShield.

On the monitored host, in `<state-dir>/config.json`:

```json
"checkpoint": {
  "witness": {
    "enabled": true,
    "command": ["/usr/bin/ssh", "-i", "/var/lib/clearshield/keys/witness_ed25519", "-o", "BatchMode=yes",
                "-o", "IdentitiesOnly=yes", "-o", "UserKnownHostsFile=/var/lib/clearshield/keys/witness_known_hosts",
                "cswitness@witness.example.internal"],
    "host_label": "web-01",
    "timeout_seconds": 30,
    "submit_on_scan": true,
    "max_age_seconds": 86400
  }
}
```

The command runs without a shell and gets a minimal environment (`PATH`, `LC_ALL`, `HOME`). Changing `config.json` after `baseline` is reported as `config_changed_since_baseline`. Run `baseline --replace` after enabling the witness.

A same-host variant runs the witness as another local account, reached through a sudoers rule that names exactly the `witness receive ... --bind-host LABEL` command. It is weaker: it is independent of the monitoring user but not of root.

## Operating it

| Task | Where | Command |
|---|---|---|
| Submit now | monitored host | `clearshield checkpoint --submit` (each `scan` also submits when `submit_on_scan` is true) |
| See the outcome | monitored host | the `anchoring:` line of `scan`, and the `independent anchoring` line of `verify` |
| Check the witness itself | witness | `clearshield witness verify --store DIR` (run it on a schedule: `receive` checks only the newest record) |
| Export one host's checkpoints | witness | `clearshield witness export --store DIR --stream ID --output FILE` |
| Audit a host | auditor's machine, with a copy of the host's state directory | `clearshield verify --all --state-dir COPY --witness-export FILE --witness-key WITNESS_KEY` |
| Allow a new stream after a reinstall | witness | `clearshield witness unbind --store DIR --host LABEL` |

The stream ID is in the host's `state.json` (`witness.stream`) and in every `witness_statement` record of its audit log.

Run the audit somewhere other than the monitored host. A compromised host can lie about the comparison. It can also read the witness key if you bring it there.

## Failure behaviour

| Situation | Host behaviour | Finding |
|---|---|---|
| Witness unreachable, command missing, timeout | The scan completes and records `witness_submit_failed`. The next successful submission covers everything before it, because the newest head commits to the whole chain | `witness_submission_failed` (medium) |
| No success within `max_age_seconds` (host clock) | as above | `witness_stale` (medium) |
| Witness refuses the head | Recorded as `witness_receipt` with the reason | `witness_rejected_checkpoint` (**high**): preserve the state directory, then compare it with a witness export |
| Interrupted write on the witness | The witness refuses further statements (exit 3) until its operator investigates. Hosts report submission failures | as above |
| Lost receipt (the witness accepted, the host did not hear) | The retry is answered `duplicate`, with the original values | none |

## Evidence in this release

| Claim | Evidence | Label |
|---|---|---|
| Rollback, truncation, rewriting with the key, restarted streams, conflicting heads, malformed input, an outage, a timeout, staleness, an interrupted witness write and witness-log tampering are each detected as described | `tests/integration/test_witness.py`, `tests/unit/test_witness_protocol.py` (witness as the same user) | Mock-tested only: protocol, not independence |
| A store owned by another local account cannot be listed, appended to or deleted by the monitoring user, and `witness receive` fails for that user | `test_the_monitoring_user_cannot_touch_a_witness_store_owned_by_another_account` (root-only; uids 65533 and 65534) | Verified in this session, same host only |
| SSH forced command, `restrict`, sudoers variant, a witness on another machine, clock skew between machines | none | Not tested: blocks the evaluation-ready gate |
