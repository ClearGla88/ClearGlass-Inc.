"""Append-only SQLite store for STIX 2.1 objects under the ClearGlass profile.

One table holds every version of every object, keyed by (id, version) as
STIX 2.1 §3.6 defines a version. Triggers refuse UPDATE and DELETE, so a
stored assertion can be superseded by a newer version or revoked, but never
rewritten. A bundle is ingested in one transaction: every object in it is
stored, or none is.

SQLite is the deliberate choice for this stage; docs/DATABASE_DECISION.md
records why, the measurements behind it, and when to revisit it.
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Self

from . import ontology as o
from .profile import Finding, Report, canonical_body, validate_bundle, version_key

SCHEMA = """
CREATE TABLE IF NOT EXISTS ingest_log (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    bundle_id   TEXT NOT NULL,
    ingested_at TEXT NOT NULL,
    added       INTEGER NOT NULL,
    unchanged   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stix_version (
    id                TEXT NOT NULL,
    version           TEXT NOT NULL,  -- sortable modified timestamp; '' when unversioned
    type              TEXT NOT NULL,
    created_by_ref    TEXT,
    revoked           INTEGER NOT NULL CHECK (revoked IN (0, 1)),
    relationship_type TEXT,
    source_ref        TEXT,
    target_ref        TEXT,
    confidence        INTEGER,
    sources           TEXT,           -- JSON list of external reference source names
    body              TEXT NOT NULL,  -- the object exactly as ingested, canonical JSON
    body_sha256       TEXT NOT NULL,
    ingest_seq        INTEGER NOT NULL REFERENCES ingest_log (seq),
    PRIMARY KEY (id, version)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS stix_version_by_type ON stix_version (type);

CREATE TRIGGER IF NOT EXISTS stix_version_no_update BEFORE UPDATE ON stix_version
BEGIN SELECT RAISE(ABORT, 'stix_version is append-only'); END;
CREATE TRIGGER IF NOT EXISTS stix_version_no_delete BEFORE DELETE ON stix_version
BEGIN SELECT RAISE(ABORT, 'stix_version is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ingest_log_no_update BEFORE UPDATE ON ingest_log
BEGIN SELECT RAISE(ABORT, 'ingest_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ingest_log_no_delete BEFORE DELETE ON ingest_log
BEGIN SELECT RAISE(ABORT, 'ingest_log is append-only'); END;

-- STIX 2.1 §3.6: the version with the latest modified value is the current
-- state of an object. A revoked current version takes the object out.
CREATE VIEW IF NOT EXISTS current_object AS
SELECT v.* FROM stix_version AS v
WHERE v.version = (SELECT MAX(m.version) FROM stix_version AS m WHERE m.id = v.id)
  AND v.revoked = 0;
"""

# Types that stand as nodes; relationships become edges, sightings and meta
# objects are stored but are not part of the graph.
_NODE_TYPES_SQL = ", ".join(f"'{t}'" for t in sorted(o.NODE_TYPES))


class IngestRejected(Exception):
    """The bundle broke a rule; nothing from it was stored."""

    def __init__(self, report: Report):
        self.report = report
        first = report.errors[0] if report.errors else None
        more = len(report.errors) - 1
        summary = f"{first}" + (f" (and {more} more)" if more > 0 else "") if first else ""
        super().__init__(f"bundle rejected: {summary}")


@dataclass(frozen=True)
class IngestResult:
    bundle_id: str
    added: int
    unchanged: int
    warnings: tuple[Finding, ...]


@dataclass(frozen=True)
class Edge:
    """A current relationship, with the provenance the profile requires."""

    id: str
    relationship_type: str
    source_ref: str
    target_ref: str
    confidence: int
    created_by_ref: str
    sources: tuple[str, ...]

    def as_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "relationship_type": self.relationship_type,
            "source_ref": self.source_ref,
            "target_ref": self.target_ref,
            "confidence": self.confidence,
            "created_by_ref": self.created_by_ref,
            "sources": list(self.sources),
        }


def _utc_now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


class GraphStore:
    """STIX objects in SQLite: append-only, versioned, one bundle per transaction."""

    def __init__(self, path: str | os.PathLike[str] = ":memory:"):
        # isolation_level=None: transactions are opened and closed explicitly.
        self._conn = sqlite3.connect(os.fspath(path), isolation_level=None)
        self._conn.executescript(SCHEMA)

    def close(self) -> None:
        self._conn.close()

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    # --- reads -------------------------------------------------------------

    def has_object(self, object_id: str) -> bool:
        row = self._conn.execute(
            "SELECT 1 FROM stix_version WHERE id = ? LIMIT 1", (object_id,)).fetchone()
        return row is not None

    def get(self, object_id: str) -> dict[str, Any] | None:
        """The current version of an object; None if absent or revoked."""
        row = self._conn.execute(
            "SELECT body FROM current_object WHERE id = ?", (object_id,)).fetchone()
        return json.loads(row[0]) if row else None

    def versions(self, object_id: str) -> list[dict[str, Any]]:
        rows = self._conn.execute(
            "SELECT body FROM stix_version WHERE id = ? ORDER BY version", (object_id,))
        return [json.loads(body) for (body,) in rows]

    def nodes(self) -> dict[str, str]:
        """Current, unrevoked SDOs and SCOs: id -> type."""
        rows = self._conn.execute(
            f"SELECT id, type FROM current_object WHERE type IN ({_NODE_TYPES_SQL})")
        return dict(rows)

    def edges(self) -> list[Edge]:
        """Current, unrevoked relationships (endpoints are not filtered here)."""
        rows = self._conn.execute(
            "SELECT id, relationship_type, source_ref, target_ref, confidence, created_by_ref,"
            " sources FROM current_object WHERE type = 'relationship' ORDER BY id")
        return [Edge(r[0], r[1], r[2], r[3], r[4], r[5], tuple(json.loads(r[6])))
                for r in rows]

    def counts(self) -> dict[str, int]:
        one = self._conn.execute
        return {
            "versions": one("SELECT COUNT(*) FROM stix_version").fetchone()[0],
            "objects": one("SELECT COUNT(DISTINCT id) FROM stix_version").fetchone()[0],
            "current": one("SELECT COUNT(*) FROM current_object").fetchone()[0],
            "bundles": one("SELECT COUNT(*) FROM ingest_log").fetchone()[0],
        }

    # --- ingest ------------------------------------------------------------

    def ingest_file(self, path: str | os.PathLike[str]) -> IngestResult:
        with open(path, encoding="utf-8") as handle:
            return self.ingest(json.load(handle))

    def ingest(self, bundle: Any, *, ingested_at: str | None = None) -> IngestResult:
        """Validate a bundle and store it whole, or raise IngestRejected."""
        conn = self._conn
        conn.execute("BEGIN IMMEDIATE")
        try:
            report = validate_bundle(bundle, is_known=self.has_object)
            if not report.ok:
                raise IngestRejected(report)
            rows, unchanged = self._plan(bundle.get("objects", []), report)
            if not report.ok:
                raise IngestRejected(report)
            cursor = conn.execute(
                "INSERT INTO ingest_log (bundle_id, ingested_at, added, unchanged)"
                " VALUES (?, ?, ?, ?)",
                (bundle["id"], ingested_at or _utc_now(), len(rows), unchanged))
            seq = cursor.lastrowid
            conn.executemany(
                "INSERT INTO stix_version (id, version, type, created_by_ref, revoked,"
                " relationship_type, source_ref, target_ref, confidence, sources, body,"
                " body_sha256, ingest_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [row + (seq,) for row in rows])
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        return IngestResult(bundle["id"], len(rows), unchanged, tuple(report.warnings))

    def _plan(self, objects: list[Mapping[str, Any]], report: Report) -> tuple[list[tuple], int]:
        """Decide what each object adds, applying the STIX 2.1 §3.6 versioning rules.

        Objects are taken in version order, so a bundle may carry several
        versions of one object. Rules are checked against the store and
        against earlier versions in the same bundle.
        """
        history: dict[str, list[tuple[str, str | None, bool, str]]] = {}
        rows: list[tuple] = []
        unchanged = 0
        keyed = sorted(((version_key(obj), obj) for obj in objects),
                       key=lambda pair: (pair[1]["id"], pair[0]))
        for version, obj in keyed:
            oid = obj["id"]
            body = canonical_body(obj)
            sha = hashlib.sha256(body.encode("utf-8")).hexdigest()
            if oid not in history:
                history[oid] = [
                    (row[0], row[1], bool(row[2]), row[3]) for row in self._conn.execute(
                        "SELECT version, created_by_ref, revoked, body_sha256"
                        " FROM stix_version WHERE id = ? ORDER BY version", (oid,))]
            known = history[oid]
            same = [entry for entry in known if entry[0] == version]
            if same:
                if same[0][3] == sha:
                    unchanged += 1
                elif version == "" and obj["type"] in o.SCO_TYPES:
                    report.add("CG-SCO-VARIANT", oid,
                               "differs from the stored copy; the stored copy is kept")
                else:
                    report.add("STIX-VERSION-CONFLICT", oid,
                               "a different object is already stored for this version")
                continue
            creator = obj.get("created_by_ref")
            if any(entry[1] != creator for entry in known):
                report.add("STIX-VERSION-CREATOR", oid,
                           f"stored versions were created by {known[0][1]}, not {creator}")
                continue
            if any(entry[2] and entry[0] < version for entry in known):
                report.add("STIX-REVOKED-FINAL", oid,
                           "the object is revoked; a later version cannot be added")
                continue
            revoked = bool(obj.get("revoked", False))
            known.append((version, creator, revoked, sha))
            sources = sorted({ref["source_name"] for ref in obj.get("external_references", [])
                              if isinstance(ref, Mapping) and "source_name" in ref})
            is_rel = obj["type"] == "relationship"
            rows.append((
                oid, version, obj["type"], creator, int(revoked),
                obj.get("relationship_type") if is_rel else None,
                obj.get("source_ref") if is_rel else None,
                obj.get("target_ref") if is_rel else None,
                obj.get("confidence"),
                json.dumps(sources, ensure_ascii=False),
                body, sha,
            ))
        return rows, unchanged
