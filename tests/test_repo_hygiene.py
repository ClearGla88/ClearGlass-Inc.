"""Tests for tools/repo_hygiene.py.

Credential-shaped strings are assembled at runtime so this file never contains
one literally (and so push-protection scanners have nothing to flag).
"""

from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from tools import repo_hygiene

ROOT = Path(__file__).resolve().parents[1]


def _fake_github_token() -> str:
    return "ghp" + "_" + "A1b2C3d4" * 5


def _fake_google_key() -> str:
    return "AI" + "za" + "Sy" + "x" * 33


class _GitRepo:
    def __init__(self, files: dict[str, bytes | str]):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        for name, content in files.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            data = content.encode("utf-8") if isinstance(content, str) else content
            path.write_bytes(data)
        subprocess.run(["git", "-C", str(self.root), "add", "-A"], check=True)

    def baseline(self, entries: list[dict[str, str]]) -> Path:
        path = self.root / "baseline.json"
        path.write_text(json.dumps({"exceptions": entries}), encoding="utf-8")
        return path

    def public_documents(self, entries: list[dict[str, str]]) -> Path:
        path = self.root / "public_documents.json"
        path.write_text(json.dumps({"documents": entries}), encoding="utf-8")
        return path

    def blocked_paths(self, entries: list[dict[str, str]]) -> Path:
        path = self.root / "blocked_paths.json"
        path.write_text(json.dumps({"paths": entries}), encoding="utf-8")
        return path

    def run(self, baseline: Path | None = None, public_documents: Path | None = None,
            blocked_paths: Path | None = None) -> int:
        args = [
            "--root", str(self.root),
            "--baseline", str(baseline or self.root / "absent.json"),
            "--public-documents", str(public_documents or self.root / "absent-docs.json"),
            "--blocked-paths", str(blocked_paths or self.root / "absent-blocked.json"),
        ]
        return repo_hygiene.main(args)

    def close(self) -> None:
        self._tmp.cleanup()


