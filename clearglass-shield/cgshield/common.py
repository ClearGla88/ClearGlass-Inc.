"""Shared plumbing: settings, logging, rate-limited HTTP and DNS, templates, email drafts."""
import json
import logging
import os
import re
import time
from email.message import EmailMessage
from email.utils import formataddr
from pathlib import Path
from urllib.parse import urlsplit

import dns.resolver
import jinja2
import requests

log = logging.getLogger("shield")
TEMPLATES = Path(__file__).with_name("templates")
SUPPRESSION = Path("data/suppression.txt")
RETRY_STATUS = {429, 500, 502, 503, 504}
DOMAIN = re.compile(r"^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$")
_last_call: dict[str, float] = {}
_session = requests.Session()


def setup() -> None:
    """Read .env from the working directory (real environment variables win) and start logging."""
    lines = Path(".env").read_text(encoding="utf-8").splitlines() if Path(".env").is_file() else []
    for key, sep, value in (line.partition("=") for line in lines):
        if sep and key.strip() and not key.lstrip().startswith("#"):
            os.environ.setdefault(key.strip(), value.strip().strip('"'))
    logging.basicConfig(level=os.environ.get("SHIELD_LOG_LEVEL", "INFO"),
                        format="%(asctime)s %(levelname)s %(message)s")


def env(key: str, default: str | None = None) -> str:
    """One setting. A required setting that is missing stops the command with a clear message."""
    value = os.environ.get(key) or default
    if value is None:
        raise SystemExit(f"Missing setting {key}. Add it to .env (see .env.example).")
    return value


def redact(text: str) -> str:
    """Strip API keys from text that may reach a log or a report."""
    return re.sub(r"(?i)(key=)[^&\s'\"]+", r"\1[redacted]", text)


def throttle(bucket: str, gap: float | None = None) -> None:
    """Keep calls to one host at least `gap` seconds apart (default SHIELD_RATE_SECONDS)."""
    gap = float(env("SHIELD_RATE_SECONDS", "1.0")) if gap is None else gap
    wait = _last_call.get(bucket, 0.0) + gap - time.monotonic()
    if wait > 0:
        time.sleep(wait)
    _last_call[bucket] = time.monotonic()


def http(method: str, url: str, retries: int = 2, **kwargs) -> requests.Response:
    """A rate-limited request with a timeout. Retries network errors, 429 and 5xx with backoff."""
    kwargs.setdefault("timeout", 20)
    kwargs["headers"] = {"User-Agent": env("SHIELD_USER_AGENT", "ClearGlassShield/0.1"), **kwargs.get("headers", {})}
    host = urlsplit(url).hostname or url
    for attempt in range(retries + 1):
        throttle(host)
        try:
            resp = _session.request(method, url, **kwargs)
        except requests.RequestException as exc:
            if attempt == retries:
                raise
            log.warning("%s %s failed (%s); retrying", method, host, redact(str(exc)))
            time.sleep(2**attempt)
            continue
        if resp.status_code not in RETRY_STATUS or attempt == retries:
            return resp
        wait = resp.headers.get("Retry-After", "")
        log.warning("%s %s answered %s; retrying", method, host, resp.status_code)
        time.sleep(min(int(wait), 60) if wait.isdigit() else 2**attempt)
    raise ValueError("retries must be 0 or more")  # only reached when the loop never ran


def records(name: str, rtype: str = "TXT") -> list[str]:
    """DNS records of one type; [] only when none exist. A timeout or server failure raises,
    so a lookup that failed is never reported as a missing record."""
    throttle("dns", float(env("SHIELD_DNS_RATE_SECONDS", "0.2")))
    try:
        answer = dns.resolver.resolve(name, rtype, lifetime=10)
    except (dns.resolver.NXDOMAIN, dns.resolver.NoAnswer):
        return []
    if rtype == "TXT":
        return [b"".join(r.strings).decode("utf-8", "replace") for r in answer]
    return [r.to_text() for r in answer]


def render(name: str, autoescape: bool = False, **values) -> str:
    """Render a template. A missing value raises instead of printing a blank."""
    jenv = jinja2.Environment(loader=jinja2.FileSystemLoader(TEMPLATES), undefined=jinja2.StrictUndefined,
                              autoescape=autoescape, keep_trailing_newline=True)
    # Values from scanned sites are untrusted: one line, no markup, and no brackets, so no Markdown link can form.
    jenv.filters["clean"] = lambda v: re.sub(r"[\[\]*|<>`]", "", " ".join(str(v).split()))[:300]
    return jenv.get_template(name).render(**values)


def domain_of(url: str) -> str:
    """The bare domain of a URL or hostname, or "" if it is not a public domain name."""
    host = (urlsplit(url if "://" in url else f"https://{url}").hostname or "").removeprefix("www.")
    return host if DOMAIN.match(host) else ""


def slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:60] or "client"


def load_json(path: Path, default=None):
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else default


def save_json(path: Path, data) -> None:
    """Write atomically, so a crash never leaves half a file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2, sort_keys=True), encoding="utf-8")
    tmp.replace(path)


def suppressed(address: str) -> bool:
    """True if the address, or its whole domain, is on the do-not-contact list (one per line)."""
    entries = set(SUPPRESSION.read_text(encoding="utf-8").lower().split()) if SUPPRESSION.is_file() else set()
    address = address.strip().lower()
    return address in entries or address.rpartition("@")[2] in entries


def draft(path: Path, to: str, template: str, attachment: Path | None = None, marketing: bool = False,
          **values) -> tuple[str, str] | None:
    """Render an email template (first line "Subject: ...") into an unsent .eml for a person to review
    and send, and return its subject and body. Nothing here ever sends email. A sales email is refused
    unless it carries the postal address and the opt-out line, and is never drafted to a suppressed address."""
    if marketing and suppressed(to):
        log.info("no draft for %s: on the suppression list", to)
        return None
    values = {"brand": env("SHIELD_BRAND", "ClearGlass Shield"), "sender": env("SHIELD_SENDER_NAME"),
              "booking": env("SHIELD_BOOKING_URL"), **values}
    subject, _, body = render(template, **values).partition("\n\n")
    if marketing and (env("SHIELD_POSTAL_ADDRESS") not in body or "sales email" not in body.lower()):
        raise SystemExit(f"{template} must keep the postal address and the sales-email and opt-out line.")
    msg = EmailMessage()
    msg["From"] = formataddr((env("SHIELD_SENDER_NAME"), env("SHIELD_FROM_EMAIL")))
    msg["To"], msg["Subject"], msg["X-Unsent"] = to, " ".join(subject.removeprefix("Subject:").split()), "1"
    msg.set_content(body)
    if attachment:
        msg.add_attachment(attachment.read_bytes(), maintype="application", subtype="pdf", filename=attachment.name)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(bytes(msg))
    return msg["Subject"], body
