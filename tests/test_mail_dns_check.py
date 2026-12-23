"""Tests for tools/mail_dns_check.py, using recorded DNS answers (no network)."""

from __future__ import annotations

import io
import json
import urllib.error

import pytest

from tools import mail_dns_check as m

DOMAIN = "clearglassinc.com"
PAGES_A = ["185.199.108.153", "185.199.109.153", "185.199.110.153", "185.199.111.153"]
CF_MX = ["13 route1.mx.cloudflare.net.", "86 route2.mx.cloudflare.net.", "24 route3.mx.cloudflare.net."]
DMARC = ["v=DMARC1; p=none; rua=mailto:reports@example.com"]

# The zone as public DNS answered on 2026-12-03, while mail to the domain bounced.
OUTAGE = {
    (DOMAIN, "MX"): [],
    (DOMAIN, "A"): PAGES_A,
    (DOMAIN, "TXT"): ["v=spf1 include:spf.protection.outlook.com -all", "google-site-verification=abc"],
    (f"_dmarc.{DOMAIN}", "TXT"): DMARC,
}

# The same zone once Cloudflare Email Routing is enabled and the old SPF record removed.
ROUTED = {
    (DOMAIN, "MX"): CF_MX,
    (DOMAIN, "A"): PAGES_A,
    (DOMAIN, "TXT"): ["v=spf1 include:_spf.mx.cloudflare.net ~all", "google-site-verification=abc"],
    (f"_dmarc.{DOMAIN}", "TXT"): DMARC,
    ("route1.mx.cloudflare.net", "A"): ["162.159.205.11"],
    ("route2.mx.cloudflare.net", "A"): ["162.159.205.18"],
    ("route3.mx.cloudflare.net", "A"): ["162.159.205.23"],
}


def fake(records: dict, overrides: dict | None = None):
    zone = {**records, **(overrides or {})}

    def resolve(name: str, rrtype: str) -> list[str]:
        return list(zone.get((name, rrtype), []))

    return resolve


def statuses(report: dict) -> dict[str, str]:
    return {c["id"]: c["status"] for c in report["checks"]}


def detail(report: dict, check_id: str) -> str:
    return next(c["detail"] for c in report["checks"] if c["id"] == check_id)


def test_the_outage_fails_on_the_missing_mx_and_names_github_pages():
    report = m.run(DOMAIN, fake(OUTAGE), "cloudflare-routing")
    assert not report["ok"]
    assert statuses(report) == {
        "mx-present": "FAIL",
        "spf-single": "PASS",
        "dmarc": "PASS",
        "provider-mx": "FAIL",
        "provider-spf": "FAIL",
    }
    assert "185.199.108.153" in detail(report, "mx-present")
    assert "GitHub Pages" in detail(report, "mx-present")


def test_the_outage_fails_without_a_provider_too():
    assert not m.run(DOMAIN, fake(OUTAGE))["ok"]


def test_cloudflare_routing_passes_once_enabled():
    report = m.run(DOMAIN, fake(ROUTED), "cloudflare-routing")
    assert report["ok"], m.render(report)
    assert set(statuses(report).values()) == {"PASS"}
    assert detail(report, "mx-present").startswith("MX 13 route1.mx.cloudflare.net")


def test_main_exit_status_follows_the_report(capsys):
    assert m.main(["--provider", "cloudflare-routing"], resolve=fake(OUTAGE)) == 1
    assert "Result: FAIL" in capsys.readouterr().out
    assert m.main(["--provider", "cloudflare-routing"], resolve=fake(ROUTED)) == 0
    assert "Result: OK" in capsys.readouterr().out


def test_two_spf_records_fail_and_must_be_merged():
    two = ["v=spf1 include:spf.protection.outlook.com -all", "v=spf1 include:_spf.mx.cloudflare.net ~all"]
    report = m.run(DOMAIN, fake(ROUTED, {(DOMAIN, "TXT"): two}), "cloudflare-routing")
    assert statuses(report)["spf-single"] == "FAIL"
    assert statuses(report)["provider-spf"] == "FAIL"
    assert "merge" in detail(report, "provider-spf")


def test_spf_without_the_underscore_is_not_cloudflares_include():
    lookalike = ["v=spf1 include:spf.mx.cloudflare.net ~all"]
    report = m.run(DOMAIN, fake(ROUTED, {(DOMAIN, "TXT"): lookalike}), "cloudflare-routing")
    assert statuses(report)["provider-spf"] == "FAIL"


@pytest.mark.parametrize("rrtype, address", [("A", "185.199.110.153"), ("AAAA", "2606:50c0:8002::153")])
def test_an_mx_that_points_at_the_website_fails(rrtype, address):
    zone = fake(ROUTED, {(DOMAIN, "MX"): ["0 clearglassinc.com."], (DOMAIN, "A"): [], (DOMAIN, rrtype): [address]})
    report = m.run(DOMAIN, zone)
    assert statuses(report)["mx-not-pages"] == "FAIL"
    assert f"clearglassinc.com -> {address}" in detail(report, "mx-not-pages")


