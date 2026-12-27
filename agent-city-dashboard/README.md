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
| `source/` | Artifact version `1798387556-3e5b`, live since 2026-12-27 (35 files) |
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

## What the artifact saves

**In the viewer's private space in the artifact's database** (`data/users/<id>/`, private even from the owner role,
per the runtime documentation):

- up to 200 log events, each up to 300 characters
- the last good reading per source:
  - Gmail and Slack unread counts
  - Stripe balance totals by currency
  - read times, latency and a response hash
- up to 10 feed snapshots, only if a feed is configured (none is)

**In the browser's localStorage** (`agent-city.view.v1`): layer, filter, open view, selected tower and sky mode.

No account ids, names or message content are saved. Nothing the artifact saves goes into this repository.

## Running the tests

Needs Node 18 or later and Playwright with Chromium, resolvable as `require("playwright")`.

```bash
cd agent-city-dashboard
node test/suite.cjs      # 20 browser tests against source/
node test/unit.mjs       # 14 unit checks of the save logic
npm run test:original    # the 5 key tests against original/: all 5 fail there
```

The suite serves the folder over HTTP and replaces `window.claude` with a stand-in written from the documentation of
the claude.ai runtime contract 0.2.111:

- The connectors return fixed fake replies.
- The database is a store shared across browser contexts. That makes refresh, tab close, browser restart and a second
  device testable.

It does not exercise the real claude.ai runtime.

**Results on 2026-12-27:**

- `source/`: 20 of 20 browser tests and 14 of 14 unit checks pass.
- `original/`: 0 of the 5 key tests pass.

## Rollback

1. Republish the files of `original/` to the artifact with mode replace.
2. Declare capabilities without `db` and `user`, keeping the three `mcp` grants.

The order matters: a page that loses a capability publishes first, then declares.

## Known gaps

- Not yet observed in the real claude.ai runtime.
- Two open views can overlap their saves. The merge keeps both views' events and the newest reading per source.
- The 200-event cap holds about 33 reloads of start-up lines; the oldest events drop first.
- The camera position isn't saved.
