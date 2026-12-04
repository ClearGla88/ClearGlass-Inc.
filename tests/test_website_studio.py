"""Page-local, dependency-free contracts for the website design studio."""
import gzip
from html.parser import HTMLParser
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
PAGE = ROOT / "website-design-development.html"
CSS = ROOT / "assets/css/website-studio.css"


class PageParser(HTMLParser):
    def __init__(self, text):
        super().__init__()
        self.tags = []
        self.feed(text)

    def handle_starttag(self, tag, attrs):
        self.tags.append((tag, dict(attrs)))


class StudioTests(unittest.TestCase):
    def setUp(self):
        self.html = PAGE.read_text(encoding="utf-8")
        self.css = CSS.read_text(encoding="utf-8")
        self.tags = PageParser(self.html).tags

    def test_static_content_and_navigation(self):
        ids = [a["id"] for _, a in self.tags if "id" in a]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual(sum(t == "h1" for t, _ in self.tags), 1)
        self.assertEqual(sum(t == "section" for t, _ in self.tags), 8)
        links = [a["href"] for t, a in self.tags if t == "a" and "href" in a]
        for href in links:
            if href.startswith("#"):
                self.assertIn(href[1:], ids)
        self.assertIn("mailto:desmond@clearglassinc.com?subject=Website%20engagement", links)
        self.assertFalse(any(t in {"script", "iframe", "img"} for t, _ in self.tags))

    def test_vector_and_metadata(self):
        svg = next(a for t, a in self.tags if t == "svg")
        self.assertEqual(svg["viewbox"], "0 0 480 300")
        self.assertEqual(svg["focusable"], "false")
        self.assertTrue(any(a.get("class") == "specimen" and a.get("aria-hidden") == "true"
                            for _, a in self.tags))
        meta = {a.get("property"): a.get("content") for t, a in self.tags if t == "meta"}
        self.assertEqual(meta["og:image:width"], "1200")
        self.assertEqual(meta["og:image:height"], "630")
        self.assertTrue((ROOT / "assets/site/img/og-card.png").is_file())

    def test_motion_and_budget(self):
        self.assertIn("prefers-reduced-motion: no-preference", self.css)
        self.assertIn("prefers-reduced-motion: reduce", self.css)
        self.assertIn("@supports (animation-timeline: view())", self.css)
        self.assertNotIn("infinite", self.css)
        self.assertNotIn("backdrop-filter", self.css)
        self.assertNotIn("@import", self.css)
        self.assertLess(len(gzip.compress(CSS.read_bytes())), 15 * 1024)
        self.assertLess(PAGE.stat().st_size + CSS.stat().st_size, 150 * 1024)


if __name__ == "__main__":
    unittest.main()
