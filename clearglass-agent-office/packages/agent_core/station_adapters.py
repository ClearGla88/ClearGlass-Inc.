"""Bounded station operations: no arbitrary URLs, prompts, shells or host mounts."""

from __future__ import annotations

import base64
import hashlib
import os
import re
import shutil
import struct
import subprocess  # noqa: S404 - fixed container argv, no shell
import time
import uuid
import zlib
from datetime import timedelta
from html.parser import HTMLParser
from urllib.robotparser import RobotFileParser

from agent_core.station_files import read_file, write_file
from agent_core.station_images import png_metadata, screen_prompt
from agent_core.station_web import ROBOT, WEB_URL, approved_url, read_public
from agent_core.util import parse_iso

ORIGIN = WEB_URL.rstrip("/")
DISH_CACHE_KEY = "stations.dish.cache.v1"
PALETTES = {"blue": (35, 100, 160), "gold": (160, 118, 35), "mono": (70, 70, 70)}
COMMAND = ["python", "-I", "-c", "print('ClearGlass isolated execution verified')"]
IMAGE_RE = re.compile(r"sha256:[0-9a-f]{64}")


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
    return read_public(url)


def _fetch(office, url: str, subject: str) -> bytes:
    office.log("system.office", "system", "station.dish.fetch_requested", subject, {"url": url})
    try:
        body = _read(url)
    except Exception as exc:  # noqa: BLE001 - URL attempt must be recorded, then failure propagates
        office.log(
            "system.office", "system", "station.dish.fetch_failed", subject, {"url": url, "error": type(exc).__name__}
        )
        raise
    office.log(
        "system.office",
        "system",
        "station.dish.fetch_succeeded",
        subject,
        {"url": url, "sha256": hashlib.sha256(body).hexdigest(), "bytes": len(body)},
    )
    return body


def web_read(ctx: dict) -> dict:
    params = ctx["params"]
    if set(params) - {"url", "allow_cache"} or not ctx.get("approved_digest"):
        raise PermissionError("exact approved URL required")
    if not isinstance(params.get("allow_cache", False), bool):
        raise PermissionError("allow_cache must be boolean")
    url, host, _ = approved_url(params.get("url"))
    office = ctx["office"]
    subject = ctx.get("task_id") or ctx["approved_digest"][:16]
    with office.store.lock:
        cache = office.store.get_state(DISH_CACHE_KEY, {})
        entry = cache.get(url)
    if params.get("allow_cache") and entry:
        try:
            fresh = parse_iso(entry["retrieved_at"]) + timedelta(minutes=5) > office.clock.now()
        except (KeyError, TypeError, ValueError):
            fresh = False
        if fresh:
            office.log("system.office", "system", "station.dish.cache_hit", subject, {"url": url})
            return {
                "summary": "Cached public page; content is untrusted data",
                "artifact": {"items": [{**entry, "cached": True}]},
            }
    parser = RobotFileParser()
    try:
        robots = _fetch(office, f"https://{host}/robots.txt", subject).decode("utf-8", "replace")
        if robots.lstrip().startswith("<"):
            raise PermissionError("robots policy returned markup")
        parser.parse(robots.splitlines())
    except OSError as exc:
        raise PermissionError("robots policy unavailable; retrieval blocked") from exc
    if not parser.can_fetch(ROBOT, url):
        office.log("system.office", "system", "station.dish.robots_denied", subject, {"url": url})
        raise PermissionError("robots policy blocks retrieval")
    body = _fetch(office, url, subject)
    html = TextOnly()
    html.feed(body.decode("utf-8", "replace"))
    item = {
        "source": url,
        "retrieved_at": office.clock.iso(),
        "sha256": hashlib.sha256(body).hexdigest(),
        "text": " ".join(html.parts)[:4000],
        "unverified": True,
    }
    with office.store.lock:
        cache = office.store.get_state(DISH_CACHE_KEY, {})
        cache[url] = item
        latest = sorted(cache, key=lambda key: cache[key]["retrieved_at"], reverse=True)[:64]
        office.store.set_state(DISH_CACHE_KEY, {key: cache[key] for key in latest})
    return {"summary": "Public page retrieved; content is untrusted data", "artifact": {"items": [item]}}


def _chunk(kind: bytes, payload: bytes) -> bytes:
    return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload))


def studio_generate(ctx: dict) -> dict:
    params = ctx["params"]
    palette = params.get("palette")
    if set(params) - {"palette", "prompt"} or not isinstance(palette, str) or palette not in PALETTES:
        raise PermissionError("only original geometric palette presets are supported")
    prompt = params.get("prompt", f"Original {palette} geometric checkerboard")
    flags = screen_prompt(prompt)
    office = ctx.get("office")
    subject = ctx.get("task_id") or "studio"
    if flags:
        if office:
            office.log("system.office", "system", "station.studio.ip_denied", subject, {"banned_terms": flags})
        raise PermissionError("Studio prompt contains a blocked term; no image or listing clearance")
    color = PALETTES[palette]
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
    provenance = {
        "prompt": prompt,
        "model": "clearglass-geometric-v1",
        "license": "owner review required",
        "sha256": hashlib.sha256(png).hexdigest(),
        "reverse_image_check": "not performed",
        "term_screen": "passed configured terms only",
    }
    if office:
        office.log("system.office", "system", "station.studio.generated", subject, provenance)
    return {
        "summary": "Original procedural PNG; listing clearance pending",
        "artifact": {
            "format": "image/png",
            "width": width,
            "height": height,
            "base64": base64.b64encode(png).decode("ascii"),
            **provenance,
            "generator": "clearglass-geometric-v1",
            "parameters": params,
            "ai_generated": False,
            "listing_eligible": False,
        },
    }


