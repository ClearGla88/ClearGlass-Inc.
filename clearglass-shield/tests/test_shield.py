"""ClearGlass Shield tests. No network: DNS, HTTP, TLS and Stripe are replaced with fakes."""
from __future__ import annotations

import email
import email.policy
import json
import os
import re
import ssl
import time
import tomllib
from pathlib import Path

import dns.exception
import pytest
import requests

from cgshield import automate, common, leads, scan, site

ROOT = Path(__file__).resolve().parents[1]
SETTINGS = {
    "SHIELD_RATE_SECONDS": "0", "SHIELD_DNS_RATE_SECONDS": "0", "SHIELD_BRAND": "Test Shield",
    "SHIELD_LEGAL_NAME": "Test Co LLC", "SHIELD_SENDER_NAME": "Sam Sender", "SHIELD_FROM_EMAIL": "sam@shield.test",
    "SHIELD_CONTACT_EMAIL": "hello@shield.test", "SHIELD_POSTAL_ADDRESS": "PO Box 100, Testville, TX 00000",
    "SHIELD_SITE_URL": "https://shield.test", "SHIELD_BOOKING_URL": "https://calendly.com/test-shield/15min",
    "SHIELD_ONBOARDING_URL": "https://forms.test/authorize", "SHIELD_LINK_AUDIT": "https://buy.stripe.com/test_a",
    "SHIELD_LINK_SHIELD": "https://buy.stripe.com/test_s", "SHIELD_LINK_AUTOMATE": "https://buy.stripe.com/test_x",
    "STRIPE_API_KEY": "rk_test_not_a_real_key",
}
GOOD_DNS = {("firm.test", "TXT"): ["v=spf1 include:_spf.google.com -all"],
            ("_dmarc.firm.test", "TXT"): ["v=DMARC1; p=reject; rua=mailto:d@firm.test"],
            ("firm.test", "MX"): ["1 smtp.google.com."], ("google._domainkey.firm.test", "TXT"): ["v=DKIM1; p=MIIBIjAN"]}
SAFE_HEADERS = {"Strict-Transport-Security": "max-age=31536000", "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'"}


