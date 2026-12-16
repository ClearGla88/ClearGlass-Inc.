# Station floor: the layout you draw is the workflow they run

Status, 2026-12-16: built inside the opt-in Stations pilot (`OFFICE_STATIONS_PILOT=1`, see
[STATIONS_PILOT.md](STATIONS_PILOT.md)). It runs locally and is covered by tests. It is not deployed anywhere.

Code: `packages/agent_core/station_floor.py` (standard library only), the gate in
`packages/agent_core/station_capabilities.py` and `station_console.py`, the console page `/station-floor`
(`apps/web/src/components/station-floor.tsx`, `apps/web/src/lib/station-floor.ts`).

## What the floor does

**Placed gear is capability.** Each prop except a desk supplies one station:

| Prop | Station | Capability | Actions it covers (`ACTION_STATIONS`) |
|---|---|---|---|
| Cabinet | `intel_cab` | FILES | `leads.research` |
| Memory core | `core` | MEMORY | `memory.write_task`, `memory.propose_long_term` |
| Signal dish | `dish` | WEB | `research.collect`, `research.summarize`, `osint.public_research`, `station.web_read` |
| Studio rig | `studio` | IMAGES | `station.image_generate` |
| Workbench | `workbench` | TERMINAL | `tests.run_sandbox` (still refused, see below), `station.terminal_check` |
| Desk | none | none | Seats one agent in a room |

**Gear is room-scoped.** An agent's room is the room that holds its home desk. Every agent seated in a room
draws on the gear placed in that room. An agent with no desk on the floor has no room and draws on the gear in
every room. On a one-room station that is everyone.

**Removing a prop revokes on the next action.** The gate (`capability_block`) runs when an action starts and
again just before the tool executes, and it reads the saved plan each time. There is no cache and no config file.

**A bay needs a PC to run.** A bay with a PC supplies compute. With no PC anywhere on the floor, nothing runs and
the reason says so: `NO COMPUTE — ADD A PC`. Scheduled work stays pending (the workflow engine idles), a direct
action is denied with that text, and each bay without a PC shows the same text in the console and the API.

**Build mode.** The console page `/station-floor` has a build mode. You can draw rooms and hallways by dragging or
by entering a position and size, set surfaces, and place props, bays and desks. Everything is available at once:
there is no unlock tree and no progression. Saving needs a signed-in operator and a reason of at least eight
characters. Each save is written to the audit ledger as `station.floor.changed`, with the whole plan, the
previous and new digests, and which props and bays were added and removed. Clearing the plan writes
`station.floor.cleared`.

**Workstations.** An agent can have one home desk. You choose it when the agent is hired (`desk` in
`POST /agents`, or the desk picker in the hire form) or assign it later in build mode. In the floor view, an
agent is drawn at a workstation only while a fresh API snapshot shows it working on a task whose action needs
that station. It is drawn at the nearest prop of that station in its scope. In every other case it is drawn at
its desk.

**Truthful telemetry.** The view never asserts state the harness cannot prove:

- With sample or stale data (docs/TRUTH_REMEDIATION.md), agents are drawn at their desks only, and nothing is
  shown as running.
- Nothing moves on its own: there is no idle animation and no progress bar. The only motion is the move from
  desk to workstation when a fresh snapshot changes an agent's position, and it is switched off under reduced
  motion.
- Events from the audit ledger are listed as recorded events, with their time, not as live motion.
- With fresh evidence and nothing running, the floor says "No live run on the floor." Without fresh evidence
  it says "No live evidence, so run state is not shown." Saying nothing is running is a claim too, so stale
  or sample data makes neither claim.

## What the floor does not do

- **It narrows; it never widens.** A prop grants no tool permission. It does not power a station or validate
  an adapter, and it skips no policy step or approval. For a station action, the checks run in this order:
  pilot on, adapter validated, station powered by an operator, then the prop in the agent's scope. All the
  existing gates (the nine-step pipeline, approvals, emergency stop, the Console power state) still apply.
- **Per-agent operator station grants are not used while a plan is saved.** `POST
  /stations/{station}/grants/{agent_id}/{allow}` returns 409 and tells you to place the prop instead. Clearing
  the plan brings the stored grants back into force.
