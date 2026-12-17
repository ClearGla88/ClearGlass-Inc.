# Compliance notes

This is an operating checklist, not legal advice. Items tagged `[LEGAL REVIEW]` need a lawyer,
`[CONFIRM]` needs an accountant or the vendor, `[VERIFY]` needs a check against the current terms,
and `[DECISION REQUIRED]` is the owner's call. Nothing tagged here is settled.

## 1. What the tool touches

| Who | What runs | Needs a signed authorization? |
|-----|-----------|-------------------------------|
| Prospect | DNS lookups (SPF, DMARC, MX, DKIM at common selectors), one TLS handshake on port 443, one GET of `https://` and one of `http://` home page | No. These are the requests any mail server or browser makes. Whether your state treats unsolicited assessment differently is `[LEGAL REVIEW]`. |
| Client | The same, plus Shodan's stored data for IPs the client listed, plus Have I Been Pwned's domain search | Yes. `deliver` refuses to run without `"authorized"` on file, and `scan --ip/--breach` refuses without `--authorized-by`. |

Never added, and never to be added without a new signed scope and a lawyer's review: port
scanning, vulnerability probing, login attempts, password testing, phishing tests, or any
request beyond the home page. Shodan lookups read Shodan's existing records; they do not touch
the client's servers. Private and reserved IP addresses are refused in code.

## 2. Email: CAN-SPAM (US recipients)

The FTC's guide applies to business-to-business email too. Every commercial message must:

- carry accurate From, To and routing information, and a subject that is not misleading;
- say it is an ad (the drafts say "This is a sales email");
- include a valid physical postal address: a street address, a USPS-registered PO box, or a
  private mailbox at a commercial mail receiving agency (`SHIELD_POSTAL_ADDRESS`);
- tell people how to opt out (reply "no thanks"), keep that working for at least 30 days after
  sending, and honor it within 10 business days without asking for anything but the address.

The code refuses to draft a sales email whose body lacks the postal address or the sales-email
line, and never drafts to an address or domain in `data/suppression.txt`. Add opt-outs to that
file the same day. You stay responsible for anyone who sends on your behalf. The FTC lists
penalties of up to $53,088 per violating email; the figure is adjusted for inflation every year
`[VERIFY current figure]`.

## 3. Email: sending from Canada (CASL)

The operator is in Ontario. CASL can apply to a message sent from a computer in Canada even when
the recipient is abroad (s. 12(1)). The regulation SOR/2013-221, s. 3(f), exempts a message the
sender reasonably believes will be opened in a listed foreign country (the United States is
listed) if it conforms to that country's anti-spam law. That is why drafts are written for US
prospects only. `[LEGAL REVIEW]` before the first send. Canadian prospects need CASL consent
(express or a specific implied basis) and are never drafted by this tool.

## 4. Deliverability rules that are not law

Gmail and Yahoo require every sender to pass SPF or DKIM, have valid forward and reverse DNS,
use TLS, and keep reported spam below 0.3%. Bulk-sender rules (DMARC, one-click unsubscribe)
start at 5,000 messages a day to Gmail; at 20 a day they do not apply, but publish DMARC anyway.
Send by hand from the real mailbox. Do not buy lists.

## 5. Personal information

- Prospect data (business names, published business emails and phone numbers) comes from
  OpenStreetMap or your own list. PIPEDA governs collection in Ontario's private sector; its
  business contact information exemption (s. 4.01) may cover B2B outreach `[LEGAL REVIEW]`.
- Never ask a client for passwords, API keys, MFA codes, or admin access. The authorization form
  collects only the company, signer, domains and optional public IPs.
- Clinics: Shield never needs patient data. Do not accept any. Shield is not a HIPAA compliance
  service and the site's FAQ says so. Whether any engagement needs a business associate
  agreement is `[LEGAL REVIEW]`.
- `clients/`, `out/` and `data/` never go into git. Keep them on an encrypted disk with backups.

## 6. Retention `[DECISION REQUIRED]`

Proposed defaults, to adopt or change:

| Data | Keep for | Then |
|------|----------|------|
| Lead lists and unsent drafts | 90 days if no reply | delete |
| Suppression list | as long as you send email | keep (it is how opt-outs are honored) |
| Client scans, reports, signed authorizations | the contract term plus 2 years `[LEGAL REVIEW]` | delete, except records your lawyer says to keep |
| Logs in `data/` | 90 days | delete |

## 7. Third-party terms

- OpenStreetMap data: ODbL; credit "OpenStreetMap contributors" wherever lead data is shown
  outside your own work. Nominatim: at most 1 request a second and an identifying User-Agent
  (`SHIELD_USER_AGENT`); add a contact URL or email to it. Overpass: one query per run.
- Have I Been Pwned: paid API key; domain search only for domains verified in your dashboard;
  attribution and commercial terms `[VERIFY]`.
- Shodan: commercial use depends on the plan `[VERIFY]`; reports credit Shodan as the source.
- Stripe: restricted key, read-only, in `.env` only. Never paste it into a ticket or chat.
- LinkedIn: send every message by hand. Its user agreement prohibits bots and automated messaging.

## 8. Business setup

- Professional licensing for security assessment work in each client's state `[LEGAL REVIEW]`.
- Sales tax on services in client states, and GST/HST on services sold from Ontario to US
  clients (exports of services can be zero-rated; conditions apply) `[CONFIRM]` with an accountant.
- Professional liability (technology errors and omissions) insurance `[DECISION REQUIRED]`.
- Service agreement and authorization-to-scan form: drafts are kept outside this repository and
  need a lawyer's review before first use.

## 9. Claims

Never write that a client is "secure", "compliant", "certified" or "protected", and never promise
an outcome. The report says the score measures only what the checks found. No testimonials,
client logos, case studies or statistics appear anywhere until they are real and you have
written permission to use them.
