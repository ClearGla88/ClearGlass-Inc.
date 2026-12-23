"""From payment to report, and the monthly rescan. Nothing here sends email: every message is a draft.

  poll      onboard new paid clients from your Stripe Payment Links (run every 15 minutes)
  deliver   after you record a client's signed authorization: scan, write the PDF, draft the report email
  monthly   rescan every retainer client whose Stripe subscription is active (run on the 1st)
"""
import argparse
import time
from pathlib import Path

from . import common, scan
from .common import env, log

CLIENTS, STATE = Path("clients"), Path("data/stripe_state.json")
TIERS = {"SHIELD_LINK_AUDIT": "audit", "SHIELD_LINK_SHIELD": "shield", "SHIELD_LINK_AUTOMATE": "automate"}


def stripe(path: str, **params) -> dict:
    """GET from the Stripe API. Use a restricted key that can only read."""
    resp = common.http("GET", f"https://api.stripe.com/v1/{path}", params=params,
                       headers={"Authorization": f"Bearer {env('STRIPE_API_KEY')}"})
    resp.raise_for_status()
    return resp.json()


def listing(path: str, **params):
    """Every object in a Stripe list, page by page."""
    while page := stripe(path, limit=100, **params):
        yield from page["data"]
        if not page.get("has_more") or not page["data"]:
            return
        params["starting_after"] = page["data"][-1]["id"]


def field(session: dict, *words: str) -> str:
    """What the customer typed into the custom field whose key or label contains one of the words."""
    for f in session.get("custom_fields") or []:
        if any(w in f"{f.get('key')} {(f.get('label') or {}).get('custom')}".lower() for w in words):
            return ((f.get("text") or {}).get("value") or "").strip()
    return ""


def onboard(session: dict, tier: str) -> str:
    who = session.get("customer_details") or {}
    company = field(session, "company", "business") or who.get("name") or "client"
    domain = common.domain_of(field(session, "domain", "website"))
    folder = CLIENTS / common.slug(domain or company)
    client = {"authorized": "", "ips": [], "hibp_verified": False, **common.load_json(folder / "client.json", {})}
    email = who.get("email") or ""
    if client.get("email", email).lower() != email.lower():  # a new payer signs their own authorization
        log.warning("%s: paid by a different email than the one on file; authorization cleared", folder.name)
        client.update(authorized="", ips=[], hibp_verified=False)
    client.update(company=company, domain=domain or client.get("domain", ""), email=email, tier=tier,
                  subscription=session.get("subscription") or client.get("subscription", ""), paid_session=session["id"],
                  paid_at=time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(session["created"])))
    common.save_json(folder / "client.json", client)
    common.draft(folder / "drafts" / "welcome.eml", client["email"], "onboarding_email.txt.j2", c=client,
                 form=env("SHIELD_ONBOARDING_URL"))
    log.info("new %s client: %s", tier, folder)
    return folder.name


def poll() -> list[str]:
    urls = {url: tier for key, tier in TIERS.items() if (url := env(key, "").strip())}
    links = {pl["id"]: urls[pl["url"]] for pl in listing("payment_links") if pl.get("url") in urls}
    if not links:
        raise SystemExit("No SHIELD_LINK_* URL matches a Payment Link here. Check the URLs and test or live mode.")
    state, new = common.load_json(STATE, {"seen": []}), []
    for s in listing("checkout/sessions", **{"created[gt]": int(time.time()) - 7 * 86400}):
        tier = links.get(s.get("payment_link") or "")
        if tier and s["id"] not in state["seen"] and (s.get("status"), s.get("payment_status")) == ("complete", "paid"):
            new.append(onboard(s, tier))
            state["seen"].append(s["id"])
            common.save_json(STATE, state)  # saved per client, so a crash never onboards anyone twice
    return new


def deliver(name: str) -> Path:
    folder = CLIENTS / name
    client = common.load_json(folder / "client.json") or {}
    proof = client.get("authorized")
    if not isinstance(proof, str) or not proof.strip():
        raise SystemExit(f'{name}: no signed authorization on record. In {folder / "client.json"}, set "authorized" '
                         'to a reference for the signed form, for example "signed 2027-01-05, form AUTH-001".')
    if not common.DOMAIN.match(client.get("domain", "")):
        raise SystemExit(f'{name}: set "domain" in {folder / "client.json"}.')
    before = next((common.load_json(p) for p in sorted((folder / "scans").glob("*.json"), reverse=True)), None)
    result = scan.run(client["domain"], client.get("ips", []), bool(client.get("hibp_verified")))
    result["facts"]["Scan authorization on file"] = proof
    day = result["scanned_at"][:10]
    common.save_json(folder / "scans" / f"{day}.json", result)
    pdf = scan.write_report(result, client["company"], folder / "reports")
    old = {f["key"]: f for f in (before or {}).get("findings", [])}
    now = {f["key"]: f for f in result["findings"]}
    common.draft(folder / "drafts" / f"report-{day}.eml", client["email"], "report_email.txt.j2", pdf, c=client,
                 r=result, before=before, new=[f for k, f in now.items() if before and k not in old],
                 fixed=[f for k, f in old.items() if k not in now])
    log.info("%s: report drafted with %s", name, pdf)
    return pdf


def monthly() -> int:
    env("STRIPE_API_KEY")
    done = 0
    for path in sorted(CLIENTS.glob("*/client.json")):
        client, name = common.load_json(path), path.parent.name
        if client.get("tier") not in ("shield", "automate"):
            continue
        try:  # one client's problem is logged and never stops the others
            sub = client.get("subscription", "")
            status = stripe(f"subscriptions/{sub}").get("status") if sub.startswith("sub_") and sub[4:].isalnum() else "missing"
            if status not in ("active", "trialing"):
                raise SystemExit(f"subscription {status}, so not rescanned")
            deliver(name)
            done += 1
        except (Exception, SystemExit) as exc:
            log.error("%s: %s", name, common.redact(str(exc)))
    return done


def main(argv: list[str] | None = None) -> None:
    common.setup()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=("poll", "deliver", "monthly"))
    ap.add_argument("client", nargs="?", help="for deliver: the client's folder name under clients/")
    args = ap.parse_args(argv)
    if args.command == "deliver" and not args.client:
        ap.error("deliver needs the client's folder name")
    run = {"poll": lambda: f"{len(poll())} new paid clients", "monthly": lambda: f"{monthly()} clients rescanned",
           "deliver": lambda: f"Report {deliver(args.client)}"}[args.command]
    print(f"{run()}. Review the drafts in clients/*/drafts before sending anything.")


if __name__ == "__main__":
    main()
