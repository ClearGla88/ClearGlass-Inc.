# 30-day launch plan

Goal: 4 retainers ($2,000 a month), stretch 8 ($4,000). Volume: 20 cold emails and 10 LinkedIn
messages a day once the mailbox is warmed up. "Day" means a working day, so 30 days is about six
calendar weeks. Thresholds below are rules chosen for this plan, not industry benchmarks.

## Days 1 to 3: set up (no outreach yet)

| Day | Do | Done when |
|-----|----|-----------|
| 1 | Sending mailbox with SPF, DKIM, DMARC. Postal address. Stripe account, three test-mode Payment Links with the two custom fields, restricted read key. Calendly 15-minute event. Authorization form. Book the lawyer. | Each item has a working URL or record |
| 2 | Fill `.env`. `python -m cgshield.site`, upload `dist/`. Buy each tier once with a test card, run `poll`, record a test authorization for your own domain, run `deliver`, read the PDF and the draft. | You would send that report to a client |
| 3 | Lawyer reviews the service agreement and authorization form (or the date is booked). Pick 2 niches and 2 cities. Run `leads` for each. Read every draft. Update your LinkedIn headline to the offer. | 40 reviewed drafts ready, suppression file exists |

## Days 4 to 30: the daily routine (about 2 hours)

1. Morning: answer every reply. Opt-outs go into `data/suppression.txt` before anything else.
2. Send the day's emails by hand from the reviewed drafts. Send due follow-ups (follow-up 1 on
   day 3 after the first email, follow-up 2 on day 7; then stop: three messages per person, total).
3. Send 10 LinkedIn connection notes or messages by hand to owners and office managers in the
   same niches (`sales/linkedin-dm.md`).
4. Run `leads` for tomorrow when the reviewed-draft queue is under 40.
5. Log the day's numbers in the table below.

| Days | Cold emails a day | LinkedIn a day | Focus |
|------|-------------------|----------------|-------|
| 4 to 8 | 10 (new-mailbox warm-up; a recommendation) | 10 | Calls from the first replies |
| 9 to 15 | 20 if the rules below allow | 10 | First audit sold; deliver within 2 business days of the signature |
| 16 to 22 | 20 | 10 | Every audit report call ends with the Shield offer |
| 23 to 30 | 20 | 10 | Follow up every audit client who has not chosen a retainer |

Totals if the plan runs as written: 490 cold emails (5 x 10 + 22 x 20) and 270 LinkedIn messages.

Weekly review on days 10, 15, 20, 25 and 30: fill in the table, apply the rules, change one thing
at a time.

## KPIs

- Reply rate = replies / delivered emails
- Positive reply rate = replies asking a question or a call / delivered emails
- Calls booked, calls held
- Close rate = paid audits / calls held
- Retainer rate = Shield or Shield+Automate / audits delivered
- MRR = sum of active retainers in Stripe (count money only when Stripe shows it paid)

| Week | Emails delivered | Bounces | Replies | Positive | LinkedIn sent | Calls held | Audits paid | Retainers | MRR |
|------|------------------|---------|---------|----------|---------------|------------|-------------|-----------|-----|
| 1 | | | | | | | | | |
| 2 | | | | | | | | | |
| 3 | | | | | | | | | |
| 4 | | | | | | | | | |
| 5 | | | | | | | | | |
| 6 | | | | | | | | | |

Arithmetic, not a forecast: emails needed for one retainer = 1 / (positive reply rate x calls
held per positive reply x close rate x retainer rate). Use your own week-1 and week-2 numbers.
Do not plan with someone else's averages.

## Rules

- Any day with more than 3% bounces: stop, clean the list, resume the next day.
- Any spam complaint or blocklist listing: pause cold email for 48 hours, review the copy and
  the list sources.
- 150 delivered emails and no positive reply: change the subject line or the niche before
  sending more of the same.
- Replies but no calls: lead with the free fix steps instead of the call.
- 5 calls held and no sale: rewrite the offer with `sales/objections.md` before more calls.
- Never send to anyone outside the US from this tool, and never send a fourth message.
