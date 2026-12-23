#!/usr/bin/env python3
"""Check that a domain's public DNS lets it receive mail.

Read-only: the checker sends DNS-over-HTTPS queries (the JSON API) to one
public resolver. It writes nothing except the optional JSON report.

Why it exists: a test message sent on 2026-11-30 to desmond@clearglassinc.com
was never delivered. The zone had no MX record, so senders fell back to the
domain's A records (RFC 5321, section 5.1, "implicit MX"). Those are GitHub
Pages web servers, which run no mail server, and every connection timed out.
Nothing noticed until that test message bounced.

Checks:
  mx-present    at least one MX record, and not a null MX (RFC 7505);
  mx-not-pages  no MX host resolves to a GitHub Pages address;
  spf-single    exactly one SPF (v=spf1) TXT record at the apex
                (none is a warning, several is a failure);
  dmarc         exactly one DMARC record at _dmarc
                (none is a warning, several is a failure);
with --provider, also:
  provider-mx   every MX host belongs to that provider, because MX records
                from two providers split delivery between two mailboxes;
  provider-spf  the one SPF record carries that provider's include.

Record values that can hold a mailbox address (DMARC rua/ruf) are never
printed, so the report is safe to publish in a CI log.

Exit status: 0 when no check fails (warnings allowed), 1 when any check
fails, 2 when the check could not run: a usage error, or DNS that could not be
queried, in which case the state is unknown and is not reported as healthy.
Standard library only.
"""

from __future__ import annotations

import argparse
import http.client
import ipaddress
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Sequence
from dataclasses import asdict, dataclass

DEFAULT_DOMAIN = "clearglassinc.com"
DEFAULT_RESOLVER = "https://dns.google/resolve"
USER_AGENT = "mail-dns-check/1.0 (+read-only DNS check)"

PASS, WARN, FAIL = "PASS", "WARN", "FAIL"

# GitHub's documented apex addresses for a Pages custom domain. They serve the
# website and accept no mail, so an MX that lands on one is mail sent nowhere.
# https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site
GITHUB_PAGES_ADDRESSES = frozenset(
    ipaddress.ip_address(a)
    for a in (
        "185.199.108.153", "185.199.109.153", "185.199.110.153", "185.199.111.153",
        "2606:50c0:8000::153", "2606:50c0:8001::153", "2606:50c0:8002::153", "2606:50c0:8003::153",
    )
)

RRTYPE_CODES = {"A": 1, "MX": 15, "TXT": 16, "AAAA": 28}


@dataclass(frozen=True)
class Provider:
    label: str
    mx_hosts: tuple[str, ...]  # exact MX host names
    mx_suffixes: tuple[str, ...]  # or MX host names ending in one of these
    spf_include: str
    source: str

    def owns(self, host: str) -> bool:
        return host in self.mx_hosts or host.endswith(self.mx_suffixes)

    def expected_mx(self) -> str:
        return ", ".join(self.mx_hosts + tuple("*" + s for s in self.mx_suffixes))


PROVIDERS: dict[str, Provider] = {
    # The underscore matters: _spf.mx.cloudflare.net publishes Cloudflare's SPF
    # (v=spf1 ip4:104.30.0.0/19 ...), while spf.mx.cloudflare.net is not an SPF
    # record at all. Both resolved that way on 2026-12-03.
    "cloudflare-routing": Provider(
        label="Cloudflare Email Routing",
        mx_hosts=("route1.mx.cloudflare.net", "route2.mx.cloudflare.net", "route3.mx.cloudflare.net"),
        mx_suffixes=(),
        spf_include="include:_spf.mx.cloudflare.net",
        source="https://developers.cloudflare.com/email-routing/troubleshooting/email-routing-spf-records/",
    ),
    # <token>.mail.protection.outlook.com, or <token>.<sub>.mx.microsoft once
    # inbound DNSSEC is enabled.
    "microsoft365": Provider(
        label="Microsoft 365 (Exchange Online)",
        mx_hosts=(),
        mx_suffixes=(".mail.protection.outlook.com", ".mx.microsoft"),
        spf_include="include:spf.protection.outlook.com",
        source="https://learn.microsoft.com/exchange/security-and-compliance/how-dane-secures-email",
    ),
}


class DnsError(RuntimeError):
    """The resolver gave no usable answer, so the record set is unknown."""


Resolve = Callable[[str, str], list[str]]


@dataclass
class Check:
    id: str
    status: str
    detail: str


