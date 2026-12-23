"""Passive checks, a risk score, and the Markdown and PDF report.

Passive means public DNS lookups, one TLS handshake and two page requests to the site
(what any browser does), plus published data from Shodan and Have I Been Pwned, used
only for addresses and domains a client has authorized in writing. Nothing is probed
for weaknesses or logged into.
"""
import argparse
import datetime as dt
import html
import ipaddress
import os
import re
import socket
import ssl
import time
import tomllib
from pathlib import Path

import requests
from reportlab.lib import colors
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.platypus import PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

from . import common
from .common import env, log

COPY = tomllib.loads(Path(__file__).with_name("findings.toml").read_text(encoding="utf-8"))
WEIGHTS = {"critical": 40, "high": 20, "medium": 10, "low": 4}
SELECTORS = ("google", "selector1", "selector2", "default", "k1", "s1", "s2", "dkim", "mail")
HEADERS = {"strict-transport-security": "hdr-hsts", "content-security-policy": "hdr-csp",
           "x-content-type-options": "hdr-nosniff", "x-frame-options": "hdr-frame"}
RISKY_PORTS = {21: "FTP", 23: "Telnet", 445: "Windows file sharing", 1433: "SQL Server", 3306: "MySQL",
               3389: "Remote Desktop", 5432: "PostgreSQL", 5900: "VNC", 6379: "Redis", 9200: "Elasticsearch",
               27017: "MongoDB"}


def finding(fid: str, severity: str | None = None, key: str | None = None, **details) -> dict:
    text = {part: COPY[fid][part].format(**details) for part in ("title", "why", "fix")}
    return {"id": fid, "key": key or fid, "severity": severity or COPY[fid]["severity"], **text}


def check_spf(domain: str, facts: dict) -> list[dict]:
    spf = [r for r in common.records(domain) if r.lower().startswith("v=spf1")]
    facts["SPF record"] = " / ".join(spf) or "none"
    if len(spf) != 1:
        return [finding("spf-multiple" if spf else "spf-missing")]
    terms = spf[0].lower().split()
    if "+all" in terms or "all" in terms:
        return [finding("spf-pass-all")]
    if not {"-all", "~all"} & set(terms) and not any(t.startswith("redirect=") for t in terms):
        return [finding("spf-no-policy")]
    return []


def check_dmarc(domain: str, facts: dict) -> list[dict]:
    dmarc = [r for r in common.records(f"_dmarc.{domain}") if r.lower().startswith("v=dmarc1")]
    facts["DMARC record"] = " / ".join(dmarc) or "none"
    if len(dmarc) != 1:
        return [finding("dmarc-multiple" if dmarc else "dmarc-missing")]
    tags = {k.strip().lower(): v.strip().lower() for k, _, v in (t.partition("=") for t in dmarc[0].split(";"))}
    return [finding("dmarc-monitor")] if tags.get("p", "none") == "none" else []


def check_dkim(domain: str, facts: dict) -> list[dict]:
    mx = " ".join(common.records(domain, "MX")).lower()
    provider = "Google Workspace" if "google" in mx else "Microsoft 365" if "outlook.com" in mx else "your email provider"
    facts["Email provider (from MX)"] = provider if mx else "no MX record"
    for selector in SELECTORS:
        if any(re.search(r"\bp=[A-Za-z0-9+/]", r) for r in common.records(f"{selector}._domainkey.{domain}")):
            facts["DKIM key"] = f"found at selector {selector}"
            return []
    return [finding("dkim-not-found", provider=provider)]


def _handshake(domain: str) -> tuple[dict, str]:
    common.throttle(domain)
    with socket.create_connection((domain, 443), timeout=10) as sock:
        with ssl.create_default_context().wrap_socket(sock, server_hostname=domain) as tls:
            return tls.getpeercert(), tls.version()


