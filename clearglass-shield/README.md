# ClearGlass Shield

A productized security service for US small businesses (5 to 50 people), run by one person with
a few commands. It finds prospects, scores what anyone can see about their email and website,
writes unsent outreach drafts, sells through Stripe Payment Links, and turns each paid,
authorized client into a PDF report with a drafted email. The brand name is a setting
(`SHIELD_BRAND`).

Status: nothing here is live. No email is ever sent by this code: every message is an `.eml`
draft that a person reviews and sends. Read `COMPLIANCE.md` before the first email or scan.

## How it fits together

```
 leads.py                      site.py                        Stripe (Payment Links)
 niche + city                  .env -> dist/                  buyer pays, types company
   |  OpenStreetMap              index.html, llms.txt,          name and website domain
   v                             robots.txt, sitemap.xml                 |
 scan.py (passive) ---+                 |  you upload to any             v
 SPF DMARC DKIM TLS   |                 |  static host          automate.py poll (every 15 min)
 headers              |                 v                         clients/<name>/client.json
   |                  |          buyer clicks a tier ----------> drafts/welcome.eml (form link)
   v                  |                                                  |
 out/leads-*/         |                              client signs the authorization form
   leads.csv          |                              you record it in client.json
   drafts/*.eml  <----+                                                  |
 (you review,                                                            v
  you send)          scan.py + --ip / breach  <------------  automate.py deliver <name>
                     only with a signed                        scans/<date>.json
                     authorization                             reports/<domain>-<date>.pdf
                                                               drafts/report-<date>.eml
                                                                         |
                                       automate.py monthly (the 1st) ----+
                                       active Shield subscriptions only: rescan, diff, draft
```

## Setup (about 10 minutes for the code; the accounts take longer)

You need Python 3.11 or newer. Run everything from this folder.

macOS or Linux:

```bash
cd clearglass-shield
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env && mkdir -p data
python -m pytest -q          # optional: pip install pytest==9.2.0 first
```

Windows PowerShell:

```powershell
cd clearglass-shield
py -m venv .venv; .\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
Copy-Item .env.example .env; New-Item -ItemType Directory -Force data | Out-Null
```

Then fill in `.env`. Every key is explained there. The commands refuse to run when a required
value is missing, and the site build refuses placeholders and links that are not https.

### Accounts to set up once

1. **Sending mailbox** on your own domain with SPF, DKIM and DMARC passing. Send from it by hand.
2. **Postal address** for `SHIELD_POSTAL_ADDRESS`: a street address, a PO box registered with
   USPS, or a private mailbox at a commercial mail receiving agency (CAN-SPAM accepts these).
3. **Stripe**: create three Payment Links (Audit one-time, Shield monthly, Shield+Automate
   monthly). On each, add two custom text fields labelled `Company name` and `Website domain`.
   Put the three `https://buy.stripe.com/...` URLs in `SHIELD_LINK_*`. Create a restricted key with
   read access to Checkout Sessions, Payment Links and Subscriptions and nothing else, and put it
   in `STRIPE_API_KEY`. Do all of this in test mode first, buy each link once with a test card,
   and run `python -m cgshield.automate poll`. If it says no link matches, stop and check the URLs
   before going live.
4. **Calendly**: a 15-minute event. Its public URL goes in `SHIELD_BOOKING_URL` (any https booking
   page works; only Calendly gets an inline embed).
5. **Authorization form**: any e-signature or form tool. URL in `SHIELD_ONBOARDING_URL`. Fields:
   company legal name, signer name and title, the domain(s) to scan, public IP addresses
   (optional), a consent statement that matches the signed authorization text, signature and date.
6. **Optional paid data**: Have I Been Pwned (`HIBP_API_KEY`; breach search works only for
   domains verified in your HIBP dashboard) and Shodan (`SHODAN_API_KEY`; confirm your plan
   allows commercial use).

## Daily use

