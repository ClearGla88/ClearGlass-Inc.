"""Conservative Studio prompt screening and bounded structural PNG analysis."""

from __future__ import annotations

import base64
import hashlib
import os
import struct
import unicodedata
import zlib

from audit_ledger.canonical import find_secrets

MAX_PNG = 524288
SIGNATURE = b"\x89PNG\r\n\x1a\n"


def _normalized(text: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split())


def screen_prompt(prompt: object) -> list[str]:
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 1000:
        raise PermissionError("Studio prompt must be nonempty text of at most 1000 characters")
    if find_secrets(prompt):
        raise PermissionError("Studio prompt contains credential-shaped text")
    # The shipped marker is not a trademark database. Owners configure their own list.
    raw = os.environ.get("OFFICE_STUDIO_BANNED_TERMS", "")
    terms = {"protected brand", *(_normalized(term) for term in raw.split(",") if term.strip())}
    normalized = _normalized(prompt)
    return sorted(term for term in terms if term and term in normalized)


def png_metadata(encoded: object) -> dict:
    if not isinstance(encoded, str) or len(encoded) > (MAX_PNG + 2) // 3 * 4:
        raise PermissionError("PNG input exceeds size limit")
    try:
        raw = base64.b64decode(encoded, validate=True)
    except ValueError as exc:
        raise PermissionError("invalid base64 PNG input") from exc
    if len(raw) > MAX_PNG or not raw.startswith(SIGNATURE):
        raise PermissionError("invalid or oversized PNG input")
    offset = len(SIGNATURE)
    chunks = 0
    width = height = 0
    idat = False
    ended = False
    while offset + 12 <= len(raw):
        length, kind = struct.unpack(">I4s", raw[offset : offset + 8])
        end = offset + 12 + length
        chunks += 1
        if end > len(raw) or chunks > 200:
            raise PermissionError("invalid or excessive PNG chunks")
        payload = raw[offset + 8 : end - 4]
        crc = struct.unpack(">I", raw[end - 4 : end])[0]
        if zlib.crc32(kind + payload) != crc:
            raise PermissionError("PNG chunk checksum failed")
        if chunks == 1:
            if kind != b"IHDR" or length != 13:
                raise PermissionError("PNG header missing")
            width, height, depth, color, compression, filter_method, interlace = struct.unpack(">IIBBBBB", payload)
            valid_depths = {0: (1, 2, 4, 8, 16), 2: (8, 16), 3: (1, 2, 4, 8), 4: (8, 16), 6: (8, 16)}
            if (
                not (1 <= width <= 4096 and 1 <= height <= 4096 and width * height <= 4_194_304)
                or depth not in valid_depths.get(color, ())
                or compression != 0
                or filter_method != 0
                or interlace not in (0, 1)
            ):
                raise PermissionError("unsupported or oversized PNG header")
        elif kind == b"IHDR":
            raise PermissionError("duplicate PNG header")
        if kind == b"IDAT":
            idat = True
        if kind == b"IEND":
            if length != 0 or end != len(raw):
                raise PermissionError("invalid PNG ending")
            ended = True
            break
        offset = end
    if not ended or not idat:
        raise PermissionError("incomplete PNG")
    # No decompression, OCR, semantic classification or visual similarity claim.
    return {
        "format": "image/png",
        "width": width,
        "height": height,
        "bytes": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
        "structural_check": "header and chunk CRCs passed",
        "semantic_analysis": "not performed",
        "reverse_image_check": "not performed",
        "license": "unknown; owner review required",
        "listing_eligible": False,
    }