- **Bays do not run work in parallel yet.** Each process runs one action at a time (the workflow engine's run
  lock). The floor reports capacity (bays with a PC), and the API returns `parallel_runs: false` with a note.
  Genuinely separate concurrent runs need the queue-based worker on the roadmap.
- **An agent without a desk draws on every room's gear.** This follows the spec, and it means that removing an
  agent's desk widens what it can use. A cloned agent, or a new hire with no desk chosen, starts with no desk.
  The console lists how many agents have no desk.
- **Surfaces are presentation only.** Changing a surface changes nothing else (a test checks this).
- Metering and in-flight cancellation are still not built (unchanged from the pilot).
- `tests.run_sandbox` stays refused even with a workbench: the legacy subprocess runner is not an isolated
  container.

## API

| Method and path | Role | What it does |
|---|---|---|
| `GET /stations/floor` | viewer | Mode (`disabled`, `operator_grants`, `floor`), the plan, its digest, compute, each bay's status, and each agent's desk, room and the stations it draws on |
| `POST /stations/floor` `{plan, reason}` | operator | Validates and saves the plan. An invalid plan returns 400 with the reason, and nothing is saved |
| `POST /stations/floor/clear` `{reason}` | operator | Removes the plan. Per-agent grants decide again |
| `POST /agents` with optional `desk` | operator | Hires the agent and seats it at that desk, which must be an empty desk on the saved floor. A taken or missing desk returns 400 and no agent is created |

`GET /stations` also reports the mode, compute, and for each station whether its access comes from the floor
or from operator grants and how many props supply it. `GET /snapshot` carries the whole floor as
`station_floor`. Of the new routes, the console's action proxy forwards only `POST stations/floor` and
`POST stations/floor/clear`.

## Plan format

```json
{
  "grid": {"w": 24, "h": 14},
  "rooms": [{"id": "lab", "name": "Engineering Lab", "x": 1, "y": 1, "w": 9, "h": 6, "surface": "tile"}],
  "hallways": [{"id": "hall", "x": 10, "y": 3, "w": 4, "h": 2}],
  "props": [
    {"id": "core-1", "kind": "core", "x": 2, "y": 2},
    {"id": "desk-1", "kind": "desk", "x": 3, "y": 5, "agent": "eng.software-architect"}
  ],
  "bays": [{"id": "bay-1", "x": 6, "y": 5, "pc": true}]
}
```

Rules, enforced by `normalize()`:

- `grid` and `rooms` are required; `hallways`, `props` and `bays` are optional.
- Ids are 1 to 40 lowercase letters, digits or hyphens, start with a letter or digit, and are unique across
  the whole plan.
- The grid is 4 to 64 cells each way. Limits: 24 rooms, 48 hallways, 200 props, 32 bays.
- A room is at least 2 by 2 cells and has a name of 1 to 40 printable characters. Rooms do not overlap, and a
  hallway does not run through a room.
- Rooms and hallways may set a `surface` (`concrete`, the default, `carpet`, `tile`, `wood`, `metal`,
  `glass`).
- Props and bays sit inside a room, one thing per cell. Their `room` is derived from their position.
- Only a desk has an `agent`, the agent must exist, and an agent has at most one desk.
- Unknown fields, prop kinds and surfaces are refused.

The stored plan is canonical (lists sorted by id), so the same floor always has the same digest.

## Verification

- `tests/test_station_floor.py`: room scope, the whole-station fallback, a one-room station, revocation on the
  next action, operator grants off on a floor, no power or adapter bypass, `NO COMPUTE` for direct and scheduled
  work, the audit record, invalid plans, desks chosen at hire.
- `tests/test_station_floor_api.py`: roles, 400 and 422 refusals, the 409 on grants, clear, the snapshot, hire
  with a desk.
- `apps/web/tests/station-floor.test.mts`: the view keeps agents at their desks without fresh evidence, moves an
  agent only for a live run with a prop in scope, makes no run claim either way without fresh evidence, and
  reports `NO COMPUTE`.
