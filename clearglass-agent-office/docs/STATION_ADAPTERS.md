# Bounded station adapters (phase 3)

This change does not turn station lights green by configuration alone. A new
station stays amber until its currently powered instance records a successful
governed adapter action. A later failed probe or power-state change invalidates
that evidence. This is last-run evidence, not a continuous health monitor.

Existing production and commercial actions remain unchanged. The new Dish tool
is explicitly external (read-only) and high risk under the existing policy. The
security audit may flag it for review because it is not a dry-run tool. That
finding must not be suppressed.

## Private local setup after CI and review

Set the following in the environment of the existing local launcher:
- OFFICE_STATIONS_PILOT=1
- OFFICE_DISH_PUBLIC_READ=1 (only after operator verifies the website terms)
- OFFICE_STUDIO_PROCEDURAL=1
- OFFICE_WORKBENCH_LOCAL=1 (only after local Docker isolation is reviewed)
- OFFICE_WORKBENCH_IMAGE=sha256:<reviewed local Python image ID, 64 hex characters>

Use an already installed local Docker daemon and reviewed image. No image is
pulled by the adapter. Workbench stays unavailable if Docker/image configuration
is missing. No dependency purchase or API credentials are needed.

Power Console first. For each new station, power it on, then grant a specific
agent station access. Also give that agent the matching tool and existing
domain permission via the authenticated Agent Directory. Do not grant all
agents access. New tools are never provisioned to agents automatically.

## Governed probe tasks

| Station | Tool | Action | Params | Required approval |
| --- | --- | --- | --- | --- |
| Dish | station.dish | station.web_read | {"url":"https://www.clearglassinc.com/"} | Existing exact action approval |
| Studio | station.studio | station.image_generate | {"palette":"blue"} | Existing low-risk policy, or stricter escalation |
| Workbench | station.workbench | station.terminal_check | {"image":"sha256:<local ID>","command":["python","-I","-c","print('ClearGlass isolated execution verified')"],"cwd":"/","expected_effect":"Print the fixed verification string inside the isolated container."} | Existing exact action approval |

Create one mission task per probe with the designated agent, then run through
Mission Control. Approval is required for the live public read and the fixed
terminal command. The underlying action policy, grant, station grant, and
current power state must all permit the action.

Dish: the default remains the company domain. Owner-reviewed exact domains may be
configured using OFFICE_DISH_ALLOWED_DOMAINS and OFFICE_DISH_TERMS_DOMAINS;
OFFICE_DISH_DENIED_DOMAINS overrides them. The adapter allows canonical HTTPS
paths without query parameters, checks robots.txt, resolves only public IPs and
pins the numeric IP while verifying TLS for the approved hostname. No redirects,
proxies, credentials, arbitrary search or publishing. Each URL attempt/outcome is
audited. A bounded five-minute cache may be explicitly requested in an approved
payload with allow_cache=true; fixed probes always retrieve fresh data. Text is
untrusted with source, timestamp and hash. No private host network validation or
comprehensive egress sandbox is claimed; owner terms review is still required.

Studio: generates a real 128x128 original geometric PNG in memory with a hash,
preset provenance and a hard listing_eligible=false marker. No external model,
arbitrary prompts, file import, image analysis, reverse-image screening or
commercial license clearance is implemented.

Workbench: fixed self-test only, local reviewed image, nonroot container,
read-only filesystem, no container network or host mounts, no pulling, dropped
capabilities and CPU/memory/process limits. It is not a general terminal.
Actual daemon, image, cleanup, output limits and two-second cancellation need
independent target-runtime verification before broader execution. The existing
non-isolated subprocess runner is blocked in station mode.

This branch is not permission to activate money movement, contact customers,
publish listings, expose a public console, or change external credentials.


## Live dispatch from Stations

In the authenticated Stations view, select the station and an agent already
holding the matching tool. Supply a reason, power on the configured station,
grant the station to that agent, and use **Run governed probe**. The console
makes a same-origin POST to its allow-listed server-side proxy, which forwards
the request to the configured Agent Office API.

The API accepts only POST /stations/{dish|studio|workbench}/probe with
{"agent_id":"<existing agent id>","reason":"<operator reason>"}.
The server chooses the fixed action and parameters; there is no client-supplied
command, URL, image ID, or authorization override. It creates a one-task
mission, runs the existing scheduler and returns the actual mission and task.
A 201 response means the mission was created, not necessarily that execution
completed. Dish and Workbench wait in the existing Approval Desk for exact
action approval. Mission Control shows the final task, output, governance
trace and error, if any. GET /stations shows the last recorded probe outcome.

The API does not provision tools or change permissions automatically. It refuses
unpowered stations, missing station or tool grants, emergency stop and
unavailable agents. No credentials are exposed to the browser. The HTTP tests
exercise the real in-process FastAPI application, Studio PNG generation and
approval holds; they do not prove a live network or Docker runtime.

Use the existing private local launcher. There is no new public endpoint,
deployment target, paid provider or financial connector. An authenticated
runtime and separately configured adapter are necessary before live probes.

The exact approved Workbench request binds the working directory and expected effect.
A uniquely named container is created before execution and removed afterward.
During attached execution the process polls the station and emergency-stop gates.
Cleanup requests and stop outcomes are audited; mocked tests do not establish
real daemon termination time. No reusable session approval is supported.
