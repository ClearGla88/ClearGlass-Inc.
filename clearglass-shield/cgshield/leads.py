"""Lead engine: niche + city in, a scored CSV and unsent email drafts out.

Businesses come from OpenStreetMap (Nominatim finds the city, Overpass lists the
businesses) or from your own CSV. Email addresses come only from the public listing;
most rows will have none, and finding the right person is part of the daily work.
Every lead gets the same passive checks as a prospect report. Drafts are written for
US businesses only, and only when a real finding gives a reason to write.
"""
import argparse
import csv
import datetime as dt
from pathlib import Path

from . import common, scan
from .common import env

NICHES = {  # OpenStreetMap tag filters
    "law": ['["office"="lawyer"]'],
    "clinic": ['["amenity"~"^(clinic|doctors|dentist)$"]', '["healthcare"~"^(clinic|doctor|dentist|physiotherapist)$"]'],
    "accounting": ['["office"~"^(accountant|tax_advisor)$"]'],
    "agency": ['["office"="advertising_agency"]'],
    "contractor": ['["craft"~"^(electrician|plumber|hvac|roofer|carpenter)$"]'],
}
NOT_OWN_SITE = ("facebook.com", "instagram.com", "linkedin.com", "yelp.com", "google.com", "business.site")
FIELDS = "score name domain email phone top_finding findings status subject body website source".split()


def locate(city: str) -> tuple[int, str]:
    """The Overpass area id of the city's boundary, and its two-letter country code."""
    resp = common.http("GET", "https://nominatim.openstreetmap.org/search",
                       params={"q": city, "format": "jsonv2", "addressdetails": 1, "limit": 5})
    resp.raise_for_status()
    for place in resp.json():
        if place.get("osm_type") == "relation":
            return 3600000000 + int(place["osm_id"]), place.get("address", {}).get("country_code", "")
    raise SystemExit(f"No city boundary found for {city!r}. Try 'City, State'.")


def from_osm(niche: str, city: str) -> tuple[list[dict], str]:
    area, country = locate(city)
    body = "".join(f"nwr{flt}(area.a);" for flt in NICHES[niche])
    query = f"[out:json][timeout:90];area(id:{area})->.a;({body});out tags;"
    resp = common.http("POST", "https://overpass-api.de/api/interpreter", data={"data": query}, timeout=120)
    resp.raise_for_status()
    leads = []
    for element in resp.json().get("elements", []):
        tags = element.get("tags", {})
        website = tags.get("website") or tags.get("contact:website", "")
        if tags.get("name") and website:
            leads.append({"name": tags["name"], "website": website,
                          "email": (tags.get("email") or tags.get("contact:email", "")).split(";")[0].strip(),
                          "phone": tags.get("phone") or tags.get("contact:phone", ""),
                          "source": f"https://www.openstreetmap.org/{element['type']}/{element['id']}"})
    return leads, country


def status(row: dict, top: dict | None, country: str) -> str:
    if country != "us":
        return "not drafted: outside the US. Check that country's anti-spam law first (Canada: CASL consent)"
    if not top:
        return "not drafted: no medium or higher finding"
    if "@" not in row.get("email", ""):
        return "no published email: find the right person by hand"
    if common.suppressed(row["email"]):
        return "not drafted: on the suppression list"
    return "draft"


def process(leads: list[dict], country: str, out: Path) -> list[dict]:
    rows, seen = [], set()
    for lead in leads:
        domain = common.domain_of(lead.get("website", ""))
        if not lead.get("name") or not domain or domain in seen or domain.endswith(NOT_OWN_SITE):
            continue
        seen.add(domain)
        result = scan.run(domain)
        top = next((f for f in result["findings"] if scan.WEIGHTS[f["severity"]] >= 10), None)
        row = {**lead, "domain": domain, "score": result["score"], "top_finding": top["title"] if top else "",
               "findings": "; ".join(f["title"] for f in result["findings"]), "subject": "", "body": ""}
        row["status"] = status(row, top, country)
        if row["status"] == "draft":
            row["subject"], row["body"] = common.draft(
                out / "drafts" / f"{domain}.eml", row["email"], "cold_email.txt.j2", marketing=True, company=row["name"],
                domain=domain, finding=top, price=env("SHIELD_PRICE_AUDIT", "497"), legal_name=env("SHIELD_LEGAL_NAME"),
                address=env("SHIELD_POSTAL_ADDRESS"))
        rows.append(row)
    return sorted(rows, key=lambda r: -r["score"])


def main(argv: list[str] | None = None) -> None:
    common.setup()
    ap = argparse.ArgumentParser(description="Find, score and draft outreach to small businesses.")
    ap.add_argument("niche", choices=sorted(NICHES))
    ap.add_argument("city", help='for example "Austin, Texas"')
    ap.add_argument("--csv", type=Path, help="your own list (columns: name, website, email, phone, source)")
    ap.add_argument("--country", help="two-letter country of the businesses in --csv; drafts are written for us only")
    ap.add_argument("--max", type=int, default=60, help="most businesses to scan (default 60)")
    args = ap.parse_args(argv)
    if args.csv:
        if not args.country:
            ap.error("--csv needs --country, for example --country us")
        with args.csv.open(newline="", encoding="utf-8-sig") as fh:
            leads, country = list(csv.DictReader(fh)), args.country.lower()
    else:
        leads, country = from_osm(args.niche, args.city)
    out = Path("out") / f"leads-{common.slug(f'{args.niche} {args.city}')}-{dt.date.today()}"
    rows = process(leads[: args.max], country, out)
    out.mkdir(parents=True, exist_ok=True)
    with (out / "leads.csv").open("w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, FIELDS, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)
    drafted = sum(row["status"] == "draft" for row in rows)
    print(f"{len(rows)} businesses scored, {drafted} drafts written to {out}. Review every draft before you send it.")


if __name__ == "__main__":
    main()
