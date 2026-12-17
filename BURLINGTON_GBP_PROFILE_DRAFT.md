# Google Business Profile — ClearGlass Inc. (draft to paste)

This is the owner decision of 2026-12-11 (`MISSION_OBJECTIVES.json`, `owner_decisions`) turned into profile fields. ClearGlass meets clients in person at their sites during set hours, so it qualifies as a service-area business (policy fact F1).

Only the owner can create and verify the profile, at business.google.com. Nothing here has been submitted. Fields marked `[CONFIRM]` or `[DECISION REQUIRED]` need the owner's answer before they are entered.

## Rules this draft follows

| Rule | Google's wording | Source |
|---|---|---|
| Eligibility | "To qualify for a Business Profile, a business must make in-person contact with customers during its stated hours." | F1 |
| Address | "If you're a service-area business, you should hide your business address from customers." | F2 |
| Name | "Your name should reflect your business's real-world name, as used consistently on your storefront, website, stationery, and as known to customers." | F5 |
| Service area | "shouldn't extend farther than about 2 hours of driving time from where your business is based" | F4 |
| Categories | "Use as few categories as possible to describe your overall core business from the provided list." | [Guidelines](https://support.google.com/business/answer/3038177?hl=en) |
| Description | "Do not include URLs or HTML code." and "Do not exceed 750 characters in the description field." | [Edit your Business Profile](https://support.google.com/business/answer/3039617?hl=en) |

## Fields

| Field | Enter | Note |
|---|---|---|
| Business name | `ClearGlass Inc.` | Exactly this. No "Burlington", "cybersecurity" or other keywords. |
| Business type | Service-area business: you visit clients | Enter your real address for verification, then choose not to show it. Never use a mailbox or an unstaffed office (F3). |
| Service area | Burlington ON, Oakville ON, Milton ON, Halton Hills ON, Hamilton ON | List only places you actually travel to `[CONFIRM]`. |
| Primary category | Pick in Google's category box | Google doesn't publish its category list. Type "security" and "consultant", then pick the single most specific entry that matches cybersecurity consulting `[CONFIRM]`. Add a second category only if a large share of the work is something else. |
| Hours | Your real hours for meeting clients | `[DECISION REQUIRED]`. Eligibility depends on stated hours (F1). |
| Phone | `+1 289-707-0269` | The number the live website publishes `[CONFIRM it is the business line]`. |
| Website | `https://www.clearglassinc.com/?utm_source=google&utm_medium=organic&utm_campaign=gbp` | The tag lets GA4 count profile clicks separately. Switch it to the Burlington page once that exists. |
| Services | AI automation architecture; Cybersecurity and risk advisory; Legal-tech and OSINT investigation systems | From the live homepage's Services section. Keep only what you sell to local clients `[CONFIRM]`. |
| Photos | Logo, plus real photos of your work | No stock photos dressed up as your office or clients. |

### Description (672 characters, no URLs)

```text
ClearGlass Inc. helps Burlington, Halton and Hamilton businesses reduce cyber risk and put AI automation to work safely. We meet clients on site to map how their work and data actually flow, then deliver practical results: security reviews that turn risk into clear controls and priorities, governed AI workflows with human approval steps, and evidence-tracked investigation workflows for legal and compliance teams. Every engagement has a defined scope, plain-language findings and a remediation plan your team can carry out. ClearGlass Inc. is led by founder and software architect Desmond Otieno Odhiambo and works with small and mid-sized organizations across Ontario.
```

## After Google verifies the profile

1. Ask every client with a completed engagement for a review, the same way, with no incentive and no score-based filter (F8). Use script 7 in `BURLINGTON_OUTREACH_SCRIPTS.md`.
2. Approve a geo-grid centred on the profile's location and run the first export through `tools/geo_grid.py import`. A grid centred on a home address stays out of this public repository.
3. After 60 days of verified, active status, the owner may apply for read-only Business Profile API access (F11).

CLEARGLASS: See Through Everything