def test_mx_records_from_two_providers_fail():
    mixed = CF_MX + ["10 clearglassinc-com.mail.protection.outlook.com."]
    report = m.run(DOMAIN, fake(ROUTED, {(DOMAIN, "MX"): mixed}), "cloudflare-routing")
    assert statuses(report)["provider-mx"] == "FAIL"
    assert "clearglassinc-com.mail.protection.outlook.com" in detail(report, "provider-mx")


@pytest.mark.parametrize("host", ["clearglassinc-com.mail.protection.outlook.com.",
                                  "clearglassinc-com.o-v1.mx.microsoft."])
def test_microsoft365_accepts_both_documented_mx_forms(host):
    zone = fake(OUTAGE, {(DOMAIN, "MX"): [f"0 {host}"]})
    report = m.run(DOMAIN, zone, "microsoft365")
    assert report["ok"], m.render(report)


def test_null_mx_fails():
    report = m.run(DOMAIN, fake(ROUTED, {(DOMAIN, "MX"): ["0 ."]}))
    assert statuses(report)["mx-present"] == "FAIL"
    assert "null MX" in detail(report, "mx-present")


def test_missing_dmarc_warns_without_failing_and_two_fail():
    report = m.run(DOMAIN, fake(ROUTED, {(f"_dmarc.{DOMAIN}", "TXT"): []}), "cloudflare-routing")
    assert statuses(report)["dmarc"] == "WARN"
    assert report["ok"]
    report = m.run(DOMAIN, fake(ROUTED, {(f"_dmarc.{DOMAIN}", "TXT"): DMARC * 2}))
    assert statuses(report)["dmarc"] == "FAIL"


def test_report_never_prints_dmarc_report_addresses(tmp_path, capsys):
    out = tmp_path / "report.json"
    m.main(["--json", str(out)], resolve=fake(ROUTED))
    printed = capsys.readouterr().out
    assert "policy p=none" in printed
    assert "reports@example.com" not in printed
    assert "reports@example.com" not in out.read_text()


def test_txt_value_joins_quoted_character_strings():
    assert m.txt_value('"v=spf1 include:_spf.mx.cloudflare.net" " ~all"') == \
        "v=spf1 include:_spf.mx.cloudflare.net ~all"
    assert m.txt_value("v=spf1 -all") == "v=spf1 -all"


def test_parse_doh_keeps_only_the_asked_type_and_treats_failure_as_unknown():
    chain = {"Status": 0, "Answer": [{"type": 5, "data": "alias.example.net."},
                                     {"type": 1, "data": "192.0.2.1"}]}
    assert m.parse_doh(chain, "A") == ["192.0.2.1"]
    assert m.parse_doh({"Status": 3}, "TXT") == []
    for bad in ({"Status": 2}, {}, ["not", "an", "object"]):
        with pytest.raises(m.DnsError):
            m.parse_doh(bad, "MX")


def test_unreachable_dns_exits_2_and_never_reports_healthy(capsys):
    def down(name: str, rrtype: str) -> list[str]:
        raise m.DnsError("resolver unreachable")

    assert m.main([], resolve=down) == 2
    out = capsys.readouterr().out
    assert "UNKNOWN" in out and "OK" not in out


def test_doh_resolver_retries_with_backoff_then_gives_up(monkeypatch):
    calls, sleeps = [], []

    def refuse(request, timeout):
        calls.append(request.full_url)
        raise urllib.error.URLError("connection refused")

    monkeypatch.setattr(m.urllib.request, "urlopen", refuse)
    resolve = m.doh_resolver("https://resolver.invalid/resolve", retries=2, backoff=1.0, sleep=sleeps.append)
    with pytest.raises(m.DnsError, match="3 attempt"):
        resolve(DOMAIN, "MX")
    assert len(calls) == 3 and sleeps == [1.0, 2.0]
    assert "name=clearglassinc.com" in calls[0] and "type=MX" in calls[0]


def test_doh_resolver_reads_a_json_answer(monkeypatch):
    body = json.dumps({"Status": 0, "Answer": [{"type": 15, "data": CF_MX[0]}]}).encode()

    class _Response(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    monkeypatch.setattr(m.urllib.request, "urlopen", lambda request, timeout: _Response(body))
    assert m.doh_resolver("https://resolver.invalid/resolve")(DOMAIN, "MX") == [CF_MX[0]]


@pytest.mark.parametrize("argv", [["--resolver", "http://dns.google/resolve"],
                                  ["--domain", "https://clearglassinc.com/"],
                                  ["--retries", "9"]])
def test_usage_errors_exit_2(argv):
    with pytest.raises(SystemExit) as raised:
        m.main(argv, resolve=fake(ROUTED))
    assert raised.value.code == 2