def check_tls(domain: str, facts: dict) -> list[dict]:
    try:
        cert, version = _handshake(domain)
    except ssl.SSLCertVerificationError as exc:
        facts["TLS grade"] = f"F (certificate not trusted: {exc.verify_message})"
        return [finding("tls-invalid", reason=exc.verify_message, domain=domain)]
    except ssl.SSLError as exc:
        facts["TLS grade"] = f"F (handshake failed: {exc.reason or exc})"
        return [finding("tls-handshake", reason=exc.reason or exc, domain=domain)]
    days = int((ssl.cert_time_to_seconds(cert["notAfter"]) - time.time()) // 86400)
    grade = "C" if days < 30 else "A" if version == "TLSv1.3" else "B"
    facts["TLS grade"] = f"{grade} ({version}, certificate expires {cert['notAfter']}, {days} days)"
    if days < 30:
        return [finding("tls-expiring", severity="high" if days < 14 else None, days=days)]
    return []


def check_headers(domain: str, facts: dict) -> list[dict]:
    resp = common.http("GET", f"https://{domain}/")
    if resp.status_code >= 400:  # a bot wall or error page is not the site visitors see
        raise RuntimeError(f"home page answered HTTP {resp.status_code}, so headers were not judged")
    got = {k.lower(): v for k, v in resp.headers.items()}
    facts["Home page"] = f"HTTP {resp.status_code} at {resp.url}"
    frame_ok = "frame-ancestors" in got.get("content-security-policy", "")
    out = [finding(fid) for name, fid in HEADERS.items() if name not in got and not (fid == "hdr-frame" and frame_ok)]
    try:
        plain = common.http("GET", f"http://{domain}/", retries=0)
    except requests.RequestException:
        facts["http://"] = "no answer on port 80"
        return out
    facts["http:// ends at"] = plain.url
    if not plain.url.startswith("https://"):
        out.append(finding("http-no-redirect", domain=domain))
    return out


def check_ports(ips: list[str], facts: dict) -> list[dict]:
    key, out = os.environ.get("SHODAN_API_KEY"), []
    if not key:
        raise RuntimeError("SHODAN_API_KEY is not set")
    for ip in ips:
        if not ipaddress.ip_address(ip).is_global:
            raise ValueError(f"{ip} is not a public address")
        resp = common.http("GET", f"https://api.shodan.io/shodan/host/{ip}", params={"key": key})
        if resp.status_code == 404:
            facts[f"Shodan, {ip}"] = "no published data"
            continue
        resp.raise_for_status()
        data = resp.json()
        ports, vulns = sorted(data.get("ports", [])), sorted(data.get("vulns", []))
        facts[f"Open ports on {ip} (data: Shodan)"] = ", ".join(map(str, ports)) or "none"
        out += [finding("port-exposed", key=f"port-{ip}-{p}", ip=ip, port=p, service=RISKY_PORTS[p])
                for p in ports if p in RISKY_PORTS]
        if vulns:
            facts[f"Vulnerability IDs for {ip} (data: Shodan)"] = ", ".join(vulns[:40])
            out.append(finding("cves-listed", key=f"cves-{ip}", ip=ip, count=len(vulns)))
    return out


def check_breach(domain: str, facts: dict) -> list[dict]:
    key = os.environ.get("HIBP_API_KEY")
    if not key:
        raise RuntimeError("HIBP_API_KEY is not set")
    resp = common.http("GET", f"https://haveibeenpwned.com/api/v3/breacheddomain/{domain}",
                       headers={"hibp-api-key": key})
    resp.raise_for_status()  # only a 200 is an answer; anything else is "not checked"
    found = resp.json() or {}
    breaches = sorted({name for names in found.values() for name in names})
    facts["Breached addresses (data: Have I Been Pwned)"] = (
        f"{len(found)} addresses; breaches: {', '.join(breaches)}" if found else "none found")
    return [finding("breach-exposure", count=len(found), breaches=len(breaches))] if found else []


def run(domain: str, ips: list[str] | tuple = (), breach: bool = False) -> dict:
    """Run every enabled check. A check that errors is listed as not checked; it never becomes a finding."""
    if not common.DOMAIN.match(domain):
        raise ValueError(f"not a public domain name: {domain!r}")
    checks = {"SPF": check_spf, "DMARC": check_dmarc, "DKIM": check_dkim, "TLS": check_tls, "headers": check_headers}
    if ips:
        checks["ports"] = lambda _domain, facts: check_ports(list(ips), facts)
    if breach:
        checks["breach exposure"] = check_breach
    facts: dict = {}
    findings: list[dict] = []
    not_checked: dict = {}
    for name, check in checks.items():
        try:
            findings += check(domain, facts)
        except Exception as exc:  # any failure means "not checked", never "fine"
            not_checked[name] = common.redact(f"{type(exc).__name__}: {exc}")[:200]
            log.warning("%s: %s not checked: %s", domain, name, not_checked[name])
    findings.sort(key=lambda f: -WEIGHTS[f["severity"]])
    return {"domain": domain, "scanned_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
            "score": min(100, sum(WEIGHTS[f["severity"]] for f in findings)), "findings": findings,
            "facts": facts, "not_checked": not_checked, "checks": list(checks)}


def write_report(result: dict, client: str, folder: Path) -> Path:
    """Write <domain>-<date>.md and .pdf into folder and return the PDF path."""
    folder.mkdir(parents=True, exist_ok=True)
    base = f"{result['domain']}-{result['scanned_at'][:10]}"
    text = common.render("report.md.j2", r=result, client=client, brand=env("SHIELD_BRAND", "ClearGlass Shield"),
                         booking=env("SHIELD_BOOKING_URL", ""), weights=WEIGHTS)
    (folder / f"{base}.md").write_text(text, encoding="utf-8")
    return to_pdf(text, folder / f"{base}.pdf")


def to_pdf(markdown: str, path: Path) -> Path:
    """Render the report's Markdown subset: #, ##, ###, - lists, | tables |, **bold**, [links](https://...), ---."""
    styles, brand = getSampleStyleSheet(), env("SHIELD_BRAND", "ClearGlass Shield")
    accent = colors.HexColor(env("SHIELD_ACCENT", "#0e7490"))
    for name in ("Title", "Heading2", "Heading3"):
        styles[name].textColor = accent
    story, rows = [], []

    def inline(text: str) -> str:
        text = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", html.escape(text, quote=False))
        return re.sub(r"\[([^\]]+)\]\((https://[^)\s]+)\)", r'<link href="\2" color="blue">\1</link>', text)

    def flush() -> None:
        if rows:
            table = Table([[Paragraph(cell, styles["BodyText"]) for cell in row] for row in rows], repeatRows=1)
            table.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 0.25, colors.lightgrey),
                                       ("VALIGN", (0, 0), (-1, -1), "TOP"),
                                       ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#eef4f6"))]))
            story.extend([table, Spacer(1, 10)])
            rows.clear()

    for line in markdown.splitlines():
        s = line.strip()
        if s.startswith("|"):
            if not set(s) <= set("|-: "):
                rows.append([inline(cell.strip()) for cell in s.strip("|").split("|")])
            continue
        flush()
        if s == "---":
            story.append(PageBreak())
        elif s.startswith("- "):
            story.append(Paragraph(inline(s[2:]), styles["Bullet"], bulletText="\u2022"))
        elif s.startswith("#"):
            level = len(s) - len(s.lstrip("#"))
            story.append(Paragraph(inline(s[level:].strip()), styles[("Title", "Heading2", "Heading3")[min(level, 3) - 1]]))
        elif s:
            story.append(Paragraph(inline(s), styles["BodyText"]))
    flush()

    def frame(canvas, doc) -> None:
        canvas.saveState()
        canvas.setFillColor(accent)
        canvas.rect(0, letter[1] - 24, letter[0], 24, stroke=0, fill=1)
        canvas.setFillColor(colors.white)
        canvas.setFont("Helvetica-Bold", 10)
        canvas.drawString(54, letter[1] - 16, brand)
        canvas.setFillColor(colors.grey)
        canvas.setFont("Helvetica", 8)
        canvas.drawRightString(letter[0] - 54, 30, f"Confidential. Prepared by {brand}. Page {doc.page}")
        canvas.restoreState()

    SimpleDocTemplate(str(path), pagesize=letter, topMargin=60, bottomMargin=54, title=f"{brand} security report",
                      author=brand).build(story, onFirstPage=frame, onLaterPages=frame)
    return path


