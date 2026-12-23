"""Release contracts for the static AEGIS interface; run with unittest or pytest."""
import gzip
from html.parser import HTMLParser
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]

sys.path.insert(0, str(ROOT / "website"))
import build  # noqa: E402


class Elements(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.tags = []
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        self.tags.append((tag, dict(attrs)))


class AegisContracts(unittest.TestCase):
    def test_generated_home_wires_flags_and_local_assets(self):
        tags = Elements(build.render()).tags
        body = next(a for tag, a in tags if tag == "body")
        self.assertEqual(set(body["data-aegis"].split()), {"glass", "lighting", "motion", "radar", "telemetry"})
        assets = [a.get("src", a.get("href", "")) for _, a in tags]
        for path in ("assets/site/js/aegis.js", "assets/site/css/aegis.css"):
            self.assertEqual(assets.count(path), 1)
            self.assertTrue((ROOT / path).is_file())

    def test_mission_links_work_without_javascript(self):
        tags = Elements((ROOT / "mission-control.html").read_text(encoding="utf-8")).tags
        cards = [a for tag, a in tags if tag == "article" and "data-category" in a]
        self.assertGreaterEqual(len({a["data-category"] for a in cards}), 2)
        links = {a.get("href") for tag, a in tags if tag == "a"}
        for route in ("agentmesh.html", "environmental-cyber-risk.html", "smb-cyber-trust-kit.html"):
            self.assertIn(route, links)
            self.assertTrue((ROOT / route).is_file())
        form = next(a for _, a in tags if a.get("id") == "mission-filters")
        self.assertIn("hidden", form)

    def test_new_runtime_payload_and_api_boundaries(self):
        paths = ("assets/site/js/aegis.js", "assets/site/css/aegis.css", "assets/js/mission-control.js")
        size = 0
        for path in paths:
            source = (ROOT / path).read_bytes()
            size += len(gzip.compress(source, mtime=0))
            if path.endswith(".js"):
                for token in (b".innerHTML", b"document.write(", b"eval(", b"fetch(", b"localStorage"):
                    self.assertNotIn(token, source, path)
        self.assertLessEqual(size, 6144)


if __name__ == "__main__":
    unittest.main()
