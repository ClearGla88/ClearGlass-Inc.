# Station pilot — Console only

This is a staged, opt-in integration, not a complete six-station deployment.
Set OFFICE_STATIONS_PILOT=1 on the local API and worker processes consistently.
The default persisted Console state is not_built. Existing deployments without
the flag remain in legacy mode; they are not station-governed. Use one local API
process only. The normal operator authentication and existing action policies
remain in force.

GET /stations/console returns status to authenticated readers.
POST /stations/console/powered with {"reason":"Local offline pilot"} is an
operator action; POST /stations/console/offline with a reason stops dispatch of
new work. Use the existing authenticated API, not an exposed unauthenticated
server. State changes are recorded in the audit ledger before persistence.

The executor rechecks Console before tool dispatch, and the scheduler leaves
queued work pending while Console is unavailable. Offline deterministic skills
only; external model providers are blocked because metering is not implemented.
In-flight execution is not cancelled. This is not a verified two-second kill
switch; there is a check-to-dispatch race and no distributed worker guarantee.
The API and CLI may still perform owner/control-plane operations when off.

Next: verify CI and route authorization, complete UI/proxy integration, add
atomic budget reservation, per-agent grants and cancellable execution adapters.
Then Intel Cab, Core, Dish, Studio, Workbench, in that order. No live commercial
connector, credentials, spending, or deployment is part of this pilot.