```bash
# Prospects: score up to 60 law firms in a city, write leads.csv and drafts for US businesses
python -m cgshield.leads law "Austin, Texas"
python -m cgshield.leads accounting "Denver, Colorado" --max 30
python -m cgshield.leads law "my list" --csv my-list.csv --country us   # your own list instead of OpenStreetMap

# One-off passive scan with a PDF (a prospect demo or a manual audit)
python -m cgshield.scan firm-domain.com --client "Firm Name LLP"
# Port and breach lookups need the signed authorization reference
python -m cgshield.scan firm-domain.com --ip 203.0.113.10 --breach --authorized-by "signed 2027-01-05, form AUTH-001"

# Landing page: build dist/ and upload it to any static host
python -m cgshield.site

# Clients
python -m cgshield.automate poll              # onboard new paid checkouts (drafts a welcome email)
python -m cgshield.automate deliver firm-com  # after the signed authorization is recorded
python -m cgshield.automate monthly           # rescan active Shield subscriptions, draft the change summary
```

Niches: `law`, `clinic`, `accounting`, `agency`, `contractor`.

### The one manual step that matters

`poll` never scans anyone. When the signed authorization comes back, open
`clients/<name>/client.json`, set `"authorized"` to a reference you can find again (for example
`"signed 2027-01-05, form AUTH-001"`), add any IPs the client listed to `"ips"`, set
`"hibp_verified": true` only after the domain is verified in your HIBP dashboard, then run
`deliver`. If a different email pays for a domain already on file, the stored authorization is
cleared and the new payer signs again.

### Schedules

cron (macOS or Linux):

```
*/15 * * * * cd /path/to/clearglass-shield && .venv/bin/python -m cgshield.automate poll >> data/poll.log 2>&1
0 14 1 * *   cd /path/to/clearglass-shield && .venv/bin/python -m cgshield.automate monthly >> data/monthly.log 2>&1
```

Windows Task Scheduler:

```powershell
schtasks /Create /SC MINUTE /MO 15 /TN "Shield poll" /TR "cmd /c cd /d C:\path\to\clearglass-shield && .venv\Scripts\python -m cgshield.automate poll >> data\poll.log 2>&1"
schtasks /Create /SC MONTHLY /D 1 /ST 14:00 /TN "Shield monthly" /TR "cmd /c cd /d C:\path\to\clearglass-shield && .venv\Scripts\python -m cgshield.automate monthly >> data\monthly.log 2>&1"
```

### Sending a draft

Drafts are `.eml` files with an `X-Unsent: 1` header. Outlook for Windows opens these as
editable drafts. Other mail apps may open them read-only; then copy the text into a new message.
Read every draft before you send it. Add anyone who opts out to `data/suppression.txt` (one
address or one whole domain per line) the same day.

## Where things live

| Path | What | In git? |
|------|------|---------|
| `cgshield/` | the code, templates and finding copy (`findings.toml`) | yes |
| `tests/` | offline tests; nothing touches the network | yes |
| `sales/` | outreach copy, call script, objection sheet | yes |
| `.env` | your settings and keys | never |
| `data/` | Stripe state, suppression list, logs | never |
| `clients/` | client records, scans, reports, drafts | never |
| `out/`, `dist/` | lead lists, demo reports, the built site | never |

`clients/` and `out/` hold personal and client data. Keep them off any public repository and
follow the retention rules in `COMPLIANCE.md`.

## Size

Custom code: 698 lines (comments, docstrings and blank lines excluded; 858 physical lines),
counted over the five Python modules and the page template. `automate.py` is 106 code lines,
over its 100-line target by 6. Report copy, email templates and tests are not counted.

## Known limits

- The TLS grade is this tool's own A/B/C/F label, not an SSL Labs grade.
- DKIM is checked at nine common selector names; "not found" can mean a selector we did not try.
- A check that fails (timeout, bot wall) is listed under "Not checked" and never scored as fine.
- The Tailwind Play CDN on the landing page is meant for development; for production, build the
  CSS or move to a host that compiles it.
- Breach results need the client's domain verified with Have I Been Pwned. Until then the report
  says the breach check did not run.
