# Agent City dashboard

Source and tests of the owner's private claude.ai artifact titled **Agent City**. It is an isometric status
dashboard of 16 agent towers, CEO through COMPLIANCE, with a heads-up display, an inspector and an event log.

- **What it reads:** three claude.ai connectors, using read-only tools only:
  - Gmail `search_threads`
  - Stripe `list_available_accounts_or_orgs` and `stripe_api_read`
  - Slack `slack_list_unreads`
- **What it keeps:** since 2026-12-27, its own state in the artifact's private per-user database.

This is not the `agent-city/` proposal and implements none of it. Which product the name Agent City should mean is
open decision D-16 in `agent-city/DESIGN.md`.

## Layout

| Path | What it is |
|---|---|
| `source/` | Artifact version `1798493999-4995`, live since 2026-12-28 (35 files) |
| `original/` | Artifact version `1798171387-0759`, the version before saved state (33 files), kept for rollback |
| `test/` | Browser suite (`suite.cjs`), unit checks (`unit.mjs`), and the probes used during the fix |
| `package.json` | Declares the Node test project. It also keeps this folder off GitHub Pages: `tools/build_pages_site.py` skips any top-level folder that holds a `package.json`. Removing it would put these pages on the public site. |

The live artifact changes through the claude.ai artifact tools, not through this repository. Merging here changes
nothing on claude.ai, and changing the artifact doesn't update this copy.

## What changed from `original/` to `source/`

| # | Defect in `original/` | Fix in `source/` |
|---|---|---|
| D3 | Nothing was saved. Every load, refresh or reopen started from defaults. | The event log, last good readings and feed history are saved in the private database (`js/core/persist.js`). View settings are saved in the browser (`js/core/prefs.js`). |
| D1 | `.panel` and `.inspector` set `display:flex`, which overrode `hidden`. Empty sheets covered the dock on phones and a third of the city on desktop. | `[hidden] { display: none !important; }` in `css/app.css` |
| D2 | While the connectors connected, every source showed "error · no adapter". | A "connecting…" state |
| D5 | A message pointed to a README the artifact doesn't have. | Removed |
| D4 | Every load requests the optional `config.js`, which doesn't exist: a harmless 404. | Not changed |

- Restored items are labelled "saved" and never count as reads from the current visit.
- Test-data (fixture) mode never saves.
- The Logs panel shows whether saving works, and has a two-step "Clear saved data" button.

## Fixes after review (2026-12-28)

Codex's review of PR #127 found three defects in `source/` as first committed (version `1798387556-3e5b`). All three
are fixed in version `1798493999-4995`.

| # | Defect | Fix |
|---|---|---|
| F1 | A connector reply flagged `isError` was parsed as data. An error text holds no threads, so Gmail and Slack showed 0 unread, and that zero replaced the saved good reading. The original parsed replies the same way; saved state made the zero outlast a reload. | `connectorResult` in `js/adapters/connectors.js` throws on such a reply. The read fails and the last good reading is kept. |
| F2 | Every Stripe amount was divided by 100, so 500 JPY showed as 5. Also in the original. | A divisor per currency: 1 for Stripe's zero-decimal currencies, 1000 for its three-decimal ones, 100 for the rest. UGX and ISK divide by 100 because their API amounts stay two-decimal. Rows are summed in minor units before dividing. |
| F3 | "Clear saved data" deleted the documents. Another open tab or device still held the old data and saved it back. | Clearing writes empty documents with a clear marker (`gen`, `at`). Every save carries the newest marker and leaves out anything older. A view that sees a newer marker takes restored items off its screen and saves only new activity. A view that knows the marker repairs a save that lands on top of it. |

Clearing is now refused, with a log line saying why, until the saved state has loaded, and when the store holds data
from a newer version of the page. Before, it deleted in both cases.

The Stripe currency lists were checked on 2026-12-28 against search excerpts of Stripe's currency documentation
(docs.stripe.com/currencies), not against the page, which this environment can't reach. Check them against the page
before relying on a balance in a currency that isn't two-decimal.

## What the artifact saves

**In the viewer's private space in the artifact's database** (`data/users/<id>/`, private even from the owner role,
per the runtime documentation):

- up to 200 log events, each up to 300 characters
- the last good reading per source:
  - Gmail and Slack unread counts
  - Stripe balance totals by currency
  - read times, latency and a response hash
- up to 10 feed snapshots, only if a feed is configured (none is)
- after "Clear saved data", a clear marker: how many clears there have been, and when the last one was made

**In the browser's localStorage** (`agent-city.view.v1`): layer, filter, open view, selected tower and sky mode.

No account ids, names or message content are saved. Nothing the artifact saves goes into this repository.

## Running the tests

Needs Node 18 or later and Playwright with Chromium, resolvable as `require("playwright")`.

```bash
cd agent-city-dashboard
node test/suite.cjs      # 24 browser tests against source/
node test/unit.mjs       # 32 unit checks of the save logic and the connector parsing
npm run test:original    # the 5 key tests against original/: all 5 fail there
```

The suite serves the folder over HTTP and replaces `window.claude` with a stand-in written from the documentation of
the claude.ai runtime contract 0.2.111:

- The connectors return fixed fake replies, or an error reply when a test asks for one.
- The database is a store shared across browser contexts. That makes refresh, tab close, browser restart and a second
  device testable.

It does not exercise the real claude.ai runtime.

**Results on 2026-12-28:**

- `source/`: 24 of 24 browser tests and 32 of 32 unit checks pass.
- `original/`: 0 of the 5 key tests pass.
- The six browser tests that cover F1, F3 and the clear refusals fail against version `1798387556-3e5b`. Four are new and two were changed
  (`clear-saved-data`, `store-never-answers`). F2 is covered by unit checks.

## Rollback

1. Republish the files of `original/` to the artifact with mode replace.
2. Declare capabilities without `db` and `user`, keeping the three `mcp` grants.

The order matters: a page that loses a capability publishes first, then declares.

To undo only the 2026-12-28 fixes, republish `js/adapters/connectors.js` and `js/core/persist.js` as they were at
commit `f557c0a` (version `1798387556-3e5b`). No capability changes. The older code ignores clear markers, so saved
data needs no change; only the protection across views goes away.

## Known gaps

- Not yet observed in the real claude.ai runtime.
- The F1 guard is defensive. The runtime documentation says tool failures reject; whether the claude.ai bridge ever
  resolves a call with `isError` set is not verified.
- A save another view already has in flight when you clear can land after the clear. The clearing view, or any open
  view that saw the clear, repairs it when the change reaches it. If no such view is open, that save's data stays until
  the next clear. The store offers no transactions to rule this out.
- Clearing compares clocks across devices. After a clear, a device whose clock runs behind the clearing device's
  doesn't save its own activity for up to the difference. A save already in flight from a device whose clock runs ahead
  can keep some of that device's events from just before the clear.
- Two open views can overlap their saves. The merge keeps both views' events and the newest reading per source.
- The 200-event cap holds about 33 reloads of start-up lines; the oldest events drop first.
- The camera position isn't saved.