@pytest.fixture(autouse=True)
def sandbox(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    for key in [k for k in os.environ if k.startswith(("SHIELD_", "STRIPE_", "HIBP_", "SHODAN_"))]:
        monkeypatch.delenv(key)
    for key, value in SETTINGS.items():
        monkeypatch.setenv(key, value)


def response(status=200, url="https://firm.test/", headers=None, body=b""):
    resp = requests.Response()
    resp.status_code, resp.url, resp._content = status, url, body
    resp.headers.update(headers or {})
    return resp


def use_dns(monkeypatch, table):
    def records(name, rtype="TXT"):
        value = table.get((name, rtype), [])
        if isinstance(value, Exception):
            raise value
        return list(value)
    monkeypatch.setattr(common, "records", records)


def use_web(monkeypatch, headers=SAFE_HEADERS, redirect=True):
    def http(method, url, retries=2, **kwargs):
        if url.startswith("http://"):
            return response(url="https://firm.test/" if redirect else url)
        return response(url=url, headers=headers)
    monkeypatch.setattr(common, "http", http)


def use_tls(monkeypatch, days=200, version="TLSv1.3"):
    not_after = time.strftime("%b %d %H:%M:%S %Y GMT", time.gmtime(time.time() + days * 86400))
    monkeypatch.setattr(scan, "_handshake", lambda domain: ({"notAfter": not_after}, version))


def read_eml(path):
    return email.message_from_bytes(path.read_bytes(), policy=email.policy.default)


def test_http_retries_busy_answers_and_caps_the_wait(monkeypatch):
    answers, slept = [response(status=429, headers={"Retry-After": "3600"}), response(status=503), response()], []
    monkeypatch.setattr(common._session, "request", lambda method, url, **kwargs: answers.pop(0))
    monkeypatch.setattr(common.time, "sleep", slept.append)
    assert common.http("GET", "https://api.test/x").status_code == 200 and slept == [60, 2]
    answers[:] = [response(status=503)] * 3
    assert common.http("GET", "https://api.test/x", retries=0).status_code == 503 and len(answers) == 2


def test_clean_domain_scores_zero(monkeypatch):
    use_dns(monkeypatch, GOOD_DNS), use_web(monkeypatch), use_tls(monkeypatch)
    result = scan.run("firm.test")
    assert result["findings"] == [] and result["score"] == 0 and result["not_checked"] == {}
    assert result["facts"]["TLS grade"].startswith("A ") and result["facts"]["DKIM key"] == "found at selector google"


def test_email_findings_are_scored_and_sorted(monkeypatch):
    use_dns(monkeypatch, {**GOOD_DNS, ("firm.test", "TXT"): [], ("_dmarc.firm.test", "TXT"): ["v=DMARC1; p=none"]})
    use_web(monkeypatch), use_tls(monkeypatch)
    result = scan.run("firm.test")
    assert [f["id"] for f in result["findings"]] == ["spf-missing", "dmarc-monitor"] and result["score"] == 30


@pytest.mark.parametrize("spf, expected", [(["v=spf1 +all"], "spf-pass-all"), (["v=spf1 include:a.test"], "spf-no-policy"),
                                           (["v=spf1 -all", "v=spf1 ~all"], "spf-multiple"),
                                           (["v=spf1 redirect=_spf.a.test"], None)])
def test_spf_rules(monkeypatch, spf, expected):
    use_dns(monkeypatch, {("firm.test", "TXT"): spf})
    assert [f["id"] for f in scan.check_spf("firm.test", {})] == ([expected] if expected else [])


def test_failed_lookup_is_not_checked_and_never_a_finding(monkeypatch):
    use_dns(monkeypatch, {**GOOD_DNS, ("firm.test", "TXT"): dns.exception.Timeout()})
    use_web(monkeypatch), use_tls(monkeypatch)
    result = scan.run("firm.test")
    assert "SPF" in result["not_checked"] and result["findings"] == [] and result["score"] == 0


def test_missing_headers_banner_and_no_https_redirect(monkeypatch):
    use_dns(monkeypatch, GOOD_DNS), use_tls(monkeypatch)
    use_web(monkeypatch, headers={"Server": "Apache/2.4.1"}, redirect=False)
    found = {f["id"] for f in scan.run("firm.test")["findings"]}
    assert found == {"hdr-hsts", "hdr-csp", "hdr-nosniff", "hdr-frame", "http-no-redirect"}


def test_error_page_is_not_judged(monkeypatch):
    use_dns(monkeypatch, GOOD_DNS), use_tls(monkeypatch)
    monkeypatch.setattr(common, "http", lambda *args, **kwargs: response(status=403))
    result = scan.run("firm.test")
    assert "headers" in result["not_checked"] and result["findings"] == []


@pytest.mark.parametrize("days, severity", [(20, "medium"), (5, "high")])
def test_certificate_expiry(monkeypatch, days, severity):
    use_tls(monkeypatch, days=days)
    facts = {}
    [found] = scan.check_tls("firm.test", facts)
    assert (found["id"], found["severity"]) == ("tls-expiring", severity) and facts["TLS grade"].startswith("C ")


def test_untrusted_certificate_is_critical(monkeypatch):
    error = ssl.SSLCertVerificationError(1, "certificate verify failed")
    error.verify_message = "certificate has expired"
    monkeypatch.setattr(scan, "_handshake", lambda domain: (_ for _ in ()).throw(error))
    [found] = scan.check_tls("firm.test", {})
    assert (found["id"], found["severity"]) == ("tls-invalid", "critical")


def test_paid_checks_refuse_private_addresses_and_need_keys(monkeypatch):
    monkeypatch.setenv("SHODAN_API_KEY", "not-a-real-key")
    with pytest.raises(ValueError):
        scan.check_ports(["192.168.1.10"], {})
    with pytest.raises(RuntimeError):
        scan.check_breach("firm.test", {})


def test_report_pdf_neutralizes_untrusted_text(tmp_path):
    result = {"domain": "firm.test", "scanned_at": "2026-12-17 10:00 UTC", "score": 20,
              "findings": [scan.finding("spf-missing")], "checks": ["SPF", "TLS"], "not_checked": {"TLS": "timed out"},
              "facts": {"Home page": "<script>x</script> [click](javascript:alert(1)) **bold** | pipe"}}
    pdf = scan.write_report(result, "Acme <b>Law</b>", tmp_path / "reports")
    text = (tmp_path / "reports" / "firm.test-2026-12-17.md").read_text()
    assert pdf.name == "firm.test-2026-12-17.pdf" and pdf.read_bytes().startswith(b"%PDF")
    assert "<script>" not in text and "<b>" not in text and "](javascript" not in text and "| pipe" not in text
    assert "**Breach exposure:** not run" in text and "Every check ran" not in text


def cold(path, address=SETTINGS["SHIELD_POSTAL_ADDRESS"], to="a@acme.test"):
    return common.draft(path, to, "cold_email.txt.j2", marketing=True, company="Acme  Law\nLLP", domain="acme.test",
                        finding=scan.finding("dmarc-missing"), price="497", legal_name="Test Co LLC", address=address)


def test_cold_email_has_address_ad_notice_and_opt_out(tmp_path):
    subject, body = cold(tmp_path / "d.eml")
    assert subject == "Acme Law LLP: No DMARC record" and read_eml(tmp_path / "d.eml")["X-Unsent"] == "1"
    assert SETTINGS["SHIELD_POSTAL_ADDRESS"] in body and "This is a sales email" in body and '"no thanks"' in body
    assert "$497" in body and SETTINGS["SHIELD_BOOKING_URL"] in body


def test_no_postal_address_or_opted_out_means_no_email(monkeypatch, tmp_path):
    (tmp_path / "data").mkdir()
    (tmp_path / "data/suppression.txt").write_text("acme.test\n")
    assert cold(tmp_path / "d.eml") is None and not (tmp_path / "d.eml").exists()
    monkeypatch.delenv("SHIELD_POSTAL_ADDRESS")
    with pytest.raises(SystemExit):
        cold(tmp_path / "e.eml", address="", to="b@other.test")


def test_drafts_only_for_us_prospects_with_a_reason_to_write(monkeypatch, tmp_path):
    monkeypatch.setattr(scan, "run", lambda d: {"score": 0 if d == "clean.test" else 20,
                                                "findings": [] if d == "clean.test" else [scan.finding("dmarc-missing")]})
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "suppression.txt").write_text("optout.test\n")
    prospects = [{"name": "Acme Law", "website": "https://www.acme.test/", "email": "info@acme.test"},
                 {"name": "Acme Again", "website": "acme.test", "email": "x@acme.test"},
                 {"name": "Clean Firm", "website": "clean.test", "email": "a@clean.test"},
                 {"name": "No Email", "website": "noemail.test", "email": ""},
                 {"name": "Opted Out", "website": "optout.test", "email": "a@optout.test"},
                 {"name": "Social Page", "website": "https://facebook.com/acme", "email": "a@acme.test"}]
    status = {r["domain"]: r["status"] for r in leads.process(prospects, "us", tmp_path / "out")}
    assert list(status) == ["acme.test", "noemail.test", "optout.test", "clean.test"]
    assert status["acme.test"] == "draft" and status["clean.test"].startswith("not drafted")
    assert status["noemail.test"].startswith("no published email") and status["optout.test"].endswith("suppression list")
    [draft] = (tmp_path / "out" / "drafts").iterdir()
    assert read_eml(draft)["X-Unsent"] == "1" and read_eml(draft)["To"] == "info@acme.test"
    [row] = leads.process(prospects[:1], "ca", tmp_path / "out-ca")
    assert row["status"].startswith("not drafted: outside the US") and not (tmp_path / "out-ca").exists()