class RepoHygieneTests(unittest.TestCase):
    def make_repo(self, files: dict[str, bytes | str]) -> _GitRepo:
        repo = _GitRepo(files)
        self.addCleanup(repo.close)
        return repo

    def test_clean_tree_passes(self):
        repo = self.make_repo({"index.html": "<p>ok</p>", ".env.example": "API_KEY=\n", "tool.py": "x = 1\n"})
        self.assertEqual(repo.run(), 0)

    def test_path_rules_flag_forbidden_files(self):
        cases = {
            "notice.eml": "raw-email",
            "__pycache__/mod.cpython-312.pyc": "python-bytecode",
            "node_modules/pkg/index.js": "build-output",
            "target/debug/app": "build-output",
            ".env": "env-file",
            ".env.production": "env-file",
            "deploy.pem": "key-material",
            "infra/terraform.tfstate": "terraform-state",
        }
        for name, rule in cases.items():
            with self.subTest(name=name):
                self.assertEqual([f.rule for f in repo_hygiene.path_findings(name)], [rule])
        self.assertEqual(repo_hygiene.path_findings(".env.growth.example"), [])
        self.assertEqual(repo_hygiene.path_findings("src/main.rs"), [])

    def test_office_documents_are_flagged(self):
        # Regression: personal .docx uploads passed CI twice, because the content
        # rules cannot read inside office files. They now need an explicit listing.
        for name in ("Statement.docx", "plan.DOCX", "old.doc", "sheet.xlsx", "deck.pptx", "letter.pdf", "notes.odt", "memo.rtf"):
            with self.subTest(name=name):
                self.assertEqual([f.rule for f in repo_hygiene.path_findings(name)], ["office-document"])
        for name in ("index.html", "README.md", "logo.png", "docx-guide.html"):
            with self.subTest(name=name):
                self.assertEqual(repo_hygiene.path_findings(name), [])

    def test_camera_media_is_flagged(self):
        # Regression: three phone videos were uploaded to the site root, and the
        # site build publishes .mp4 and images, so each one was public.
        for name in (
            "20260803_001715000_iOS.MP4", "20260302_113047943_iOS.jpg", "IMG_0042.HEIC",
            "VID_20260101_120000.mp4", "PXL_20260101_120000000.jpg", "walkthrough.mov", "clip.m4v",
        ):
            with self.subTest(name=name):
                self.assertEqual([f.rule for f in repo_hygiene.path_findings(name)], ["camera-media"])
        # Site images with chosen names stay allowed.
        for name in ("Logo.png", "icon-512.png", "APT THREAT PIC.jpeg", "assets/hero.webp", "IMG_logo.png"):
            with self.subTest(name=name):
                self.assertEqual(repo_hygiene.path_findings(name), [])

    def test_camera_media_fails_until_an_owner_records_a_reason(self):
        repo = self.make_repo({"index.html": "<p>ok</p>", "20260803_001715000_iOS.MP4": b"\0\0\0\x18ftypmp42"})
        self.assertEqual(repo.run(), 1)
        baseline = repo.baseline(
            [{"path": "20260803_001715000_iOS.MP4", "rule": "camera-media", "reason": "public on purpose"}]
        )
        self.assertEqual(repo.run(baseline), 0)

    def test_unlisted_office_document_fails(self):
        repo = self.make_repo({"index.html": "<p>ok</p>", "plan.docx": b"PK\x03\x04"})
        self.assertEqual(repo.run(), 1)

    def test_listed_office_document_passes(self):
        repo = self.make_repo({"brochure.pdf": b"%PDF-1.7"})
        docs = repo.public_documents([{"path": "brochure.pdf", "reason": "Public product brochure"}])
        self.assertEqual(repo.run(public_documents=docs), 0)

    def test_stale_public_document_entry_fails(self):
        repo = self.make_repo({"index.html": "<p>ok</p>"})
        docs = repo.public_documents([{"path": "gone.docx", "reason": "was public"}])
        self.assertEqual(repo.run(public_documents=docs), 1)

    def test_blocked_path_fails_when_tracked(self):
        # Regression: a personal page removed at the owner's request was uploaded
        # again, byte for byte. A blocked filename fails CI if it ever returns.
        repo = self.make_repo({"index.html": "<p>ok</p>", "Receipt.html": "<p>personal</p>"})
        blocked = repo.blocked_paths([{"path": "Receipt.html", "reason": "personal document"}])
        self.assertEqual(repo.run(blocked_paths=blocked), 1)
        self.assertEqual(
            [f.rule for f in repo_hygiene.blocked_findings(["index.html", "Receipt.html"], {"Receipt.html": "x"})],
            ["blocked-path"],
        )

    def test_blocked_path_absent_passes_and_never_goes_stale(self):
        repo = self.make_repo({"index.html": "<p>ok</p>"})
        blocked = repo.blocked_paths([{"path": "Receipt.html", "reason": "personal document"}])
        self.assertEqual(repo.run(blocked_paths=blocked), 0)

    def test_blocked_path_entry_requires_a_reason(self):
        repo = self.make_repo({"index.html": "<p>ok</p>"})
        blocked = repo.blocked_paths([{"path": "Receipt.html", "reason": " "}])
        self.assertEqual(repo.run(blocked_paths=blocked), 2)

    def test_public_document_entry_requires_a_reason(self):
        repo = self.make_repo({"brochure.pdf": b"%PDF-1.7"})
        docs = repo.public_documents([{"path": "brochure.pdf", "reason": ""}])
        self.assertEqual(repo.run(public_documents=docs), 2)

    def test_credential_is_reported_without_its_value(self):
        token = _fake_github_token()
        repo = self.make_repo({"config.js": f"const t = '{token}';\n"})
        findings = repo_hygiene.scan(repo.root, ["config.js"])
        self.assertEqual([(f.rule, f.line) for f in findings], [("github-token", 1)])
        self.assertNotIn(token, findings[0].render())
        self.assertEqual(repo.run(), 1)

    def test_key_embedded_in_base64_blob_is_not_flagged(self):
        blob = "data:video/mp4;base64," + "Q" * 40 + _fake_google_key() + "Q" * 40
        repo = self.make_repo({"film.html": f'<video src="{blob}"></video>\n'})
        self.assertEqual(repo_hygiene.scan(repo.root, ["film.html"]), [])

    def test_standalone_google_key_is_flagged(self):
        repo = self.make_repo({"maps.js": f'const key = "{_fake_google_key()}";\n'})
        self.assertEqual([f.rule for f in repo_hygiene.scan(repo.root, ["maps.js"])], ["google-api-key"])

    def test_binary_files_are_not_content_scanned(self):
        repo = self.make_repo({"clip.bin": b"\0\0" + _fake_github_token().encode()})
        self.assertEqual(repo_hygiene.content_findings(repo.root, "clip.bin"), [])

    def test_baseline_suppresses_listed_finding_only(self):
        repo = self.make_repo({"old.eml": "From: a\n", "new.eml": "From: b\n"})
        baseline = repo.baseline([{"path": "old.eml", "rule": "raw-email", "reason": "pending owner decision"}])
        self.assertEqual(repo.run(baseline), 1)
        (repo.root / "new.eml").unlink()
        subprocess.run(["git", "-C", str(repo.root), "rm", "-q", "--cached", "new.eml"], check=True)
        self.assertEqual(repo.run(baseline), 0)

    def test_stale_baseline_entry_fails(self):
        repo = self.make_repo({"index.html": "<p>ok</p>"})
        baseline = repo.baseline([{"path": "gone.eml", "rule": "raw-email", "reason": "already removed"}])
        self.assertEqual(repo.run(baseline), 1)

    def test_baseline_entries_require_a_reason(self):
        repo = self.make_repo({"old.eml": "From: a\n"})
        baseline = repo.baseline([{"path": "old.eml", "rule": "raw-email", "reason": " "}])
        self.assertEqual(repo.run(baseline), 2)

    def test_repository_passes_with_committed_baseline(self):
        """Gate: the real tree has no findings beyond the reviewed baseline."""
        self.assertEqual(repo_hygiene.main(["--root", str(ROOT)]), 0)


if __name__ == "__main__":
    unittest.main()
