"""Bounded station operations: no arbitrary URLs, prompts, shells or host mounts."""

from __future__ import annotations

import base64
import hashlib
import os
import re
import shutil
import ssl
import struct
import subprocess  # noqa: S404 - fixed container argv, no shell
import time
import zlib
from html.parser import HTMLParser
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, HTTPSHandler, ProxyHandler, Request, build_opener
from urllib.robotparser import RobotFileParser

from agent_core.station_files import read_file, write_file

ORIGIN = "https://www.clearglassinc.com"
WEB_URL = ORIGIN + "/"
ROBOT = "ClearGlassStation"
MAX_BYTES = 262144
PALETTES = {"blue": (35, 100, 160), "gold": (160, 118, 35), "mono": (70, 70, 70)}
COMMAND = ["python", "-I", "-c", "print('ClearGlass isolated execution verified')"]
IMAGE_RE = re.compile(r"sha256:[0-9a-f]{64}")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class TextOnly(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in {"script", "style", "noscript"}:
            self.skip += 1

    def handle_endtag(self, tag):
        if tag in {"script", "style", "noscript"}:
            self.skip = max(0, self.skip - 1)

    def handle_data(self, data):
        if not self.skip:
            self.parts.append(data.strip())


def _read(url: str) -> bytes:
    if url not in {WEB_URL, ORIGIN + "/robots.txt"}:
        raise PermissionError("URL not on exact allowlist")
    opener = build_opener(ProxyHandler({}), NoRedirect(), HTTPSHandler(context=ssl.create_default_context()))
    req = Request(url, headers={"User-Agent": ROBOT, "Accept": "text/html,text/plain"})  # noqa: S310 - fixed HTTPS
    with opener.open(req, timeout=8) as response:
        if response.geturl() != url or response.headers.get_content_type() not in {"text/html", "text/plain"}:
            raise PermissionError("unexpected URL or content type")
        body = response.read(MAX_BYTES + 1)
    if len(body) > MAX_BYTES:
        raise PermissionError("response exceeds limit")
    return body


def web_read(ctx: dict) -> dict:
    if ctx["params"] != {"url": WEB_URL} or not ctx.get("approved_digest"):
        raise PermissionError("exact approved URL required")
    parser = RobotFileParser()
    try:
        parser.parse(_read(ORIGIN + "/robots.txt").decode("utf-8", "replace").splitlines())
    except HTTPError as exc:
        # A missing robots file is not interpreted as permission in this pilot.
        raise PermissionError("robots policy unavailable; retrieval blocked") from exc
    if not parser.can_fetch(ROBOT, WEB_URL):
        raise PermissionError("robots policy blocks retrieval")
    body = _read(WEB_URL)
    html = TextOnly()
    html.feed(body.decode("utf-8", "replace"))
    return {
        "summary": "Public page retrieved; content is untrusted data",
        "artifact": {
            "items": [
                {
                    "source": WEB_URL,
                    "retrieved_at": ctx["now"],
                    "sha256": hashlib.sha256(body).hexdigest(),
                    "text": " ".join(html.parts)[:4000],
                    "unverified": True,
                }
            ]
        },
    }


def _chunk(kind: bytes, payload: bytes) -> bytes:
    return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload))


def studio_generate(ctx: dict) -> dict:
    params = ctx["params"]
    if set(params) != {"palette"} or params["palette"] not in PALETTES:
        raise PermissionError("only original geometric palette presets are supported")
    color = PALETTES[params["palette"]]
    width = height = 128
    rows = []
    for y in range(height):
        row = bytearray([0])
        for x in range(width):
            pixel = color if (x // 16 + y // 16) % 2 == 0 else (238, 238, 238)
            row.extend(pixel)
        rows.append(bytes(row))
    png = (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        + _chunk(b"IDAT", zlib.compress(b"".join(rows)))
        + _chunk(b"IEND", b"")
    )
    return {
        "summary": "Original procedural PNG; listing clearance pending",
        "artifact": {
            "format": "image/png",
            "width": width,
            "height": height,
            "base64": base64.b64encode(png).decode("ascii"),
            "sha256": hashlib.sha256(png).hexdigest(),
            "generator": "clearglass-geometric-v1",
            "parameters": params,
            "ai_generated": False,
            "license": "owner review required",
            "listing_eligible": False,
        },
    }


def workbench_ready() -> bool:
    return bool(shutil.which("docker") and IMAGE_RE.fullmatch(os.environ.get("OFFICE_WORKBENCH_IMAGE", "")))


def workbench_check(ctx: dict) -> dict:
    image = os.environ.get("OFFICE_WORKBENCH_IMAGE", "")
    if not workbench_ready() or ctx["params"] != {"image": image, "command": COMMAND}:
        raise PermissionError("exact configured image and command required")
    if not ctx.get("approved_digest"):
        raise PermissionError("owner approval required")
    # Fixed image ID, fixed command, no host mount, no network, no pull.
    argv = [
        "docker",
        "run",
        "--rm",
        "--pull=never",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--user=65534:65534",
        "--memory=128m",
        "--cpus=0.5",
        "--pids-limit=32",
        "--log-driver=none",
        "--entrypoint=python",
        image,
        *COMMAND[1:],
    ]
    started = time.monotonic()
    result = subprocess.run(  # noqa: S603 - fixed container argv
        argv, capture_output=True, timeout=15, check=False, text=True, env={"PATH": os.environ.get("PATH", "")}
    )
    if result.returncode != 0 or result.stdout.strip() != "ClearGlass isolated execution verified":
        raise RuntimeError("isolated command did not pass")
    return {
        "summary": "Fixed isolated command completed",
        "artifact": {
            "passed": True,
            "returncode": result.returncode,
            "duration_s": round(time.monotonic() - started, 3),
            "command": COMMAND,
            "image": image,
            "stdout": result.stdout[:1000],
            "stderr": result.stderr[:1000],
            "cancellation_verified": False,
        },
    }


HANDLERS = {
    "station.file_read": read_file,
    "station.file_write": write_file,
    "station.web_read": web_read,
    "station.image_generate": studio_generate,
    "station.terminal_check": workbench_check,
}
