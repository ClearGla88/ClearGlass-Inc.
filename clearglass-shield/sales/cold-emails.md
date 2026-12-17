# Cold emails and follow-ups

Rules for every message here: US recipients only, sent by hand, one finding you actually saw in
their scan, the postal address and the opt-out line kept word for word, and nothing sent to an
address or domain in `data/suppression.txt`. Three messages per person, then stop.

Placeholders: {company} {domain} {finding_title} {finding_why} {price} {booking_url}
{your_name} {legal_name} {postal_address}

## Email 1: the finding (this is what `leads.py` drafts)

Subject: {company}: {finding_title}

Hi,

I ran a few public checks on {domain}, the same ones anyone on the internet can run, and one result stood out: "{finding_title}".
{finding_why}
It is usually a quick fix, and I'm glad to send you the steps for free. If you want the full picture, our ${price} audit covers your email, website and breach exposure in a plain-English report.
Open to a 15-minute call this week? You can pick a time here: {booking_url}

{your_name}
{legal_name}
{postal_address}

This is a sales email. If you would rather not hear from me, reply "no thanks" and I will not email you again.

## Email 2: invoice fraud angle (use when DMARC is missing or set to p=none)

Subject: Can someone send email as {domain}?

Hi,

Right now nothing tells other mail servers to reject email that pretends to come from {domain}. That is the setup fake-invoice emails rely on: a message that looks like it came from your firm, sent to your clients.
The fix is a DNS record called DMARC, and it can be rolled out in stages so your real email keeps flowing.
Want the exact record for your setup? Reply "steps" and I will send it, no charge. If you want someone to check the rest, I have 15-minute slots here: {booking_url}

{your_name}
{legal_name}
{postal_address}

This is a sales email. If you would rather not hear from me, reply "no thanks" and I will not email you again.

## Email 3: website angle (use for certificate or header findings)

Subject: {company} website: {finding_title}

Hi,

While checking how {domain} looks from the outside, I noticed: "{finding_title}". {finding_why}
Visitors and search engines see this too, and it is usually a setting your host or web developer can change in minutes.
I can send you the steps to forward to them. If you would like the full outside view of your email and website, that is our ${price} audit: {booking_url}

{your_name}
{legal_name}
{postal_address}

This is a sales email. If you would rather not hear from me, reply "no thanks" and I will not email you again.

## Follow-up 1 (3 working days later, same thread)

Subject: Re: {original subject}

Hi,

Following up on the note about {domain}. The offer of the free fix steps still stands; reply "steps" and they are yours.
If someone else handles your IT or website, I'm happy to send it to them instead. Who would that be?

{your_name}
{legal_name}
{postal_address}

This is a sales email. If you would rather not hear from me, reply "no thanks" and I will not email you again.

## Follow-up 2 (7 working days after the first email, the last one)

Subject: Re: {original subject}

Hi,

This is my last note about {domain}, so I will keep it short. "{finding_title}" is still showing in the public checks today.
If you ever want the steps or a second look, my calendar is here: {booking_url}. Either way, I will not follow up again.

{your_name}
{legal_name}
{postal_address}

This is a sales email. If you would rather not hear from me, reply "no thanks" and I will not email you again.