def test_osm_listing_becomes_leads(monkeypatch):
    def http(method, url, **kwargs):
        if "nominatim" in url:
            places = [{"osm_type": "node", "osm_id": 1}, {"osm_type": "relation", "osm_id": 42, "address": {"country_code": "us"}}]
            return response(body=json.dumps(places).encode())
        assert "area(id:3600000042)" in kwargs["data"]["data"] and '["office"="lawyer"]' in kwargs["data"]["data"]
        elements = [{"type": "node", "id": 7, "tags": {"name": "Acme Law", "website": "https://acme.test", "email": "a@acme.test;b@acme.test"}},
                    {"type": "way", "id": 8, "tags": {"name": "No Website"}}]
        return response(body=json.dumps({"elements": elements}).encode())
    monkeypatch.setattr(common, "http", http)
    found, country = leads.from_osm("law", "Testville, TX")
    assert country == "us" and found == [{"name": "Acme Law", "website": "https://acme.test", "email": "a@acme.test",
                                          "phone": "", "source": "https://www.openstreetmap.org/node/7"}]


@pytest.mark.parametrize("key, value", [("SHIELD_LINK_AUDIT", ""), ("SHIELD_LINK_SHIELD", "http://buy.stripe.com/x"),
                                        ("SHIELD_BOOKING_URL", "https://calendly.com/example"),
                                        ("SHIELD_CONTACT_EMAIL", "you@example.com")])
