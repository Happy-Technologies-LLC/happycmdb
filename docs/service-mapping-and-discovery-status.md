# Service mapping and discovery: current behavior vs target state

**Dated 2026-12-02.** Founder decision (Nick, 2026-12-02): correct the documentation to match what ships (the "fix the docs" option) rather than build automated service mapping first.

**Evidence base (Observed).** `origin/main` at `d4aec907` (2026-12-01), re-verified on 2026-12-02 with `git grep`. Line numbers below are at that commit; re-check them before citing at a later head.

This page is the canonical statement. The README and the `doc-site` pages that mention discovery, dependency mapping or blast radius link here instead of repeating it.

## Summary

| Area | Current behavior (Observed, `d4aec907`) | Target state (Proposed, not scheduled) |
|------|------------------------------------------|----------------------------------------|
| Business services, offerings, service-to-CI mappings, service-to-service dependencies | **Built and working.** Declared by a verified principal through REST, GraphQL or portfolio import; `packages/api-server/src/rest/routes/business-service.routes.ts` (`ci_ids` mapping at :158, mapped-CI read at :267). | Unchanged. |
| Impact analysis | **Built and working, declared graph only.** `packages/api-server/src/rest/impact-envelope.ts:29` sets `basis: 'declared_graph_reachability'`; `:30` sets `runtime_blast_radius: 'not_established'`. Each edge carries `currentness` and an evidence aggregate. A missing edge is not evidence of no dependency. | Runtime-observed edges feeding the same envelope, so `runtime_blast_radius` can be established for covered nodes. |
| Edge evidence and freshness model | **Built; nothing writes runtime evidence.** Migration `packages/database/src/postgres/migrations/054_relationship_evidence_receipts.sql` and `packages/api-server/src/rest/edge-evidence.ts` accept `runtime_observed` and `inferred` receipts, and `packages/api-server/src/openapi/openapi.yaml:6864` says the same. `packages/database/src/journal/journal.ts:74` states `runtime_observed` and `inferred` have no producer; `packages/api-server/src/openapi/openapi.yaml:6864-6865` says no writer produces them yet; a non-test `git grep runtime_observed -- packages` finds only those definitions and the envelope/evidence code. | A named runtime source (connector or agent flow collector) writes `runtime_observed` receipts. |
| Native discovery (nmap, SSH, Active Directory workers) | **Built and unit-tested, disabled.** Workers exist in `packages/discovery-engine/src/workers/` (`nmap-discovery.worker.ts`, `ssh-discovery.worker.ts`, `active-directory-discovery.worker.ts`). `packages/discovery-engine/src/orchestrator/discovery-orchestrator.ts:37`, `:41`, `:45` throw `Discovery runs are unavailable until the journaled discovery cutover`; `:49` does the same for schedules. The queue workers only scrub legacy payloads (`:22-30`). README.md ("Discovery execution remains disabled until the separately authorized S5 cutover") says the same. | The journaled discovery cutover (S5) re-enables runs. Private/internal targets additionally need the P-6 platform-admin and per-organization CIDR allowlist change (see [discovery egress design](discovery-egress-agent-registry-design.md)). |
| Connector output (43 connectors, including Dynatrace and AppDynamics topology extraction) | **Connectors run; their output is not persisted.** `BaseIntegrationConnector.run()` resolves `{ recordsExtracted, recordsTransformed, recordsFailed }` (`packages/integration-framework/src/core/base-connector.ts`) and `IntegrationManager.runConnector` writes those real counters to `connector_run_history`, the run result and `connector.run.completed` (`packages/integration-framework/src/core/integration-manager.ts`). `records_loaded` is always 0: no loader exists, so output never reaches the graph. Runs for configurations with a stored `credential_id` are refused. | Connector records flow through transform and load into the graph, with a real `records_loaded` counter. |
| AI discovery engine (`packages/ai-discovery`) | **Built and security-tested; no run path calls it.** Only `packages/api-server/src/rest/controllers/ai-pattern.controller.ts:25` imports it, for pattern storage, analysis and workflow administration. `discovery-engine` declares the dependency (`package.json:23`) but has no import of it; nothing starts an AI discovery session. | Hybrid pattern-plus-AI discovery wired behind the same cutover. |
| Host agent (`packages/agent`) | **Collects, cannot report.** The collectors run `ss -tunap` or `netstat` (`packages/agent/src/collectors/network.collector.ts:131`) and post to `CMDB_API_URL`, default `http://localhost:3000/api/agent/report` (`packages/agent/src/index.ts:195`). The API server has no such route; the `/api/v1/agents/*` routes are register, heartbeat, find-best, list, get and delete (`packages/api-server/src/rest/routes/discovery-agent.routes.ts:116-148`). | An ingest endpoint with organization scoping, feeding discovery and `runtime_observed` evidence. |
| ServiceMap and TopologyMap UI | **Retired** (HAP-1252 S2; `doc-site/docs/components/web-ui.md:201`). `/topology` redirects to `/?view=graph`. There is no service-map view. | Not scheduled. |
| Automatic service mapping | **Not implemented.** No code derives a service-to-CI mapping from discovery or connector data; every mapping is declared by a user or import. | Discovery-derived mappings, after native discovery and persisted connector output exist. |

## What the product can honestly claim today

- A graph CMDB whose CIs, relationships, business services, offerings and service-to-CI mappings are **declared** (REST, GraphQL, portfolio import).
- Impact and dependency reads over that declared graph, with per-edge evidence and freshness, bounded traversal budgets, and an explicit statement that runtime blast radius is not established.

## What it must not claim today

- That it discovers or maps infrastructure automatically (native, AI or connector-driven).
- That connector runs load data into the CMDB.
- That its impact output is a runtime blast radius, or that dependencies are observed rather than declared.
- That a ServiceMap view exists.

Related: [Evidence-qualified relationships and impact](../doc-site/docs/architecture/system-overview.md) and the [impact measurement protocol](../doc-site/docs/operations/impact-assessment-measurement.md) already state the declared-graph limit correctly.
