"""Build the landing page into dist/: index.html, llms.txt, robots.txt and sitemap.xml.

Every link and fact comes from .env. The build stops when a required value is missing, a link
is not https, or a value still holds a placeholder, so a page with a dead buy button never ships.
"""
import argparse
import datetime as dt
import html
import json
from pathlib import Path

from . import common
from .common import env

REQUIRED = ("SHIELD_BRAND", "SHIELD_LEGAL_NAME", "SHIELD_CONTACT_EMAIL", "SHIELD_SITE_URL", "SHIELD_BOOKING_URL",
            "SHIELD_LINK_AUDIT", "SHIELD_LINK_SHIELD", "SHIELD_LINK_AUTOMATE")
OPTIONAL = {"tagline": "", "og_image": "", "cancel_terms": "", "currency": "USD", "area_served": "US",
            "price_audit": "497", "price_shield": "500", "price_automate": "1000"}
TIERS = (("audit", "Audit", "one time", ["External attack-surface review of your domain", "SPF, DKIM and DMARC email checks",
                                         "Website certificate and security header checks",
                                         "Breach check of your company email addresses",
                                         "PDF report with your top 5 fixes in plain English"]),
         ("shield", "Shield", "per month", ["Everything in the Audit, rerun every month", "Email summary of what changed",
                                            "Patch and configuration checklist", "30-minute call every month"]),
         ("automate", "Shield+Automate", "per month", ["Everything in Shield",
                                                       "2 AI automations built for your firm every month"]))


def settings() -> dict:
    s = {key.removeprefix("SHIELD_").lower(): env(key).strip() for key in REQUIRED}
    s.update({key: env(f"SHIELD_{key.upper()}", default).strip() for key, default in OPTIONAL.items()})
    links = [k for k in s if k.endswith("url") or k.startswith("link") or k == "og_image"]
    bad = [k for k in [*links, "contact_email"]
           if s[k] and ("example" in s[k].lower() or (k in links and not s[k].startswith("https://")))]
    if bad:
        raise SystemExit(f"Fix before publishing: {', '.join(bad)}. Links must be https and nothing may be a placeholder.")
    s["site_url"] = s["site_url"].rstrip("/") + "/"
    s["tiers"] = [{"name": name, "period": period, "link": s[f"link_{key}"], "features": features,
                   "price": int(s[f"price_{key}"]), "amount": f"${int(s[f'price_{key}']):,}"}
                  for key, name, period, features in TIERS]
    return s


def jsonld(s: dict) -> str:
    org = {"@type": "Organization", "@id": f"{s['site_url']}#org", "name": s["brand"], "legalName": s["legal_name"],
           "url": s["site_url"], "email": s["contact_email"]}
    service = {"@type": "Service", "name": f"{s['brand']} external security audit and monitoring",
               "serviceType": "Cybersecurity assessment", "provider": {"@id": org["@id"]}, "areaServed": s["area_served"],
               "audience": {"@type": "BusinessAudience",
                            "numberOfEmployees": {"@type": "QuantitativeValue", "minValue": 5, "maxValue": 50}},
               "offers": [{"@type": "Offer", "name": t["name"], "price": t["price"], "priceCurrency": s["currency"],
                           "url": t["link"], "description": f"{t['period']}: {'; '.join(t['features'])}"}
                          for t in s["tiers"]]}
    # "<" escaped so no value can close the script tag that holds this JSON
    return json.dumps({"@context": "https://schema.org", "@graph": [org, service]}, indent=1).replace("<", "\\u003c")


def build(out: Path = Path("dist")) -> Path:
    s, today = settings(), dt.date.today().isoformat()
    out.mkdir(parents=True, exist_ok=True)
    page = common.render("index.html.j2", autoescape=True, s=s, jsonld=jsonld(s), year=today[:4])
    (out / "index.html").write_text(page, encoding="utf-8")
    (out / "llms.txt").write_text(common.render("llms.txt.j2", s=s), encoding="utf-8")
    (out / "robots.txt").write_text(f"User-agent: *\nAllow: /\n\nSitemap: {s['site_url']}sitemap.xml\n", encoding="utf-8")
    (out / "sitemap.xml").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
        f"  <url><loc>{html.escape(s['site_url'])}</loc><lastmod>{today}</lastmod></url>\n</urlset>\n", encoding="utf-8")
    return out


def main(argv: list[str] | None = None) -> None:
    common.setup()
    ap = argparse.ArgumentParser(description="Build the landing page into a folder you upload to any static host.")
    ap.add_argument("--out", type=Path, default=Path("dist"))
    out = build(ap.parse_args(argv).out)
    print(f"Built {out}: index.html, llms.txt, robots.txt, sitemap.xml. Upload the folder's contents to your site.")


if __name__ == "__main__":
    main()
