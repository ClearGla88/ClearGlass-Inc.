# ClearGlass governed Cloudflare Agent Skills (opt-in)

**Scope:** additive, local SDK adapter for the canonical Agent Office. This is not a new controller, Worker, identity, agent, cloud binding or scheduled job. The existing Python runtime does not use the Cloudflare Think/AI SDK harness. No production registration is included.

The pinned Cloudflare Agents SDK 0.32.0 implements progressive disclosure: the model gets only the name and description for its assigned district, can activate the reviewed instructions, and can read the bundled checklist. Eight public-safe skills are modeled on the eight **proposed** assessment districts in `agent-city/DESIGN.md`. No clients, live data, secrets, actions or claims of adoption are included.

## Verify locally

Node 22 or newer. No API token, model call, cloud account, or network destination is needed by the tests. Dependency installation uses the npm registry.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check:skills
npm test
```

The generation command is `node scripts/build-manifest.mjs`. Review both the actual SKILL.md/reference changes and generated manifest; the check rejects drift, SDK parse warnings, unknown extra fields, preapproved tools, scripts and non-reviewed resources. Do not configure a script runner.

## Integration into an authorized host

The host must derive the district from an authenticated server-side assignment, enforce HALT, apply its existing execution and approval gate, and ledger activations and resource reads. Never take district or authorization from a model or client request. This module is a catalog, not an authorization service. The SDK adapter deliberately does not introduce R2 or mutable Workspace sources.

For a host already using the AI SDK:

```js
import { prepareSkillTurn } from "./src/catalog.mjs";

// selectedDistrict is a server-derived district identifier; currentSystemPolicy
// and authorizedTools come from the host's already-enforced governance layer.
const next = await prepareSkillTurn({
  district: selectedDistrict,
  system: currentSystemPolicy,
  tools: authorizedTools,
});
// Pass next.system and next.tools to the host's existing model invocation.
// Do not alter its policy, budget, cancellation, audit or approval mechanisms.
```

For an approved Think host, `districtSkillSource(district)` returns an SDK SkillSource that can be returned from its existing `getSkills()`. Keep the host's existing system instructions intact and do not configure a script runner or writable override. No Think host was observed in the canonical repository; this integration path is not deployed or end-to-end verified. The existing Python agent configuration and tool grants are unchanged. No new cloud resources or API credentials are required or created.

## Evidence and rollback

The SDK tests exercise catalog construction and activation without invoking a model. Unknown districts, cross-district reads, traversal paths, conflicting tool names and missing base policy are denied. The tests do not prove model behavior, live authorization, runtime audit integration, third-party SDK security or production readiness. Before enabling a host, test authentication, cross-tenant access, emergency stop, tool approval and audit integrity in that host, then obtain explicit release approval.

Rollback: revert this isolated package and README link; there are no database migrations, Worker deployments, or changes to existing agents.

Reference: https://developers.cloudflare.com/agents/skills/ and https://developers.cloudflare.com/agents/tools/skills/
