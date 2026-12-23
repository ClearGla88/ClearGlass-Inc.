#!/usr/bin/env python3
"""Build the Sentinel Core dataset: the ClearGlass website's own link graph.

Every record in the output is observed in this repository's HTML/JS files, and
each one carries a source reference (path, line, commit) back to the exact
markup it came from. Nothing is sampled, scored by a model, or simulated.

What is extracted, per page, by a deterministic parse (``html.parser``):

* ``links_to``          ``<a href>`` hyperlinks, with the markup context
                         (body, nav, header, footer, or the generated
                         ``cg-related`` block) and an anchor-text excerpt
* ``loads_script``      ``<script src>``, recording whether ``integrity`` is set
* ``loads_stylesheet``  ``<link rel="stylesheet">``, likewise
* ``embeds``            ``<iframe src>``
* ``script_references`` ``"*.html"`` string literals in local scripts that pages
                         load (e.g. ``nav.js``). The literal is observed; that it
                         becomes a link at runtime is an inference, so these
                         relationships are marked ``inferred``.

Time comes from git: every commit that touched ``*.html`` is a snapshot, plus
the working tree. Each entity and relationship lists the snapshots it was
observed in. Commit dates are upload dates, not authoring or deploy dates.

Privacy and minimisation:

* A path that appears in history but not in the current tree is withheld from
  every snapshot (its name is not written). Files are removed for reasons this
  tool cannot see, including owner privacy requests.
* ``mailto:``/``tel:``/``sms:`` links are counted per page; addresses are never
  stored. External URLs keep scheme, host and path; query strings and
  fragments are dropped.

Usage::

    python3 tools/sentinel_core_graph.py                  # write the dataset
    python3 tools/sentinel_core_graph.py --stdout          # print instead
    python3 tools/sentinel_core_graph.py --repo PATH --output FILE

stdlib only. Set ``SOURCE_DATE_EPOCH`` for a reproducible ``generated_at``.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import posixpath
import re
import subprocess
import sys
from dataclasses import dataclass, field
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit

SCHEMA = "clearglass.sentinel-core.graph"
SCHEMA_VERSION = 1
GENERATOR_VERSION = "1.0.0"
DEFAULT_OUTPUT = Path("data/sentinel-core/site-graph.json")
REPOSITORY = "ClearGla88/ClearGlass-Inc."
SITE_HOSTS = frozenset({"www.clearglassinc.com", "clearglassinc.com"})
CONTACT_SCHEMES = frozenset({"mailto", "tel", "sms"})
HTML_EXT = (".html", ".htm")
SCRIPT_EXT = (".js", ".mjs")
MAX_EXCERPT = 140
MAX_EVIDENCE = 20
MAX_TEXT_ATTR = 200
HTML_LITERAL = re.compile(r"""["'`]((?:\.{0,2}/)?[A-Za-z0-9_][A-Za-z0-9_./-]*\.html)(?:[#?][^"'`\s]*)?["'`]""")
WS = re.compile(r"\s+")


def _clip(text: str, limit: int) -> str:
    text = WS.sub(" ", text).strip()
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _stable_id(prefix: str, *parts: str) -> str:
    digest = hashlib.sha1("\x1f".join(parts).encode("utf-8")).hexdigest()[:12]
    return f"{prefix}:{digest}"


# ── HTML parsing ────────────────────────────────────────────────────────────

@dataclass
class Ref:
    """One raw reference found in a page, before resolution."""

    kind: str          # anchor | script | stylesheet | iframe
    href: str
    line: int
    context: str = "body"
    text: str = ""
    integrity: bool = False
    rel: str = ""
    target_blank: bool = False


@dataclass
class PageParse:
    title: str = ""
    description: str = ""
    canonical: str = ""
    canonical_line: int = 0
    noindex: bool = False
    topic_href: str = ""
    topic_label: str = ""
    refs: list[Ref] = field(default_factory=list)
    runtime_link_hints: int = 0
    lines: int = 0


class _PageParser(HTMLParser):
    CONTEXT_TAGS = ("nav", "header", "footer")

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.out = PageParse()
        self._ctx = {t: 0 for t in self.CONTEXT_TAGS}
        self._related = False
        self._crumb_depth = 0
        self._crumb_links: list[tuple[str, str]] = []
        self._anchor: Ref | None = None
        self._anchor_text: list[str] = []
        self._in_title = False
        self._title_done = False
        self._title_parts: list[str] = []
        self._inline_script = False

    # context -------------------------------------------------------------
    def _context(self) -> str:
        if self._related:
            return "related_block"
        for tag in self.CONTEXT_TAGS:
            if self._ctx[tag]:
                return tag
        return "body"

    def handle_comment(self, data: str) -> None:
        marker = data.strip()
        if marker == "cg-related:start":
            self._related = True
        elif marker == "cg-related:end":
            self._related = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a = {k.lower(): (v or "") for k, v in attrs}
        line = self.getpos()[0]
        if tag in self._ctx:
            self._ctx[tag] += 1
        if tag == "p" and "cgr-crumb" in a.get("class", "").split():
            self._crumb_depth = 1
            self._crumb_links = []
        if tag == "a":
            self._close_anchor()
            href = a.get("href")
            if href is not None:
                self._anchor = Ref(
                    kind="anchor", href=href.strip(), line=line, context=self._context(),
                    rel=_clip(a.get("rel", ""), 60), target_blank=a.get("target", "").lower() == "_blank",
                )
                self._anchor_text = []
        elif tag == "script":
            src = a.get("src")
            if src:
                self.out.refs.append(Ref("script", src.strip(), line, self._context(), integrity=bool(a.get("integrity"))))
            else:
                self._inline_script = True
        elif tag == "link":
            rels = a.get("rel", "").lower().split()
            href = a.get("href", "").strip()
            if "stylesheet" in rels and href:
                self.out.refs.append(Ref("stylesheet", href, line, self._context(), integrity=bool(a.get("integrity"))))
            elif "canonical" in rels and href and not self.out.canonical:
                self.out.canonical, self.out.canonical_line = href, line
        elif tag == "iframe" and a.get("src"):
            self.out.refs.append(Ref("iframe", a["src"].strip(), line, self._context()))
        elif tag == "title" and not self._title_done:
            self._in_title = True
        elif tag == "meta":
            name = a.get("name", "").lower()
            if name == "description" and not self.out.description:
                self.out.description = _clip(a.get("content", ""), MAX_TEXT_ATTR)
            elif name == "robots" and "noindex" in a.get("content", "").lower():
                self.out.noindex = True

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        if tag in self._ctx or tag == "a":
            self.handle_endtag(tag)

    def handle_endtag(self, tag: str) -> None:
        if tag in self._ctx and self._ctx[tag]:
            self._ctx[tag] -= 1
        if tag == "a":
            self._close_anchor()
        elif tag == "p" and self._crumb_depth:
            self._crumb_depth = 0
            if len(self._crumb_links) >= 2 and not self.out.topic_href:
                self.out.topic_href, self.out.topic_label = self._crumb_links[1]
        elif tag == "title" and self._in_title:
            self._in_title = False
            self._title_done = True
            self.out.title = _clip("".join(self._title_parts), MAX_TEXT_ATTR)
        elif tag == "script":
            self._inline_script = False

    def handle_data(self, data: str) -> None:
        if self._anchor is not None:
            self._anchor_text.append(data)
        if self._in_title:
            self._title_parts.append(data)
        if self._inline_script:
            self.out.runtime_link_hints += len(HTML_LITERAL.findall(data))

    def _close_anchor(self) -> None:
        if self._anchor is None:
            return
        self._anchor.text = _clip(" ".join(self._anchor_text), MAX_EXCERPT)
        if self._crumb_depth:
            self._crumb_links.append((self._anchor.href, self._anchor.text))
        self.out.refs.append(self._anchor)
        self._anchor = None
        self._anchor_text = []

    def close(self) -> None:
        super().close()
        self._close_anchor()


def parse_page(text: str) -> PageParse:
    parser = _PageParser()
    try:
        parser.feed(text)
        parser.close()
    except Exception:  # noqa: BLE001 - html.parser is lenient; keep what was parsed
        pass
    parser.out.lines = text.count("\n") + 1
    return parser.out


def scan_script(text: str) -> list[tuple[str, int]]:
    """Return ``(literal, line)`` for every ``*.html`` string literal in a script."""
    found = []
    for match in HTML_LITERAL.finditer(text):
        found.append((match.group(1), text.count("\n", 0, match.start()) + 1))
    return found


# ── URL resolution ──────────────────────────────────────────────────────────

def _type_for(path: str) -> str:
    lower = path.lower()
    if lower.endswith(HTML_EXT):
        return "page"
    if lower.endswith(SCRIPT_EXT):
        return "script"
    if lower.endswith(".css"):
        return "stylesheet"
    return "file"


@dataclass
class Resolved:
    kind: str                 # internal | external | contact | fragment | javascript | other
    target: str = ""          # entity id
    path: str = ""
    case_match: str = ""
    insecure: bool = False
    url: str = ""


def resolve(href: str, page_path: str, files: frozenset[str], lower_map: dict[str, str]) -> Resolved:
    href = href.strip()
    if not href or href.startswith("#"):
        return Resolved("fragment")
    try:
        parts = urlsplit(href)
    except ValueError:
        return Resolved("other")
    scheme = parts.scheme.lower()
    if scheme in CONTACT_SCHEMES:
        return Resolved("contact")
    if scheme == "javascript":
        return Resolved("javascript")
    if scheme and scheme not in ("http", "https"):
        return Resolved("other")
    host = (parts.hostname or "").lower()
    if scheme or href.startswith("//"):
        if host not in SITE_HOSTS:
            if not host:
                return Resolved("other")
            url = f"{scheme or 'https'}://{host}{parts.path or '/'}"
            return Resolved("external", f"ext:{host}", insecure=scheme == "http", url=_clip(url, MAX_TEXT_ATTR))
        raw_path = parts.path or "/"
    else:
        raw_path = parts.path
        if not raw_path:
            return Resolved("internal", f"page:{page_path}", path=page_path)  # "?q" / "" = same page
    raw_path = unquote(raw_path)
    joined = raw_path.lstrip("/") if raw_path.startswith("/") else posixpath.join(posixpath.dirname(page_path), raw_path)
    if raw_path.endswith("/") or joined in ("", "."):
        joined = posixpath.join(joined, "index.html")
    norm = posixpath.normpath(joined)
    if norm.startswith(".."):
        return Resolved("internal", f"missing:{norm}", path=norm)
    candidates = [norm]
    if not posixpath.splitext(norm)[1]:
        candidates += [norm + ".html", posixpath.join(norm, "index.html")]
    for cand in candidates:
        if cand in files:
            return Resolved("internal", f"{_type_for(cand)}:{cand}", path=cand)
    for cand in candidates:
        hit = lower_map.get(cand.lower())
        if hit:
            return Resolved("internal", f"missing:{norm}", path=norm, case_match=hit)
    return Resolved("internal", f"missing:{norm}", path=norm)


# ── git access ──────────────────────────────────────────────────────────────

class Git:
    def __init__(self, repo: Path) -> None:
        self.repo = repo
        self._blobs: dict[str, str] = {}

    def run(self, *args: str) -> str:
        return subprocess.run(
            ["git", "-C", str(self.repo), *args], check=True, capture_output=True, text=True,
            encoding="utf-8", errors="replace",
        ).stdout

    def tree(self, commit: str) -> dict[str, str]:
        out = self.run("ls-tree", "-r", "-z", "--full-tree", commit)
        files = {}
        for row in out.split("\0"):
            if not row:
                continue
            meta, path = row.split("\t", 1)
            _mode, kind, sha = meta.split()
            if kind == "blob":
                files[path] = sha
        return files

    def blob(self, sha: str) -> str:
        if sha not in self._blobs:
            raw = subprocess.run(["git", "-C", str(self.repo), "cat-file", "blob", sha], check=True, capture_output=True).stdout
            self._blobs[sha] = raw.decode("utf-8", errors="replace")
        return self._blobs[sha]


@dataclass
class Snapshot:
    index: int
    id: str
    commit: str
    date: str
    label: str
    files: dict[str, str]          # path -> blob sha ("" = read from disk)
    working_tree: bool = False


def collect_snapshots(git: Git) -> list[Snapshot]:
    head = git.run("rev-parse", "HEAD").strip()
    log = git.run("log", "--reverse", "--format=%H%x09%cI%x09%s", "--", "*.html", "*.htm")
    snaps: list[Snapshot] = []
    for row in log.splitlines():
        sha, date, subject = row.split("\t", 2)
        snaps.append(Snapshot(len(snaps), sha[:7], sha, date, _clip(subject, 90), git.tree(sha)))
    status = git.run("status", "--porcelain", "--untracked-files=all", "--", "*.html", "*.htm", "*.js", "*.mjs", "*.css")
    tracked = git.run("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0")
    disk = {p: "" for p in tracked if p and (git.repo / p).is_file()}
    head_date = git.run("show", "-s", "--format=%cI", "HEAD").strip()
    if status.strip():
        label = "Working tree (uncommitted changes)"
        snaps.append(Snapshot(len(snaps), "worktree", head, datetime.now(timezone.utc).isoformat(timespec="seconds"), label, disk, True))
    elif not snaps or snaps[-1].commit != head:
        subject = git.run("show", "-s", "--format=%s", "HEAD").strip()
        snaps.append(Snapshot(len(snaps), head[:7], head, head_date, _clip(subject, 90), disk, True))
    else:
        snaps[-1].files, snaps[-1].working_tree = disk, True
    return snaps


def last_commit_per_path(git: Git) -> dict[str, tuple[str, str]]:
    out = git.run("log", "--format=\x1e%H\t%cI", "--name-only", "--", "*.html", "*.htm", "*.js", "*.mjs")
    seen: dict[str, tuple[str, str]] = {}
    for block in out.split("\x1e"):
        lines = [ln for ln in block.splitlines() if ln.strip()]
        if not lines:
            continue
        sha, date = lines[0].split("\t")
        for path in lines[1:]:
            seen.setdefault(path, (sha, date))
    return seen


# ── graph assembly ──────────────────────────────────────────────────────────

class Builder:
    def __init__(self, git: Git, snapshots: list[Snapshot]) -> None:
        self.git = git
        self.snaps = snapshots
        self.entities: dict[str, dict] = {}
        self.rels: dict[tuple[str, str, str], dict] = {}
        self._parsed: dict[str, PageParse] = {}
        self._scripts: dict[str, list[tuple[str, int]]] = {}
        current = snapshots[-1].files
        historic = {p for s in snapshots[:-1] for p in s.files}
        self.withheld = {p for p in historic - set(current) if p.lower().endswith(HTML_EXT + SCRIPT_EXT + (".css",))}
        self.contact_links = 0
        self.dropped_withheld_refs = 0

    def _text(self, snap: Snapshot, path: str) -> str:
        sha = snap.files[path]
        if sha:
            return self.git.blob(sha)
        return (self.git.repo / path).read_text(encoding="utf-8", errors="replace")

    def _key(self, snap: Snapshot, path: str) -> str:
        return snap.files[path] or f"disk:{path}"

    def _entity(self, eid: str, etype: str, label: str, snap: int, status: str = "observed") -> dict:
        ent = self.entities.get(eid)
        if ent is None:
            ent = self.entities[eid] = {"id": eid, "type": etype, "label": label, "status": status, "attrs": {}, "seen": set()}
        ent["seen"].add(snap)
        return ent

    def _rel(self, src: str, tgt: str, rtype: str, snap: Snapshot, evidence: dict, status: str = "observed") -> None:
        key = (src, tgt, rtype)
        rel = self.rels.get(key)
        if rel is None:
            rel = self.rels[key] = {
                "id": _stable_id("r", src, tgt, rtype), "source": src, "target": tgt, "type": rtype,
                "status": status, "seen": set(), "_ev": {},
            }
        rel["seen"].add(snap.index)
        rel["_ev"].setdefault(snap.index, []).append(evidence)

    def _target_entity(self, res: Resolved, snap: Snapshot, files: frozenset[str]) -> str | None:
        tid = res.target
        if res.kind == "external":
            self._entity(tid, "external_host", tid[4:], snap.index)
            return tid
        if res.path in self.withheld or (res.case_match and res.case_match in self.withheld):
            self.dropped_withheld_refs += 1
            return None
        if tid.startswith("missing:"):
            ent = self._entity(tid, "missing_target", res.path, snap.index, status="inferred")
            ent["attrs"]["expected_kind"] = _type_for(res.path)
            ent["attrs"]["case_insensitive_match"] = res.case_match or None
            return tid
        etype = tid.split(":", 1)[0]
        self._entity(tid, etype, res.path, snap.index)
        return tid

    def run(self) -> None:
        for snap in self.snaps:
            files = frozenset(p for p in snap.files if p not in self.withheld)
            lower_map = {p.lower(): p for p in files}
            pages = sorted(p for p in files if p.lower().endswith(HTML_EXT))
            loaded_scripts: dict[str, None] = {}
            for path in pages:
                key = self._key(snap, path)
                if key not in self._parsed:
                    self._parsed[key] = parse_page(self._text(snap, path))
                parsed = self._parsed[key]
                pid = f"page:{path}"
                page = self._entity(pid, "page", path, snap.index)
                contact = in_page = 0
                js_lines: list[int] = []
                for ref in parsed.refs:
                    res = resolve(ref.href, path, files, lower_map)
                    if res.kind == "contact":
                        contact += 1
                        continue
                    if res.kind == "fragment":
                        in_page += 1
                        continue
                    if res.kind == "javascript":
                        js_lines.append(ref.line)
                        continue
                    if res.kind == "other":
                        continue
                    tid = self._target_entity(res, snap, files)
                    if tid is None:
                        continue
                    rtype = {"anchor": "links_to", "script": "loads_script", "stylesheet": "loads_stylesheet", "iframe": "embeds"}[ref.kind]
                    ev = {
                        "id": _stable_id("e", snap.commit, path, str(ref.line), ref.href, rtype),
                        "line": ref.line, "context": ref.context, "href": _clip(ref.href, MAX_TEXT_ATTR),
                    }
                    if ref.kind == "anchor":
                        ev["excerpt"] = ref.text
                        if ref.target_blank:
                            ev["target_blank"] = True
                            ev["rel"] = ref.rel
                    if ref.kind in ("script", "stylesheet"):
                        ev["integrity"] = ref.integrity
                    if res.insecure:
                        ev["insecure_scheme"] = True
                    if res.case_match:
                        ev["case_insensitive_match"] = res.case_match
                    if res.url:
                        ev["url"] = res.url
                    self._rel(pid, tid, rtype, snap, ev)
                    if rtype == "loads_script" and tid.startswith("script:"):
                        loaded_scripts[tid[7:]] = None
                if snap is self.snaps[-1] or not page["attrs"]:
                    canonical = parsed.canonical
                    page["attrs"] = {
                        "title": parsed.title or None,
                        "description": parsed.description or None,
                        "canonical": _clip(canonical, MAX_TEXT_ATTR) if canonical else None,
                        "canonical_line": parsed.canonical_line or None,
                        "noindex": parsed.noindex,
                        "declared_topic": parsed.topic_label or None,
                        "declared_topic_href": parsed.topic_href or None,
                        "lines": parsed.lines,
                        "contact_links": contact,
                        "in_page_anchors": in_page,
                        "javascript_hrefs": len(js_lines),
                        "javascript_href_lines": js_lines[:MAX_EVIDENCE],
                        "runtime_link_hints": parsed.runtime_link_hints,
                    }
                if snap is self.snaps[-1]:
                    self.contact_links += contact
            for script in sorted(loaded_scripts):
                key = self._key(snap, script)
                if key not in self._scripts:
                    self._scripts[key] = scan_script(self._text(snap, script))
                sid = f"script:{script}"
                for literal, line in self._scripts[key]:
                    res = resolve(literal, "index.html", files, lower_map)  # runtime URLs resolve against root pages
                    if res.kind != "internal":
                        continue
                    tid = self._target_entity(res, snap, files)
                    if tid is None or tid == sid:
                        continue
                    ev = {
                        "id": _stable_id("e", snap.commit, script, str(line), literal, "script_references"),
                        "line": line, "context": "script_literal", "href": _clip(literal, MAX_TEXT_ATTR),
                    }
                    self._rel(sid, tid, "script_references", snap, ev, status="inferred")

    def document(self, generated_at: str) -> dict:
        last_commit = last_commit_per_path(self.git)
        entities = []
        for eid in sorted(self.entities):
            ent = self.entities[eid]
            if ent["type"] in ("page", "script"):
                path = ent["label"]
                sha, date = last_commit.get(path, (None, None))
                ent["attrs"]["last_commit"] = sha
                ent["attrs"]["last_commit_date"] = date
            entities.append({**ent, "seen": sorted(ent["seen"])})
        relationships = []
        for key in sorted(self.rels, key=lambda k: self.rels[k]["id"]):
            rel = self.rels[key]
            last = max(rel["_ev"])
            ev = rel["_ev"][last]
            relationships.append({
                "id": rel["id"], "source": rel["source"], "target": rel["target"], "type": rel["type"],
                "status": rel["status"], "weight": len(ev), "seen": sorted(rel["seen"]),
                "evidence_snapshot": last, "evidence_total": len(ev), "evidence": ev[:MAX_EVIDENCE],
            })
        current = self.snaps[-1]
        return {
            "schema": SCHEMA,
            "schema_version": SCHEMA_VERSION,
            "dataset": {
                "id": "clearglass-site-graph",
                "title": "ClearGlass website link graph",
                "kind": "observed",
                "description": "Pages, scripts, stylesheets, files and external hosts referenced by this repository's HTML, with every relationship traced to a source line.",
                "generated_at": generated_at,
                "generator": {"name": "tools/sentinel_core_graph.py", "version": GENERATOR_VERSION},
                "source": {
                    "repository": REPOSITORY,
                    "commit": current.commit,
                    "working_tree_dirty": current.id == "worktree",
                    "blob_url_template": f"https://github.com/{REPOSITORY}/blob/{{commit}}/{{path}}#L{{line}}",
                },
                "graph_model": {
                    "directed": True,
                    "multigraph": "relationships are unique per (source, target, type); repeat occurrences are evidence items and the weight",
                    "self_loops": "recorded when a page links to itself; excluded from analytics",
                    "weight": "number of occurrences (anchors or tags) in the evidence snapshot; repeat occurrences on one page are not independent",
                    "evidence_location": "each evidence item is a line in the relationship's source file at the commit of snapshots[evidence_snapshot]",
                },
                "method": "Static parse of committed HTML with Python html.parser; script_references from a string-literal pattern in local scripts that pages load. Snapshots are the commits that touched *.html plus the working tree.",
                "limitations": [
                    "Links created at runtime by JavaScript are not captured, except *.html string literals in local scripts (script_references, marked inferred).",
                    "Snapshot dates are git commit dates (upload dates), not authoring, publication or deploy dates.",
                    "All records come from one source (this repository). Independent corroboration is not possible; repeat anchors and reciprocal links are not corroboration.",
                    "Resolution follows GitHub Pages rules (case-sensitive paths, directory index.html, extensionless .html). Redirect rules and server configuration are not evaluated.",
                    f"Evidence keeps at most {MAX_EVIDENCE} occurrences per relationship; weight and evidence_total count all of them.",
                ],
                "privacy": {
                    "withheld_historical_paths": len(self.withheld),
                    "withheld_reference_count": self.dropped_withheld_refs,
                    "withheld_rule": "Paths present in history but absent from the current tree are omitted from every snapshot and not named.",
                    "contact_links_current": self.contact_links,
                    "contact_rule": "mailto:/tel:/sms: links are counted per page; addresses are not stored.",
                    "external_url_rule": "External URLs keep scheme, host and path; query strings and fragments are dropped.",
                },
            },
            "snapshots": [
                {"index": s.index, "id": s.id, "commit": s.commit, "date": s.date, "label": s.label,
                 "pages": sum(1 for p in s.files if p.lower().endswith(HTML_EXT) and p not in self.withheld),
                 "working_tree": s.working_tree}
                for s in self.snaps
            ],
            "entities": entities,
            "relationships": relationships,
        }


def generated_timestamp() -> str:
    epoch = os.environ.get("SOURCE_DATE_EPOCH")
    when = datetime.fromtimestamp(int(epoch), timezone.utc) if epoch else datetime.now(timezone.utc)
    return when.isoformat(timespec="seconds").replace("+00:00", "Z")


def build(repo: Path) -> dict:
    git = Git(repo)
    snaps = collect_snapshots(git)
    if not snaps:
        raise SystemExit("no HTML snapshots found")
    builder = Builder(git, snaps)
    builder.run()
    return builder.document(generated_timestamp())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--output", type=Path, default=None, help=f"default: <repo>/{DEFAULT_OUTPUT}")
    parser.add_argument("--stdout", action="store_true")
    args = parser.parse_args(argv)
    doc = build(args.repo)
    text = json.dumps(doc, ensure_ascii=False, separators=(",", ":"), sort_keys=False) + "\n"
    if args.stdout:
        sys.stdout.write(text)
        return 0
    out = args.output or (args.repo / DEFAULT_OUTPUT)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    ents, rels = len(doc["entities"]), len(doc["relationships"])
    print(f"wrote {out} · {ents} entities · {rels} relationships · {len(doc['snapshots'])} snapshots · {len(text) / 1024:.0f} KiB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
