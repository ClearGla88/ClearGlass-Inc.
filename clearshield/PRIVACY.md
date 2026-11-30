# ClearShield privacy notice

ClearShield runs on your host. It has no network code, no telemetry and no upload function of its own. If you configure a witness, it runs the command you configure (for example `ssh`) and passes that command one checkpoint statement per scan, described under "What leaves the host". Otherwise it sends nothing anywhere. This document lists exactly what it stores, where, who can read it, and how to delete it.

## What is stored

Everything lives in the state directory (default `~/.local/state/clearshield`, or `/var/lib/clearshield` as root). The directory is mode 0700 and every file in it is 0600, owned by the monitoring user.

| Data | Example | File | Why | Retention |
|---|---|---|---|---|
| Watched paths and their metadata | `/etc/hosts`, SHA-256, size, mode, uid, gid, inode | `state.json`, `audit.jsonl` | Integrity comparison | Until the baseline is replaced or the state directory is deleted |
| Symlink targets of watched symlinks | `/run/systemd/resolve/stub-resolv.conf` | same | Detect retargeting | same |
| TCP listener identities | `tcp4/0.0.0.0:22`, uid, PID, executable path, process name (up to 64 characters) | same | Detect new listeners | Per scan record |
| Executable paths of approved listeners | `tcp4/0.0.0.0:22` → `/usr/sbin/sshd` | `state.json` (baseline) | Detect a different program on an approved port | Until the baseline is replaced |
| Failed SSH logins: source IP address, timestamps, counts | `203.0.113.9`, 10 failures in 600 s | same | Threshold alerts | Timestamps in `state.json` are pruned after one window; alerts stay in the audit log until purged |
| Names of **existing local accounts** targeted | `root` | `audit.jsonl` | Show which real accounts were attacked | Until purged |
| Names tried against **non-existent** accounts | — | **not stored by default** | People type passwords into the username prompt; such a name can be a credential | Only if `auth.record_invalid_usernames` is set to true; then up to 5 escaped samples per alert |
| Read positions in auth sources | inode and offset, or a journal cursor | `state.json` | Avoid re-reading and double-counting | Overwritten every scan |
| WAV analysis summary | path, SHA-256 of the file, format, peak/RMS dBFS, clipping counts, time ranges of sustained levels | `audit.jsonl` | Record of the analysis | Until purged |
| Microphone session summary | device name, duration, the same level aggregates, start and end records | `audit.jsonl` | Transparency about every time the microphone was opened | Until purged |
| Configuration | thresholds | `config.json` | Operator settings | Until edited |
| HMAC key | 32 random bytes | `keys/` | Authenticate records | Until deleted |
| Counts of unusable log lines and analysis statistics | `bad_timestamp: 1`, `duplicates: 5` | `audit.jsonl` (scan records) | Show what could not be counted | Until purged |
| Senders of fake sshd journal entries | program name and uid, for example `logger`, `1000` (at most 5 per scan) | `audit.jsonl` | Investigate possible log injection by a local user | Until purged |
| Witness stream id and outcome of each submission | random stream id, position, receipt status, witness record number and time | `state.json`, `audit.jsonl` | Show how far history is independently anchored | Until purged |
| Copies of audit segments repaired by `recover` | the original segment, byte for byte | `quarantine/` | Keep the evidence of an interrupted write | Until you delete it |

## What is never collected

- **Raw audio.** WAV files are read, never copied. Microphone samples are analyzed one window at a time in memory and discarded. Tests check that no file is created during analysis.
- File contents. Only hashes and metadata are kept.
- Passwords or authentication secrets, and attempted usernames for non-existent accounts (unless you opt in).
- Full log lines, message bodies, keystrokes, screen contents, location, or any data from devices or accounts other than this host's.

## What leaves the host

Only when `checkpoint.witness.enabled` is true. Each statement contains: a random stream id, the host label you configured, the newest audit record's segment number, sequence number, HMAC tag and key id, the record format version, and this host's clock time. It contains no findings, file paths, file contents, addresses, usernames or audio. The tag is not readable without the host's key.

The witness keeps every statement it receives, together with its own decisions, in an append-only store that its operator controls. Ask that operator about retention. Deleting statements means deleting the witness store, which also deletes the evidence it exists to keep. **[LEGAL REVIEW]** The host label may identify a machine or its owner. Choose labels accordingly when the witness is run by someone else.

## Who can read it

The monitoring user and root. ClearShield refuses to run if the state directory or its files are readable by group or other users. Anyone you give a JSON report, checkpoint or copy of the audit log to can read what is in it. A checkpoint contains only a segment number, sequence number, tag, key id, time and an optional label.

## Microphone

The microphone is off unless **both** `audio.live.enabled` is true in config.json **and** `--allow-microphone` is given. A session lasts only as long as `--seconds` specifies (at most `audio.live.max_seconds`). Each session writes a start record and an end record. Recording other people's conversations raises legal questions that a level meter does not avoid. Use it only where you are authorized to, and inform the people affected. **[LEGAL REVIEW]**

## Deleting data

| To delete | Do this |
|---|---|
| Old audit history | `python3 clearshield.py rotate`, then `python3 clearshield.py purge --before-segment N`. The purge itself is logged, with the final tag of each deleted segment, so verification still works |
| Everything | Delete the state directory: `rm -r <state-dir>`, which includes `quarantine/`. Delete any checkpoints you copied elsewhere, and ask the witness operator about statements the witness holds |
| Copies kept by `recover` | Delete files in `<state-dir>/quarantine/` once the interruption has been investigated |
| A specific record inside the active segment | Not possible without breaking the chain. Rotate, then purge the segment that contains it |

## Legal considerations

IP addresses and account names can be personal information. Whether and how privacy law applies depends on who runs ClearShield, on whose systems, and for what purpose. This document does not decide that. **[LEGAL REVIEW]** Obtain advice before monitoring systems that other people use, and tell those people that monitoring is in place.