def studio_analyze(ctx: dict) -> dict:
    if set(ctx["params"]) != {"image_base64"}:
        raise PermissionError("exact PNG image_base64 parameter required")
    artifact = png_metadata(ctx["params"]["image_base64"])
    office = ctx.get("office")
    if office:
        office.log("system.office", "system", "station.studio.analyzed", ctx.get("task_id") or "studio", artifact)
    return {"summary": "PNG structure analyzed; no semantic or IP clearance", "artifact": artifact}


def workbench_ready() -> bool:
    return bool(shutil.which("docker") and IMAGE_RE.fullmatch(os.environ.get("OFFICE_WORKBENCH_IMAGE", "")))


def workbench_parameters() -> dict:
    return {
        "image": os.environ.get("OFFICE_WORKBENCH_IMAGE", ""),
        "command": COMMAND,
        "cwd": "/",
        "expected_effect": "Print the fixed verification string inside the isolated container.",
    }


def _workbench_stop_reason(ctx: dict) -> str | None:
    office = ctx.get("office")
    agent = ctx.get("agent")
    if office is None or agent is None:
        return None  # Direct unit tests; production calls always carry governed context.
    from agent_core.station_capabilities import capability_block
    from agent_core.station_console import blocked_reason

    if office.halted:
        return "office emergency stop"
    return blocked_reason(office) or capability_block(office, agent.id, "station.terminal_check")


def workbench_check(ctx: dict) -> dict:
    image = os.environ.get("OFFICE_WORKBENCH_IMAGE", "")
    if not workbench_ready() or ctx["params"] != workbench_parameters():
        raise PermissionError("exact configured image, command, cwd and effect required")
    if not ctx.get("approved_digest"):
        raise PermissionError("owner approval required")
    if reason := _workbench_stop_reason(ctx):
        raise PermissionError(reason)
    docker_path = shutil.which("docker")
    if not docker_path or not os.path.isabs(docker_path):
        raise PermissionError("absolute local Docker executable required")
    # Create a uniquely named sandbox before starting it; no host mounts or network.
    name = "cg-workbench-" + uuid.uuid4().hex
    argv = [
        docker_path,
        "create",
        "--name=" + name,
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
        "--workdir=/",
        "--entrypoint=python",
        image,
        *COMMAND[1:],
    ]
    started = time.monotonic()
    env = {"PATH": os.environ.get("PATH", "")}
    office = ctx.get("office")
    subject = ctx.get("task_id") or name
    proc = None
    stdout = stderr = ""
    returncode = None
    stop_reason = None
    cleanup_ok = False
    try:
        created = subprocess.run(  # noqa: S603 - fixed container argv
            argv, capture_output=True, timeout=5, check=False, text=True, env=env
        )
        if created.returncode != 0:
            returncode = created.returncode
            stdout, stderr = created.stdout, created.stderr
            raise RuntimeError("isolated container creation failed")
        if reason := _workbench_stop_reason(ctx):
            stop_reason = reason
            raise PermissionError(reason)
        proc = subprocess.Popen(  # noqa: S603 - fixed container argv
            [docker_path, "start", "-a", name],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )
        while True:
            stop_reason = _workbench_stop_reason(ctx)
            if stop_reason or time.monotonic() - started >= 15:
                stop_reason = stop_reason or "runtime limit exceeded"
                raise RuntimeError("Workbench stopped: " + stop_reason)
            try:
                stdout, stderr = proc.communicate(timeout=0.1)
                returncode = proc.returncode
                break
            except subprocess.TimeoutExpired:
                continue
        if reason := _workbench_stop_reason(ctx):
            stop_reason = reason
            raise RuntimeError("Workbench stopped: " + reason)
        if returncode != 0 or stdout.strip() != "ClearGlass isolated execution verified":
            raise RuntimeError("isolated command did not pass")
    finally:
        # This may remove only the uniquely named container created for this approved action.
        # A cleanup failure blocks verification and requires operator investigation.
        if proc is not None and proc.poll() is None:
            proc.kill()
            try:
                stdout, stderr = proc.communicate(timeout=1)
                returncode = proc.returncode
            except subprocess.TimeoutExpired:
                pass
        try:
            cleanup = subprocess.run(  # noqa: S603 - generated sandbox name, fixed argv
                [docker_path, "rm", "-f", name], capture_output=True, timeout=2, check=False, text=True, env=env
            )
            cleanup_ok = cleanup.returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            cleanup_ok = False
        if office:
            office.log(
                "system.office",
                "system",
                "station.workbench.outcome",
                subject,
                {
                    "command": COMMAND,
                    "cwd": "/",
                    "stdout": stdout[:1000],
                    "stderr": stderr[:1000],
                    "exit_code": returncode,
                    "duration_s": round(time.monotonic() - started, 3),
                    "stop_reason": stop_reason,
                    "cleanup_confirmed": cleanup_ok,
                },
            )
        if not cleanup_ok:
            raise RuntimeError("Workbench container cleanup not confirmed; operator investigation required")
    return {
        "summary": "Fixed isolated command completed and cleanup confirmed",
        "artifact": {
            "passed": True,
            "returncode": returncode,
            "duration_s": round(time.monotonic() - started, 3),
            **workbench_parameters(),
            "stdout": stdout[:1000],
            "stderr": stderr[:1000],
            "cleanup_confirmed": cleanup_ok,
            "cancellation_verified": False,
        },
    }


HANDLERS = {
    "station.file_read": read_file,
    "station.file_write": write_file,
    "station.web_read": web_read,
    "station.image_generate": studio_generate,
    "station.image_analyze": studio_analyze,
    "station.terminal_check": workbench_check,
}