def main(argv: list[str] | None = None) -> None:
    common.setup()
    ap = argparse.ArgumentParser(description="Passive security scan of one domain, with a PDF report.")
    ap.add_argument("domain")
    ap.add_argument("--client", help="name printed on the report (default: the domain)")
    ap.add_argument("--ip", action="append", default=[], help="client's public IP for the Shodan lookup (repeat)")
    ap.add_argument("--breach", action="store_true", help="Have I Been Pwned search; domain verified in your account")
    ap.add_argument("--authorized-by", help="reference to the signed authorization; required with --ip or --breach")
    ap.add_argument("--out", type=Path, default=Path("out/reports"))
    args = ap.parse_args(argv)
    if (args.ip or args.breach) and not args.authorized_by:
        ap.error("--ip and --breach need --authorized-by <reference to the client's signed authorization>")
    domain = common.domain_of(args.domain) or ap.error(f"not a public domain name: {args.domain}")
    result = run(domain, args.ip, args.breach)
    if args.authorized_by:
        result["facts"]["Scan authorization on file"] = args.authorized_by
    pdf = write_report(result, args.client or domain, args.out)
    print(f"{domain}: risk score {result['score']}/100, {len(result['findings'])} findings, "
          f"{len(result['not_checked'])} checks not completed. Report: {pdf}")


if __name__ == "__main__":
    main()