def test_site_refuses_to_build_with_bad_settings(monkeypatch, key, value):
    monkeypatch.setenv(key, value)
    with pytest.raises(SystemExit):
        site.build()


def test_site_build_writes_page_structured_data_and_sitemap(monkeypatch, tmp_path):
    monkeypatch.setenv("SHIELD_BRAND", "Test </script><script>alert(1)</script> Shield")
    out = site.build(tmp_path / "dist")
    page = (out / "index.html").read_text()
    data = json.loads(page.split('<script type="application/ld+json">')[1].split("</script>")[0])
    org, service = data["@graph"]
    assert org["@type"] == "Organization" and service["@type"] == "Service" and "<script>alert" not in page
    assert [o["price"] for o in service["offers"]] == [497, 500, 1000] and "$1,000" in page
    assert SETTINGS["SHIELD_LINK_AUDIT"] in page and 'property="og:url"' in page and "calendly-inline-widget" in page
    assert (out / "robots.txt").read_text().endswith("Sitemap: https://shield.test/sitemap.xml\n")
    assert "<loc>https://shield.test/</loc>" in (out / "sitemap.xml").read_text()
    assert (out / "llms.txt").read_text().startswith("# Test")


def fake_stripe(monkeypatch, sessions, subscription="active"):
    def stripe(path, **params):
        if path == "payment_links":
            return {"has_more": False, "data": [{"id": "plink_a", "url": SETTINGS["SHIELD_LINK_AUDIT"]},
                                                {"id": "plink_s", "url": SETTINGS["SHIELD_LINK_SHIELD"]}]}
        if path == "checkout/sessions":
            return {"has_more": False, "data": sessions}
        assert path == "subscriptions/sub_123"
        return {"id": "sub_123", "status": subscription}
    monkeypatch.setattr(automate, "stripe", stripe)


def session(sid, link="plink_a", status="complete", paid="paid", sub=None):
    fields = [{"key": "companyname", "label": {"type": "custom", "custom": "Company name"}, "text": {"value": "Acme Law"}},
              {"key": "website", "label": {"type": "custom", "custom": "Website domain"}, "text": {"value": "www.firm.test"}}]
    return {"id": sid, "payment_link": link, "status": status, "payment_status": paid, "created": 1798000000,
            "subscription": sub, "customer_details": {"email": "owner@firm.test"}, "custom_fields": fields}


