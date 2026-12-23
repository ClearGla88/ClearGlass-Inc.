# 15-minute discovery call

Before the call: run `python -m cgshield.scan {domain} --client "{company}"` and open the PDF.
Have the three Payment Links ready. Take notes; never ask for passwords or patient or client data.

## 0:00 to 1:30 Open

"Thanks for making time. Here is what I would like to do in 15 minutes: hear how your email and
website are set up today, show you two things the public checks found, and if it makes sense,
explain how the audit works. If it is not a fit, I will say so. Sound good?"

## 1:30 to 5:00 Their situation (ask, then listen)

1. Who looks after your email and website today: someone in-house, an outside IT company, or nobody in particular?
2. Which email do you use: Microsoft 365, Google Workspace, something else?
3. Has anyone ever received a fake email that looked like it came from your firm, or a fake invoice?
4. Has a client, insurer or partner ever asked you security questions you could not answer easily?
5. If you found a problem tomorrow, who would fix it?

## 5:00 to 10:00 Show two findings (screen share the PDF)

Pick the top two from their report. For each:

- What it is, in one sentence, using the report's wording.
- What it allows, without exaggeration: "This means..." not "You will be hacked..."
- Who fixes it and roughly how long it takes.

Then: "These came from the free outside checks. The audit adds your breach exposure and, if you
list them, your public IP addresses, and you get the full report with the fixes in order."

## 10:00 to 13:00 Offer

- Audit, ${price_audit} one time: the full outside review and the PDF, plus a call to go through it.
- Shield, ${price_shield} a month: the same checks every month, an email when something changes,
  a patch and configuration checklist, and a 30-minute call each month.
- Shield+Automate, ${price_automate} a month: Shield plus two small automations a month for the firm.

"Most firms start with the audit. If the report is useful, Shield keeps it current."

## 13:00 to 15:00 Next step

- Yes: send the Payment Link in the chat or by email while you are still on the call. Explain that
  nothing is scanned until they sign the one-page authorization, which arrives by email after payment.
- Not now: "Would it help if I sent the fix steps for the top finding so your IT person can look?"
  Then put a reminder in your calendar, not in a sequence tool.
- No: thank them, and add them to the suppression file if they ask not to be contacted.

## After the call

Log the result in the KPI table in `LAUNCH_PLAN.md`. If they paid, watch for `poll` to create the
client folder and the welcome draft, and send the welcome email the same day.
