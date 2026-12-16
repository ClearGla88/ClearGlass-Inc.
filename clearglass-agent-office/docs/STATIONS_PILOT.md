# Stations — staged control plane

The six station records, authenticated control endpoints and /stations console
page are implemented in this branch. This is an opt-in local pilot, not a live
production deployment. Set OFFICE_STATIONS_PILOT=1 consistently across local API
and worker processes. Without the flag, legacy execution remains unchanged.
New station records default to not_built. Operator reasons are required for all
state changes and grants; the existing append-only audit ledger records changes.

| Station | Scope in this pilot |
|---|---|
| Console | Existing deterministic offline skills; no external model calls |
| Intel Cab | Existing scoped JSON dataset reads under demo/ or data/ |
| Core | Existing memory.write_task and memory.propose_long_term actions |
| Dish | Locked: no validated network adapter |
| Studio | Locked: no validated image adapter or IP review pipeline |
| Workbench | Locked: the existing subprocess runner is not a container sandbox |

The station gate is additional to the existing policy engine. An explicit
station grant, or a prop placed on the station floor, never grants underlying
tool access. Existing approval gates,
external dry-run connectors and revenue controls remain unchanged. No station
has verified token or CPU metering, usage counters or in-flight cancellation.
Existing tool mappings are limited to known action types; no generic arbitrary
file, web, image or terminal operation is exposed. No new write/delete file
adapter is enabled. Expiry semantics for existing memory remain unchanged.
No guarantee of a distributed, atomic check-to-dispatch or two-second stop.

API: GET /stations; POST /stations/{station}/state/{status};
POST /stations/{station}/grants/{agent_id}/{allow}. Mutations use the existing
operator authentication and audit system. The Next.js proxy only forwards
allow-listed routes and the Stations page shows unknown if disconnected.
Existing /stations/console endpoints are preserved.

Station floor (docs/STATION_FLOOR.md): GET /stations/floor; POST /stations/floor;
POST /stations/floor/clear. While a floor plan is saved, the props in an agent's
room decide its station access instead of per-agent grants, and the grant
endpoint returns 409. With no PC in any bay, nothing runs: NO COMPUTE — ADD A PC.
Bays report capacity only; runs are still one at a time per process.

Rollout: verify CI before merging. Validate in a private, single-process
local environment, set the pilot flag, power Console, then grant scoped
Intel Cab access and Core access individually. Do not power the remaining
stations until validated adapters, scope controls, approval binding, metering
and cancellation tests exist. Do not expose the local development API publicly.

No commercial execution, paid model access or credential changes are authorized
by this implementation.
