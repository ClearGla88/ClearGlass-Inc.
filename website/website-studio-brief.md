# Website Design & Development
## Page strategy and structure

The page serves founders and technical buyers evaluating a website engagement. Its conversion goal is an email brief that identifies the audience, desired action and deadline.

| Section | Purpose |
| --- | --- |
| Hero | Establish the business outcome and give returning visitors a direct path to inquiry. |
| Problem | Trace one referral through a slow mobile experience and a demanding form. |
| Approach | Connect the buyer’s decision to evidence, navigation and page structure. |
| Capabilities | Describe concrete architecture, interface, performance and ownership deliverables. |
| Process | Give each stage a reviewable output from discovery through optimization. |
| Stack | Explain the job of each layer and where integration requires a provider. |
| Credibility | Offer inspectable acceptance criteria and access to the engineering studio. |
| Inquiry | Request three details and expose the project inbox directly. |

## Complete page copy
Website design & development 

A clear path from first visit to first inquiry. 

We design and build fast, accessible websites around the decision your customer came to make. Your team gets a site it can run, measure and extend. 

Discuss your website ↗ 

Architecture study Three layers of a website 

The problem 

Interest gets lost between pages. 

A referral lands on your homepage. The service is buried in a menu, the examples load slowly on mobile, and the contact form asks for details the buyer doesn’t have. Each step gives them a reason to leave. 

Our approach 

Design around one real decision. 

We map what the buyer needs to know, where they need evidence and when they’re ready to talk. That map becomes the navigation, page structure and inquiry flow. 

Capabilities 

What goes into the build 

Architecture & search 

A content map gives each service a clear home. Descriptive links, semantic headings and page metadata help visitors and search engines find it. 

Responsive interfaces 

Reusable front-end components adapt to narrow screens, enlarged text and keyboard input. Focus states, form labels and readable surfaces carry through every template. 

Speed & conversion 

We size assets for the screen, limit scripts and test the route from landing page to inquiry. We agree on what counts as a qualified inquiry before choosing what to measure. 

Release & ownership 

Versioned source, repeatable builds and a release guide let your team review a change and recover an earlier version. We review dependencies and keep credentials outside the browser. 

Process 

Five stages, each with a deliverable 

Discover 

Agree on the audience, the buying decision and the acceptance criteria. 

Design 

Review a mobile prototype of the highest-value customer journey. 

Build 

Turn approved content and layouts into reusable, tested templates. 

Launch 

Check links, redirects and the inquiry path. Rehearse the release and rollback. 

Optimize 

Compare agreed measures with the baseline and prioritize the next change. 

Technical stack 

Tools your team can own 

Interface 

Semantic HTML and modern CSS deliver the core experience. JavaScript supports interactions that need it. 

Delivery 

Git records changes. GitHub Pages serves static builds. Review and release steps can run through GitHub Actions. 

Integrations 

For booking, CRM or form processing, we map the data flow, access requirements and failure handling before connecting a provider. 

Acceptance & handoff 

Evidence you can inspect 

At scoping, choose the pages, devices and user tasks that matter. At handoff, review the keyboard walkthrough, load measurements under recorded test conditions and the release guide. Your team should be able to edit a service, preview it and publish it from those instructions. 

Explore the web engineering studio → 

Project inquiries 

Where does your website lose people? 

Send your current URL, the action you want visitors to take and any launch deadline. If this is a new site, tell us who your first customer will be. 

Email a project brief ↗ 

desmond@clearglassinc.com

## Implementation

The static HTML and CSS ship through the existing Pages build. The inquiry opens an email draft. No JavaScript is required.

### Image quality and motion enhancement (2026-12-03)

- The hero is a decorative inline SVG with an explicit viewBox and dimensions, non-scaling strokes, no raster source, and a reserved CSS layout box. No responsive raster pipeline is needed for this route; do not rasterize it for Retina displays.
- The existing 1200 × 630 generic ClearGlass brand card is reused for social metadata only; it is not a page-load image. No new photography or synthetic detail is introduced.
- Motion is limited to two 640 ms decorative layer entrances, keyboard/hover arrow feedback and an optional decorative scroll line. Unsupported scroll timelines show the complete static line; reduced-motion users receive the static artwork. No animation library, script, autoplay loop, parallax, smooth-scroll override or WebGL is introduced.
- Budgets: CSS < 15 KiB gzip; HTML + CSS < 150 KiB uncompressed; added JS and third-party requests zero. These are source budgets, not field performance. Target p75 mobile and desktop separately: LCP <= 2.5 s, INP <= 200 ms, CLS <= 0.1. Lighthouse mobile >= 95 is a proposed lab target.
- From the repository root: `python3 -m unittest discover -s tests -p test_website_studio.py -v`. Serve locally with `python3 -m http.server 8765 --bind 127.0.0.1`; use the page route at 320/360/768/1280/1920px, DPR 1/2/3, normal/reduced motion, JS disabled, keyboard-only, forced colors and zoom. Check the skip link, navigation, inquiry mailto, layout overflow, contrast, browser errors, and Performance panel. Run axe and Lighthouse/WebPageTest where available; verify on real Safari/Firefox/Android and compare field data after separately authorized deployment. No production release is authorized by this change.
- Rollback before release: close the draft PR. After separately approved release, revert the enhancement commit and follow the approved release procedure.
