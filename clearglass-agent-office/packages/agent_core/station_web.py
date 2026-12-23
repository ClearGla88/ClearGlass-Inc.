"""Owner-reviewed Dish HTTPS reads with pinned public IPs and no redirects."""

from __future__ import annotations

import http.client
import ipaddress
import os
import re
import socket
import ssl
from urllib.parse import urlsplit

ORIGIN = "https://www.clearglassinc.com"
WEB_URL = ORIGIN + "/"
ROBOT = "ClearGlassStation"
MAX_BYTES = 262144
LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


def _domains(key: str, default: str = "") -> set[str]:
    return {part.strip().lower() for part in os.environ.get(key, default).split(",") if part.strip()}


def approved_url(url: object) -> tuple[str, str, str]:
    if not isinstance(url, str) or len(url) > 2048:
        raise PermissionError("invalid Dish URL")
    parsed = urlsplit(url)
    host = parsed.hostname or ""
    path = parsed.path or "/"
    if (
        parsed.scheme != "https"
        or parsed.netloc != host
        or len(host) > 253
        or len(host.split(".")) < 2
        or not all(LABEL.fullmatch(part) for part in host.split("."))
        or not host.split(".")[-1][0].isalpha()
        or url not in {f"https://{host}{path}", f"https://{host}"}
        or parsed.query
        or parsed.fragment
        or path.startswith("//")
        or "\\" in path
        or any(part in {".", ".."} for part in path.split("/"))
        or any(token in path.lower() for token in ("%2f", "%5c", "%2e", "%0d", "%0a"))
        or any(ord(char) < 33 or ord(char) > 126 for char in path)
    ):
        raise PermissionError("Dish requires a canonical HTTPS host and path without credentials, query or redirects")
    allowed = _domains("OFFICE_DISH_ALLOWED_DOMAINS", "www.clearglassinc.com")
    reviewed = _domains("OFFICE_DISH_TERMS_DOMAINS", "www.clearglassinc.com")
    denied = _domains("OFFICE_DISH_DENIED_DOMAINS")
    if host not in allowed or host not in reviewed or any(host == d or host.endswith("." + d) for d in denied):
        raise PermissionError("Dish domain is denied, not allowlisted, or lacks owner terms review")
    return f"https://{host}{path}", host, path


def public_addresses(host: str) -> list[str]:
    addresses = []
    for result in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM):
        address = ipaddress.ip_address(result[4][0])
        if not address.is_global or address.is_multicast or address.is_reserved:
            raise PermissionError("Dish DNS resolved to a non-public address")
        normalized = str(address)
        if normalized not in addresses:
            addresses.append(normalized)
    if not addresses:
        raise PermissionError("Dish DNS returned no public addresses")
    return addresses


class PinnedHTTPS(http.client.HTTPSConnection):
    def __init__(self, host: str, address: str) -> None:
        self.tls = ssl.create_default_context()
        super().__init__(host, port=443, timeout=8, context=self.tls)
        self.address = address

    def connect(self) -> None:
        # Numeric IP connection prevents a second hostname resolution at connect.
        plain = socket.create_connection((self.address, self.port), self.timeout)
        try:
            self.sock = self.tls.wrap_socket(plain, server_hostname=self.host)
        except BaseException:
            plain.close()
            raise


def read_public(url: str) -> bytes:
    exact, host, path = approved_url(url)
    address = public_addresses(host)[0]
    conn = PinnedHTTPS(host, address)
    try:
        conn.request(
            "GET",
            path,
            headers={"User-Agent": ROBOT, "Accept": "text/html,text/plain", "Accept-Encoding": "identity"},
        )
        with conn.getresponse() as response:
            if response.status != 200:
                raise PermissionError(f"Dish HTTP status {response.status}; redirects are disabled")
            if response.headers.get_content_type() not in {"text/html", "text/plain"}:
                raise PermissionError("unexpected Dish content type")
            if response.headers.get("Content-Encoding", "identity") != "identity":
                raise PermissionError("compressed Dish responses are not supported")
            body = response.read(MAX_BYTES + 1)
    finally:
        conn.close()
    if len(body) > MAX_BYTES:
        raise PermissionError(f"Dish response exceeds limit: {exact}")
    return body
