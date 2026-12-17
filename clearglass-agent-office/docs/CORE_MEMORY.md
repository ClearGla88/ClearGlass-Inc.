# Core memory pilot

Agents require powered Console, powered Core, explicit station grant, matching
memory.vault tool and matching memory domain permission. This applies to direct
reads/proposals and automatic short-term task summaries, not only governed action
requests. Owners retain authenticated access to inspect managed data.

Each record carries a fact, lesson, decision or preference type; source and
creation date, optional confidence from 0 to 1 (null is unknown), and optional
expiry. Expired records are excluded even when they remain marked approved.
Malformed stored expiry fails closed. Long-term proposals still require owner
approval. The PostgreSQL migration adds columns; the runtime remains SQLite.

Owner POST /memory accepts typed metadata and explicit allow_personal_data.
Owner POST /memory/{id}/revise updates content and metadata with an audit
reason and previous-record digest. Owner POST /memory/{id}/retire clears live
content and removes it from agent visibility. Retire is not physical erasure
of backups, SQLite pages, prior audit records or derived results.

Credential-pattern detection and common contact-data heuristics are not
complete PII/secret classifiers. Do not put personal data into agent tasks
without a separately approved policy. The owner-only consent flag covers
explicit owner writes; agents cannot set it. No automatic approval or external
publication is enabled.