def parse_doh(payload: object, rrtype: str) -> list[str]:
    """Return the data of one record type from a DNS-over-HTTPS JSON answer.

    NOERROR and NXDOMAIN mean the set is known (possibly empty). Any other
    status means the resolver failed, so the set is unknown.
    """
    if not isinstance(payload, dict):
        raise DnsError(f"{rrtype}: answer is not a JSON object")
    status = payload.get("Status")
    if status == 3:  # NXDOMAIN
        return []
    if status != 0:
        raise DnsError(f"{rrtype}: resolver status {status!r}")
    code = RRTYPE_CODES[rrtype]
    return [str(rr.get("data", "")) for rr in payload.get("Answer") or []
            if isinstance(rr, dict) and rr.get("type") == code]


def doh_resolver(url: str, timeout: float = 10.0, retries: int = 2, backoff: float = 1.0,
                 sleep: Callable[[float], None] = time.sleep) -> Resolve:
    """Query ``url`` with bounded retries; raise DnsError when it never answers."""

    def resolve(name: str, rrtype: str) -> list[str]:
        query = urllib.parse.urlencode({"name": name, "type": rrtype})
        request = urllib.request.Request(
            f"{url}?{query}",
            headers={"Accept": "application/dns-json", "User-Agent": USER_AGENT},
        )
        last = "no attempt made"
        for attempt in range(retries + 1):
            if attempt:
                sleep(backoff * 2 ** (attempt - 1))
            try:
                with urllib.request.urlopen(request, timeout=timeout) as response:
                    payload = json.load(response)
                return parse_doh(payload, rrtype)
            # URLError and timeouts are OSError; a cut-off body is an HTTPException.
            except (OSError, ValueError, http.client.HTTPException, DnsError) as exc:
                last = f"{type(exc).__name__}: {exc}"
        raise DnsError(f"{name} {rrtype} failed after {retries + 1} attempt(s): {last}")

    return resolve


_QUOTED = re.compile(r'"((?:[^"\\]|\\.)*)"')


def txt_value(data: str) -> str:
    """Join a TXT record's character-strings. Resolvers differ on quoting them."""
    data = data.strip()
    if data.startswith('"'):
        return "".join(re.sub(r"\\(.)", r"\1", part) for part in _QUOTED.findall(data))
    return data


def parse_mx(data: str) -> tuple[int, str] | None:
    preference, _, host = data.strip().partition(" ")
    try:
        return int(preference), host.strip().rstrip(".").lower()
    except ValueError:
        return None


def _is_spf(value: str) -> bool:  # RFC 7208, section 4.5
    return value.lower() == "v=spf1" or value.lower().startswith("v=spf1 ")


def _on_pages(address: str) -> bool:
    try:
        return ipaddress.ip_address(address) in GITHUB_PAGES_ADDRESSES
    except ValueError:
        return False


def _dmarc_policy(record: str) -> str:
    match = re.search(r"(?:^|;)\s*p\s*=\s*([a-z]+)", record, re.IGNORECASE)
    return f"p={match.group(1).lower()}" if match else "no p= tag"