def test_poll_onboards_each_paid_session_once(monkeypatch, tmp_path):
    fake_stripe(monkeypatch, [session("cs_1"), session("cs_2", status="open", paid="unpaid"), session("cs_3", link="plink_z")])
    assert automate.poll() == ["firm-test"]
    client = json.loads((tmp_path / "clients/firm-test/client.json").read_text())
    assert (client["tier"], client["domain"], client["company"], client["authorized"]) == ("audit", "firm.test", "Acme Law", "")
    welcome = read_eml(tmp_path / "clients/firm-test/drafts/welcome.eml")
    assert welcome["To"] == "owner@firm.test" and SETTINGS["SHIELD_ONBOARDING_URL"] in welcome.get_content()
    assert automate.poll() == []
    with pytest.raises(SystemExit, match="authorization"):
        automate.deliver("firm-test")
    assert not (tmp_path / "clients/firm-test/scans").exists()


def test_reports_after_authorization_and_monthly_diff(monkeypatch, tmp_path):
    fake_stripe(monkeypatch, [session("cs_9", link="plink_s", sub="sub_123")])
    use_web(monkeypatch), use_tls(monkeypatch)
    use_dns(monkeypatch, {**GOOD_DNS, ("firm.test", "TXT"): []})
    automate.poll()
    path = tmp_path / "clients/firm-test/client.json"
    path.write_text(json.dumps({**json.loads(path.read_text()), "authorized": "signed 2026-12-17, form AUTH-001"}))
    automate.deliver("firm-test")  # authorization now on record: the first report is made
    assert len(list((tmp_path / "clients/firm-test/scans").glob("*.json"))) == 1
    use_dns(monkeypatch, {**GOOD_DNS, ("_dmarc.firm.test", "TXT"): ["v=DMARC1; p=none"]})
    assert automate.monthly() == 1
    [draft] = (tmp_path / "clients/firm-test/drafts").glob("report-*.eml")
    msg = read_eml(draft)
    text = msg.get_body(preferencelist=("plain",)).get_content()
    assert "New since last time: DMARC only monitors (p=none)." in text and "Fixed since last time: No SPF record." in text
    assert [a.get_filename() for a in msg.iter_attachments()] == [f"firm.test-{draft.stem[7:]}.pdf"]
    assert "Scan authorization on file" in next((tmp_path / "clients/firm-test/reports").glob("*.md")).read_text()
    fake_stripe(monkeypatch, [], subscription="canceled")
    assert automate.monthly() == 0


def test_new_payer_for_a_known_domain_must_sign_again(monkeypatch, tmp_path):
    fake_stripe(monkeypatch, [session("cs_1")])
    automate.poll()
    path = tmp_path / "clients/firm-test/client.json"
    path.write_text(json.dumps({**json.loads(path.read_text()), "authorized": "signed 2026-12-17, form AUTH-001"}))
    fake_stripe(monkeypatch, [{**session("cs_2"), "customer_details": {"email": "someone@else.test"}}])
    assert automate.poll() == ["firm-test"] and json.loads(path.read_text())["authorized"] == ""
    with pytest.raises(SystemExit, match="authorization"):
        automate.deliver("firm-test")


def test_pins_and_settings_stay_in_step():
    pins = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["dependencies"]
    locked = {line.lower() for line in (ROOT / "requirements.txt").read_text().splitlines() if "==" in line}
    assert all(pin.lower() in locked for pin in pins)
    code = "".join(p.read_text() for p in (ROOT / "cgshield").glob("*.py"))
    used = set(re.findall(r'"((?:SHIELD|STRIPE|HIBP|SHODAN)_[A-Z_]+)"', code)) | set(site.REQUIRED)
    used |= {f"SHIELD_{key.upper()}" for key in site.OPTIONAL}
    listed = set(re.findall(r"^([A-Z_]+)=", (ROOT / ".env.example").read_text(), re.M))
    assert used <= listed, sorted(used - listed)