def evaluate(domain: str, resolve: Resolve, provider: Provider | None = None) -> list[Check]:
    checks: list[Check] = []

    parsed = [parse_mx(data) for data in resolve(domain, "MX")]
    records = sorted(r for r in parsed if r is not None)
    hosts = [host for _, host in records]
    if None in parsed:
        checks.append(Check("mx-present", FAIL, "an MX record could not be parsed"))
    elif not records:
        web = resolve(domain, "A")
        where = ", ".join(web) or "none"
        if any(_on_pages(a) for a in web):
            where += ", GitHub Pages"
        checks.append(Check("mx-present", FAIL,
                            f"no MX record. Senders then try the domain's A records ({where}) under "
                            "RFC 5321 section 5.1, and a web host with no mail server makes every "
                            "delivery time out."))
    elif "" in hosts:
        checks.append(Check("mx-present", FAIL, "null MX (RFC 7505): the domain declares it accepts no mail."))
    else:
        checks.append(Check("mx-present", PASS, "MX " + ", ".join(f"{p} {h}" for p, h in records)))
        landed = [f"{host} -> {address}" for host in hosts for rrtype in ("A", "AAAA")
                  for address in resolve(host, rrtype) if _on_pages(address)]
        if landed:
            checks.append(Check("mx-not-pages", FAIL,
                                "MX lands on GitHub Pages, which accepts no mail: " + ", ".join(landed)))
        else:
            checks.append(Check("mx-not-pages", PASS, "no MX host resolves to a GitHub Pages address"))

    spf = [v for v in map(txt_value, resolve(domain, "TXT")) if _is_spf(v)]
    if len(spf) == 1:
        checks.append(Check("spf-single", PASS, f"one SPF record: {spf[0]}"))
    elif not spf:
        checks.append(Check("spf-single", WARN, "no SPF record, so receivers cannot tell which "
                                                "servers may send as this domain"))
    else:
        checks.append(Check("spf-single", FAIL, f"{len(spf)} SPF records. RFC 7208 section 4.5 makes that "
                                                "a permanent error, so SPF fails for every sender. "
                                                "Merge them into one."))

    dmarc = [v for v in map(txt_value, resolve(f"_dmarc.{domain}", "TXT"))
             if v.lower().startswith("v=dmarc1")]
    if len(dmarc) == 1:
        checks.append(Check("dmarc", PASS, f"one DMARC record, policy {_dmarc_policy(dmarc[0])}"))
    elif not dmarc:
        checks.append(Check("dmarc", WARN, "no DMARC record, so receivers apply no policy and send no reports"))
    else:
        checks.append(Check("dmarc", FAIL, f"{len(dmarc)} DMARC records. Receivers then ignore DMARC "
                                           "for the domain (RFC 7489 section 6.6.3)."))

    if provider is not None:
        foreign = [h for h in hosts if h and not provider.owns(h)]
        if not hosts or "" in hosts:
            checks.append(Check("provider-mx", FAIL,
                                f"no usable MX for {provider.label}; expected {provider.expected_mx()}"))
        elif foreign:
            checks.append(Check("provider-mx", FAIL,
                                f"MX hosts outside {provider.label}: {', '.join(foreign)}. MX records "
                                "from two providers split delivery between two mailboxes."))
        else:
            checks.append(Check("provider-mx", PASS, f"every MX host belongs to {provider.label}"))

        include = provider.spf_include
        if len(spf) == 1 and include in spf[0].lower().split():
            checks.append(Check("provider-spf", PASS, f"SPF carries {include}"))
        elif not spf:
            checks.append(Check("provider-spf", FAIL, f"no SPF record; {provider.label} needs one "
                                                       f"containing {include}"))
        elif len(spf) == 1:
            checks.append(Check("provider-spf", FAIL, f"the SPF record lacks {include} ({provider.label}). "
                                                       "Add it to that record; do not publish a second one."))
        else:
            checks.append(Check("provider-spf", FAIL, f"merge the {len(spf)} SPF records into one "
                                                       f"containing {include}"))
    return checks


def run(domain: str, resolve: Resolve, provider_key: str | None = None) -> dict:
    provider = PROVIDERS[provider_key] if provider_key else None
    checks = evaluate(domain, resolve, provider)
    return {
        "domain": domain,
        "provider": provider.label if provider else None,
        "provider_source": provider.source if provider else None,
        "checks": [asdict(c) for c in checks],
        "ok": all(c.status != FAIL for c in checks),
    }


def render(report: dict) -> str:
    heading = f"Inbound mail DNS for {report['domain']}"
    if report["provider"]:
        heading += f" (expected provider: {report['provider']})"
    lines = [heading]
    width = max(len(c["id"]) for c in report["checks"])
    for c in report["checks"]:
        lines.append(f"  {c['status']:<4}  {c['id']:<{width}}  {c['detail']}")
    failed = sum(c["status"] == FAIL for c in report["checks"])
    warned = sum(c["status"] == WARN for c in report["checks"])
    lines.append(f"Result: {'OK' if report['ok'] else 'FAIL'} ({failed} failed, {warned} warning(s))")
    return "\n".join(lines)


_DOMAIN = re.compile(r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}")


def main(argv: Sequence[str] | None = None, resolve: Resolve | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--domain", default=DEFAULT_DOMAIN)
    parser.add_argument("--provider", choices=sorted(PROVIDERS),
                        help="also require this provider's MX hosts and SPF include")
    parser.add_argument("--resolver", default=DEFAULT_RESOLVER,
                        help="DNS-over-HTTPS JSON endpoint (https only)")
    parser.add_argument("--timeout", type=float, default=10.0, help="seconds per query")
    parser.add_argument("--retries", type=int, default=2, help="retries per query (0-5)")
    parser.add_argument("--json", dest="json_path", help="also write the report to this file")
    args = parser.parse_args(argv)

    domain = args.domain.strip().rstrip(".").lower()
    if not _DOMAIN.fullmatch(domain):
        parser.error("--domain must be a bare domain name, such as example.com")
    if not args.resolver.startswith("https://"):
        parser.error("--resolver must be an https:// URL")
    if not 0 <= args.retries <= 5:
        parser.error("--retries must be between 0 and 5")
    if args.timeout <= 0:
        parser.error("--timeout must be positive")

    resolve = resolve or doh_resolver(args.resolver, args.timeout, args.retries)
    try:
        report = run(domain, resolve, args.provider)
    except DnsError as exc:
        print(f"Inbound mail DNS for {domain}: UNKNOWN, DNS could not be queried ({exc})")
        return 2
    report["resolver"] = args.resolver
    print(render(report))
    if args.json_path:
        with open(args.json_path, "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=2)
            handle.write("\n")
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
