# HappyCMDB OpenAPI Documentation

This directory contains the comprehensive OpenAPI 3.0 specification for the HappyCMDB REST API.

## Overview

- **OpenAPI Version**: 3.0.0
- **API Version**: 2.0.0
- **Total Endpoints**: 100+
- **Specification File**: `openapi.yaml`

## Quick Start

### Access Swagger UI

`/api-docs` is off by default (`API_DOCS_ENABLED` unset, `server.apiDocsEnabled` in `ConfigSchema`); it is mounted only when `API_DOCS_ENABLED=true` (`RestAPIServer.setupRoutes` in `src/rest/server.ts`). When mounted it is **unauthenticated**: anyone who can reach the API server can read the full spec. Without the flag, read `src/openapi/openapi.yaml` in the repository instead.

With `API_DOCS_ENABLED=true` and the API server running:
```
http://localhost:3000/api-docs
```

This provides an interactive UI to explore and test all API endpoints.

### Download OpenAPI Specification

**JSON Format**:
```
http://localhost:3000/api-docs/openapi.json
```

**YAML Format**:
```
http://localhost:3000/api-docs/openapi.yaml
```

## API Endpoints Overview
### AI discovery tenancy (`/api/v1/ai`)

`GET /sessions`, `GET /sessions/{sessionId}` and
`POST /sessions/{sessionId}/analyze` require an authenticated, valid organization
claim. Session lists and analysis candidates use only rows stamped for that
organization. Foreign, missing and legacy `NULL` organization session IDs
receive the same 404 response for detail/analysis; legacy rows are not
backfilled from hosts, IDs, or pattern references. Migration
`027_ai_session_provenance.sql` adds nullable organization metadata to sessions
and patterns only. The current image has no trusted writer of real AI discovery
session or pattern ownership; real legacy sessions and unattributed patterns
remain unavailable until a verified owner-aware writer/recovery process exists.
Pattern-matcher telemetry stays synthetic and does not grant ownership to
historical sessions.

`GET /patterns`, `GET /patterns/{patternId}`,
`GET /patterns/{patternId}/history`, `POST /patterns/{patternId}/validate`
and `GET /patterns/{patternId}/usage` expose only caller-attributed patterns.
Usage additionally requires the joined execution session to carry the same
organization; foreign and legacy NULL session hosts/ports stay hidden even
when the pattern itself belongs to the caller. Foreign, unattributed and
missing pattern IDs all return the same 404. No existing explicit curated
global source marker or platform administrator authority exists on main:
seeded industry patterns, authors and filenames do not imply tenant or
platform ownership. `GET /analytics/cost` and `/analytics/learning` aggregate
only caller-attributed sessions, usage, patterns and approval history; a tenant
with no attributable rows receives zero/empty results.

`POST /patterns/compile`, `DELETE /patterns/{patternId}` and the five
`POST /patterns/{patternId}/{submit|approve|reject|activate|deactivate}`
transitions return 403 for every tenant role, including admin, regardless of
pattern ID. Shared storage/workflow lifecycle entry points also refuse writes.
No platform authority is implemented on main; HP1-S6/P-6 must establish it
before these global operations can be restored. This change does not gate
internal pattern-matcher execution telemetry.

Candidate rollout order is installed snapshot, `027` candidate migrator, then
the matching image. The forward migration is metadata-only, with no backfill
or index scan. Manual rollback is transactional, uses bounded lock/statement
timeouts, drops both metadata columns, and removes its migration ledger entry
for reapply; revert the `027`-aware image first. Dropping stamped ownership
destroys provenance, so preserve it before any authorized rollback. Reverting
to an older unscoped image reopens the original exposures; this is not a
live recovery instruction or approval. No staging/live migration or rollout
is performed by this change.


### Authentication (`/api/v1/auth`)
- `POST /auth/login` - User login with JWT
- `POST /auth/api-keys` - Create API key
- `GET /auth/api-keys` - List API keys
- `DELETE /auth/api-keys/{keyId}` - Revoke API key

### Configuration Items (`/api/v1/cis`)
- `GET /cis` - List all CIs with filtering. `GET /cis` and `GET /cis/{id}` always carry `health` (`healthy`, `degraded` or `critical` from the caller organization's open incidents: priority 1 or 2 is `critical`, 3 to 5 `degraded`, none `healthy`; `null` when the incident tables are absent or unreadable, `services/ci-health.ts`) and `owner`, `provider`, `ip_address` and `tier`: a stored top-level property of that name is returned exactly as stored (`ip_address` may be an array), otherwise the value is derived at read time from the stored `metadata` JSON by a documented ordered key set (`services/ci-normalized-fields.ts`), or `null`; the raw `metadata` is unchanged and nothing is stored
- `POST /cis` - Create a CI with server-assigned `id`; omit `id`, `external_id`, `organization_id`
- `GET /cis/{id}` - Get CI by ID
- `PUT /cis/{id}` - Update CI
- `DELETE /cis/{id}` - Delete CI
- `POST /cis/{id}/oversized-delete` - Admin-only recovery delete of a legacy CI whose stored value breaks a journal plan limit (HAP-797); body `{evidence_ref}` (1 to 512 characters, no control or format characters). Only a CI with at least one oversized value is accepted: any other CI is `409` (`not_oversized`), including a CI with more than 1000 stored properties and no oversized value (the ordinary `DELETE` is `422` for it). `204`, `400`, `401`, `403`, `404`, `409`, `422`, `500` or `503`
- `GET /cis/{id}/stored-properties` - Admin-only read of every stored property of a CI, HP1-encoded (HAP-797): the preservation copy before the recovery delete. `404` for a missing or foreign CI, `409` while the CI has an unresolved journal write
- `POST /cis/search` - Search CIs
- `GET /cis/{id}/relationships` - Get CI relationships
- `GET /cis/{id}/dependencies` - Get dependency tree; `edges[]` lists every followed edge with `currentness` (`current|stale|contradicted|unsupported`) and an `evidence` aggregate (HAP-2030). Currentness is derived at read from the edge's receipts against the database clock (windows: declared 180 d, static_observed 7 d, runtime_observed 1 d, inferred never current; no receipt is `unsupported`), never stored, and `current` is not a runtime guarantee. A failed or timed-out evidence read is 504/503, never an optimistic body
- `GET /cis/{id}/impact` - Impact analysis; same `edges[]` with `currentness` and `evidence` over the downstream and upstream edges (HAP-2030), 503/504 documented
  The same response carries `affected_business_services`, `cost_per_hour`, `cost_per_hour_services_priced` and `unavailable` (HAP-1927, BW11): the services mapped to the CI or to a downstream CI, read in the caller's organization (service, mapped CI and reconciliation state all organization-checked, retired services skipped). The total `cost_per_hour` is the sum of the priced services' `annual_revenue_supported` (read from the service's `metadata`) divided by 8760 and rounded to cents once, so it may differ from the sum of the per-service `cost_per_hour` values, which are each rounded on their own, by up to half a cent per priced service; `null` and listed in `unavailable` when no service has revenue, never 0
- `POST /impact/predict` - Change impact prediction (persists the analysis). Adds the same business context, `direction` on each affected CI (`downstream`), a `failover` change type (weight 1.2, downtime `15 + blast_radius * 3` minutes) and deterministic rule-based `recommendations` (rule ids in the OpenAPI description; no model) (HAP-1927, BW12)
- `GET /impact/graph/{rootCiId}` - Bounded dependency graph; every `data.edges[]` item carries `currentness` and `evidence` (HAP-2030), 503/504 documented, never a partial graph
- `POST /ask` - Ask Happy, phase 1 (HAP-1928, BW13): the impact question on one CI answered as `happy-ui/v1` JSON Lines (`application/x-ndjson`). Read-only (the prediction is previewed, never stored), organization-scoped, deterministic (no model, no conversation memory); `select`/`focus`/`highlight` effects, a risk/dependents/cost/downtime `StatGroup`, affected-service and dependency `ImpactChain`s and rule-based recommendation `Callout`s. Cost and downtime are omitted without backing data (a computed 0 is shown as 0)
- `GET /cis/{id}/audit` - Audit history

Every REST/GraphQL CI and relationship write (create, update, delete, ITIL
lifecycle/status/audit, baseline restore) is one journaled operation (HP1 v16
§3–§4, HP1-S4a): a PostgreSQL intent row, one auto-commit Neo4j statement that
also creates a `:ReconciliationOp` fence, then a PostgreSQL commit of the
evidence. An unproven graph outcome answers 503 with `correlation_id`; until the
recovery sweep proves the fence, the owner gets 409 `CI is temporarily
unavailable` on that CI and lists mask it, while other organizations still get
the identical 404. A delete writes exactly one organization-stamped `deleted`
history row and, in the same transaction, removes only the deleted
incarnation's (or unmarked legacy) `baseline_snapshots`,
`drift_detection_results`, `impact_analyses` and `ci_criticality_scores` rows.
Prior change history is evidence and is never purged. Derived reads require an exact match
to the current tenant-owned graph CI's UUID; NULL legacy SQL markers and rows
from former incarnations fail closed regardless of timestamps. A legacy graph
CI gets a UUID only on its next owner-scoped derived write; old SQL rows are
never backfilled. Migration `025_ci_derived_incarnation.sql` is source-only
until the separately approved fresh-database staging window for 001–025.
A dark, Nick-run purge needs separate approval, offline affected-ID and stale-row
enumeration, and reviewed tenant-by-tenant dry-run counts. This PR does not
execute or schedule a live purge, backfill, or direct staging migration.
Drift baselines, drift results and impact analyses also carry the writer's
authenticated `organization_id` (HP1-S4c, migration `038`, `NOT VALID` checks):
derived reads additionally require that organization, so legacy org-less and
foreign-org rows fail closed; legacy rows are kept, never backfilled, and an
org-less (pre-S4c) writer is refused with SQLSTATE 23514.
`POST /drift/detect/{ciId}`, `POST /drift/baseline`, `POST /impact/predict` and
`GET /impact/criticality/{ciId}` persist only in one admission transaction (HP1-S4d,
AP-P′) after a gap check over the root and every CI the result read: while any is
pending/failed for the caller's organization they answer 409 `CI is temporarily
unavailable` with no row or event; an admission lock timeout answers 503.

Per-organization read gate (HAP-850, X-29): `GET /cis`, `POST /cis/search`, the four
`/search` endpoints, `GET /impact/graph/{rootCiId}` and `POST /ask` run at most 2 at once per verified
organization per API process. Others wait FIFO (at most 64, admitted at least 50 ms apart,
for at most 5 s); overflow or an expired wait gets the route's existing body: 503 `CI list
temporarily unavailable`, or 429 `Impact analysis rate limit exceeded` on the impact graph and ask.
A slot is held until the handler's work settles, even after a timed-out response. Writes,
other reads and GraphQL are not gated, and other organizations never wait.
Journaled writes (HAP-873): per organization and API process, only one write at a time waits for the
admission lock while holding a database connection; later ones queue in arrival order without one. The
same 12 s budget covers both waits, and expiry answers the existing 503 `CI write temporarily unavailable`.
CI-referencing writes that hold the admission lock shared (AP-P′: the persisting drift/impact endpoints above, ITIL
incidents, changes and baselines, business-service CI mappings; HAP-879) do the same: one waits per organization and
API process with a database connection, the rest wait without one. One 5 s budget covers the queue and the lock wait
(the connection checkout keeps the pool's own 2 s bound); expiry answers the route's existing 503. Behind a sustained
stream of the same organization's CI writes, about one queued referenced write per process enters per CI write.

### Relationships (`/api/v1/relationships`)
- `GET /relationships` - List relationships
- `POST /relationships` - Create relationship
- `DELETE /relationships/{id}` - Delete relationship
- `GET /relationships/type/{type}` - Get by type
- `GET /relationships/evidence` - An edge's server-assigned evidence receipts (HAP-2029): newest first, organization-scoped, `from_id`, `to_id` and `type` required, `limit` at most 200 (default 50). Both CIs must be the caller's: any other endpoint is the same 404. Receipts are history, not currentness; an edge written before receipts existed has none. `503` (fixed body `Relationship evidence temporarily unavailable`) while the receipt table is missing or the API's database login lacks SELECT on it; any other failure is `500`

### Search (`/api/v1/search`)
- `POST /search/advanced` - Advanced search with filters
- `POST /search/fulltext` - Full-text search
- `POST /search/relationships` - Search by relationship pattern
- `GET /search/orphaned` - Get orphaned CIs

### Credentials (`/api/v1/credentials`)
- `GET /credentials` - List credentials
- `POST /credentials` - Create credential
- `GET /credentials/{id}` - Get credential
- `PUT /credentials/{id}` - Update credential
- `DELETE /credentials/{id}` - Delete credential
- `POST /credentials/match` - Match best credential
- `POST /credentials/rank` - Rank credentials
- `POST /credentials/{id}/validate` - Validate credential

### Credential Sets (`/api/v1/credential-sets`)
- `GET /credential-sets` - List sets
- `POST /credential-sets` - Create set
- `GET /credential-sets/{id}` - Get set
- `PUT /credential-sets/{id}` - Update set
- `DELETE /credential-sets/{id}` - Delete set
- `POST /credential-sets/{id}/select` - Select credentials

### Discovery Definitions (`/api/v1/discovery/definitions`)
- `GET /discovery/definitions` - List definitions
- `POST /discovery/definitions` - Create definition
- `GET /discovery/definitions/{id}` - Get definition
- `PUT /discovery/definitions/{id}` - Update definition
- `DELETE /discovery/definitions/{id}` - Delete definition
- `POST /discovery/definitions/{id}/run` - Run discovery
- `POST /discovery/definitions/{id}/schedule/enable` - Enable schedule
- `POST /discovery/definitions/{id}/schedule/disable` - Disable schedule
- `PUT /discovery/switch` - Switch discovery on or off for the caller's organization

An `agent_id` must name an agent of the same organization; unknown, ownerless and
other organizations' ids return the same 404 `Agent not found` and write nothing,
and an agentless definition stores none. `field_mappings` (source field by target
CI field, at most 100 entries, keys and values 1 to 255 characters) is stored and
returned but not applied by discovery runs. On `PUT`, `"schedule": null` clears the
stored cron, an omitted `schedule` keeps it, and an empty `description` clears the
description. `POST /agents/find-best` takes IPv4 addresses or CIDR ranges and
refuses private, reserved and blocked addresses, ranges over 4096 addresses and
CIDRs that do not start at the network address.

Definitions require a verified organization claim. New definitions are owned by
that organization; pre-existing NULL-owner definitions are inaccessible until an
independently reviewed owner mapping exists. Foreign and missing IDs return the
same 404. Credential IDs must belong to the same organization. Background SSH
triggers, schedules and workers fail closed. Discovery definition writes reject
malformed targets and nonboolean scan-mode flags with a fixed 400, and refuse,
without a DNS lookup, blocked (private, loopback, reserved, documentation,
metadata) addresses and CIDRs, platform host names and anything in
`DISCOVERY_EXCLUDED_CIDRS`. A range and a definition hold at most 1024
addresses. Stored rows saved before these rules stay readable, editable and
deletable; they are refused at run and schedule enable.

Every definition response carries `revision` (except for a configuration that
requires migration). Run, schedule enable and schedule disable need a platform
administrator's JWT session with an organization; `write` and API keys are
refused. Run and schedule enable take `{"revision":"..."}`, check the
deployment switches (`DISCOVERY_EXECUTION_ENABLED`, and
`DISCOVERY_SCHEDULER_ENABLED` for enable), the excluded list, the organization
switch, the definition and every DNS answer of every target, and answer the
first failure with a `code`: `DEFINITION_NOT_FOUND` (404), `DISCOVERY_DISABLED`,
`SCHEDULER_DISABLED`, `EXCLUSIONS_UNCONFIGURED`, `ORGANIZATION_DISABLED`,
`TARGET_REFUSED` (400 at run, 409 at enable), `CONFIG_MIGRATION_REQUIRED`,
`DEFINITION_CHANGED`, `DEFINITION_INACTIVE`, `CREDENTIAL_RUNS_UNAVAILABLE`,
`PROVIDER_UNSUPPORTED` (only nmap), `METHOD_UNSUPPORTED` (only agentless),
`SCAN_MODE_UNSUPPORTED`, `FIELD_MAPPINGS_UNSUPPORTED`, `SCHEDULE_MISSING`,
`SCHEDULE_UNSUPPORTED` (5 UTC fields with a single-number minute),
`SCHEDULE_LIMIT` (5 per organization) and `JOURNAL_UNAVAILABLE` (503). When
every check passes both still answer 503 "Discovery execution is disabled until
the journaled cutover": nothing is queued or approved. Disable takes no body,
works with every switch off and without the audit chain, withdraws the approval
and leaves `is_active` unchanged. `PUT /discovery/switch` takes exactly
`{"enabled": boolean}` for the caller's organization (off by default).
Legacy `POST /discovery/schedule`
also queues only allowlisted Nmap targets and scan switches with a verified
organization stamp; SSH/AD/SNMP return fixed 409. Legacy job list/detail/cancel
require the session organization, hide orgless jobs and return only safe provider,
timestamps, progress counters, numeric discovered-CI summary and fixed failure
codes. Raw worker results, errors and configuration remain inaccessible.
The single production
discovery scheduler is `DiscoveryScheduler` (exported as `getDiscoveryJobScheduler`) started together
with `SchedulerSyncService`; the orchestrator keeps manual runs and the legacy-payload drain only.
Scheduling is armed only by `DISCOVERY_SCHEDULER_ENABLED=true` (exact string; default off), at API
server startup and through `worker start discovery --schedulers`. Switch-on condition: only after the
journaled discovery cutover replaces the legacy drain workers; until then, enqueued
repeatables are drained and discarded. Every discovery job carries one data shape
(`provider`, `config`, `organizationId`, `triggered_by`, `definition_id`). Direct repeatable-job
proof is not proof of production scheduling. Credential-backed discovery (org-owned credential sets
and the run pipeline) is unavailable until discovery execution is switched on.


### Discovery Agents (`/api/v1/agents`)
- `GET /agents` - List agents
- `POST /agents/register` - Omit `agent_id` to create and retain issued ID for heartbeat; provide issued ID to retry/update an existing agent owned by the caller. Foreign/missing IDs both return 404.
- `POST /agents/heartbeat` - Update heartbeat
- `POST /agents/find-best` - Find best agent
- `GET /agents/{agentId}` - Get agent
- `DELETE /agents/{agentId}` - Delete agent

### Connectors (`/api/v1/connectors`)
- `GET /connectors/registry` - Browse registry
- `GET /connectors/registry/{type}` - Get connector details
- `GET /connectors/installed` - List installed
- `GET /connectors/installed/{type}` - Get installed details
- `GET /connectors/outdated` - Check for available updates
- `POST /connectors/install`, `PUT /connectors/{type}/update`, `DELETE /connectors/{type}`, `POST /connectors/{type}/verify`, `POST /connectors/cache/refresh` - Always return 403 `Platform administrator access unavailable` after authentication. Connector code changes occur only through deployment packaging/file placement outside the application.

### Reconciliation (`/api/v1/reconciliation`)
- `POST /reconciliation/match` - Find matching CIs
- `POST /reconciliation/merge` - Merge CI; 200 updated, or 202 `pending_review` with stable `conflict_ids` when a manual-review field holds the whole merge (no CI change)
- `GET /reconciliation/conflicts` - List the caller organization's conflicts with typed values and `revision`; page and total from one statement
- `POST /reconciliation/conflicts/{id}/resolve` - `accept_source | accept_target | merge | dismiss_stale` at `expected_revision`; stale or changed revision 409, foreign/missing 404
- `GET/POST /reconciliation/rules`, `PUT/DELETE /reconciliation/rules/{id}`, `GET /reconciliation/source-authorities`, `PUT /reconciliation/source-authorities/{source}` - The caller organization's policy only (writes need admin); foreign, missing and legacy rules share one 404. `?scope=global` is 403 for every role, and legacy organization-less rows are inert (founder decision 2026-10-20). GraphQL getRules/getSourceAuthorities/createRule/updateSourceAuthority remain refused.
- `GET /reconciliation/lineage/{ci_id}`, `GET /reconciliation/field-sources/{ci_id}` - Caller-owned CI lineage and field sources; foreign and missing CIs share one 404 (GraphQL `getCILineage`/`getCIFieldSources` NOT_FOUND). After the organization guard, both and their GraphQL counterparts return 503 `Service Unavailable` (GraphQL `SERVICE_UNAVAILABLE`) before any data query while the HP1 schema or the Neo4j fence constraint is missing (v16 §3.2)

### Analytics (`/api/v1/analytics`)
- `GET /analytics/dashboard` - Dashboard statistics for the caller's organization. `health_score` (HAP-1923 BW1/BW4) is the percentage of the organization's CIs with `health` `healthy` (one decimal), with the counts in `ci_health` (`{healthy, degraded, critical, total}`); both are `null`, and `health_score` is listed in `unavailable`, when the ITIL incident tables are absent, more than 5000 CIs have an open incident, the incident read failed or timed out, or (for `health_score`) the organization has no CIs; `critical_relationships` counts relationships with at least one endpoint whose `bsm_business_criticality` is `tier_1` or `tier_2` (`services/critical-ci.ts`). `open_drift_count` (HAP-1925 BW5) is the number of CIs whose latest drift detection of their current incarnation shows drift; `configuration_coverage` (BW6) is `{with_owner_and_source, total, ratio}`: CIs with both a normalized `owner` and at least one `ci_source_lineage` row, over all CIs (`ratio` is `null` at 0 CIs). Either is `null` when it cannot be computed (more than 5000 drifted or 20000 total CIs, or a failed read) and `unavailable` lists the null fields (`services/estate-kpi.service.ts`). `kpi_history` and `kpi_delta` (HAP-1925 BW7) give sparkline and delta data for `health_score`, `open_drift_count`, `configuration_coverage_ratio` and `total_cis`: `kpi_history.<metric>` is up to the newest 10 RECORDED daily values (`[{date: "YYYY-MM-DD", value}]`, ascending, `[]` when none) and `kpi_delta.<metric>` is the latest recorded value minus the previous recorded one (`null` with fewer than 2 points). The series is sparse: the first dashboard read of each UTC day records that day's value (table `estate_kpi_snapshots`, append-only, never rewritten), an unavailable (`null`) figure is never recorded, and a day with no read has no point, so a delta compares the two newest recorded days however far apart. Both are `null`, and `kpi_history` is listed in `unavailable`, when the history cannot be written or read; the current figures are unaffected
- `GET /analytics/topology-summary` - Estate topology summary: per-category CI counts, a capped node sample (`limit` 1..500, default 200) and capped edges (`edge_limit` 1..1000, default 400); decommissioned CIs only with `includeInactive=true`. Reads inside the `readCIList` fence, so CIs with a pending or failed reconciliation operation are absent from every field. Shares the `analytics` admission scope (below); 503 for more than 100 CI types or an unavailable CI list, 504 for a Neo4j timeout.
- `GET /analytics/recent-changes` - Tenant-wide recent CI changes (HAP-1926 BW9): `?window=1h|24h` (default `1h`) and `?limit=1..100` (default 20), newest first from `ci_change_history`. A row needs the caller's organization stamp AND a CI that still exists in the caller's organization at the incarnation the row was recorded against; `total` counts every qualifying row in the window. `ci_name`/`ci_type` are `null` when the graph has none. Poll only (no push). Invalid `window`/`limit` is 400, never clamped. Shares the `analytics` admission scope (below).
- `GET /analytics/ci-counts` - CI counts by type
- `GET /analytics/discovery-stats` - Discovery statistics
- `GET /analytics/dependency-depth` and GraphQL `getDependencyDepthStats` share a bounded tenant-edge traversal (128 edges, depth 10, 5-second SQL timeout). Larger graphs return a fixed resource-limit failure; request admission holds REST slots until work finishes.
- `GET /analytics/change-timeline` - Daily `{date, created, updated, deleted}` counts of the caller organization's CI `CREATE`/`UPDATE`/`DELETE` rows in `audit_log` (`?start_date=&end_date=`, default last 30 days, at most 90, else 400; a query over 10 seconds is 503). A deleted CI still counts; rows without an organization count for nobody.
- `GET /analytics/change-timeline` and GraphQL `getChangeFrequencyByType` share the `analytics` admission scope (`reserveAnalysisSlots`): at most 1 in flight per principal and 2 per organization, with 10 requests/principal/minute and 40/organization/minute. A refused GraphQL call returns `Analytics analysis rate limit exceeded` / `TOO_MANY_REQUESTS` before any graph read.

### Anomalies (`/api/v1/anomalies`)
- All routes require a verified token organization. Recent, per-CI and stats reads include only rows explicitly stamped with that organization and the graph CI's current incarnation; old rows remain inaccessible.
- `GET /anomalies/recent`, `GET /anomalies/stats` - Tenant-proven anomalies only. The two UI reads share dedicated anomaly admission: at most 2 in flight per principal and 4 per organization, with 10 requests/principal/minute and 40/organization/minute; unrelated analytics retain their own limits. Scoped keyset pagination accepts up to 4096 graph CIs in 512-CI pages; each Neo4j page holds one of the 8 process-wide CI-analytics read slots only for its own query (`iterateScopedAnomalyIncarnationPages`), never while the SQL page runs. Each SQL page has a 5-second statement timeout, the request has a 12-second response deadline with admission held through work completion, and an exceeded budget returns fixed 503 without partial results.
- `GET /anomalies/ci/{ciId}` - Tenant-proven current-incarnation anomalies; foreign and missing CI IDs return identical 404.
- `GET /anomalies/recent` takes `status` (`detected`, `investigating`, `confirmed`, `false_positive`, `resolved`, `ignored` or `all`); without it the list holds `detected` and `investigating`.
- `PATCH /anomalies/{id}/status` - A non-UUID `id` is a validation 400 before any query. Look up only a caller-attributed row, verify its current graph CI directly, then mutate with atomic SQL row-owner/incarnation predicates; foreign, stale and missing IDs return identical 404 regardless of tenant graph size. `investigating` answers 409 `{success: false, error: 'Conflict'}` and changes nothing while another anomaly of the same CI incarnation and type is `detected` or `investigating`. `resolved_by` is the authenticated user's id; a body `resolved_by` is ignored. A 500 carries only the fixed `Failed to update anomaly status` / `Internal error` body.
- `POST /anomalies/detect` - Fixed 403 for all callers. Detection runs only on the server schedule; it records each CI's organization and incarnation on the anomaly and stores nothing for a CI without them. Legacy rows without them stay hidden; never infer their provenance from a matching CI ID.

### Jobs (`/api/v1/jobs`)
- `GET /jobs/stats` - Global job statistics (fixed 403)
- `GET /jobs/discovery` - List discovery jobs (platform administrator). `discoveredCIs` is the count a completed job reported, for jobs of the caller's organization; otherwise null, never a stand-in 0. Discovery execution is currently switched off (the only registered worker drains queued legacy jobs without running them), so newly completed jobs stay null until it is switched back on
- `POST /jobs/discovery/{provider}` - Trigger discovery
- `GET /jobs/{queueName}/{jobId}` - Get job status
- `DELETE /jobs/{queueName}/{jobId}` - Cancel job
- `POST /jobs/{queueName}/{jobId}/retry` - Retry job
Job detail, queue lists, failed jobs, discovery lists, cancel/retry, and logs
require a verified organization claim. Jobs without a matching organization
stamp (including legacy jobs) are inaccessible; foreign and missing IDs return
the same 404. Job data, results, failures, progress and free-form logs are not
returned. Schedule responses omit stored configuration. Queue and failed-job
lists accept non-negative integer `start`/`end` and optional `limit`, reject
invalid ranges with fixed 400, and read at most 100 BullMQ jobs per request
before filtering by organization. Pagination reports the queue offset, the
bounded `limit`, and an explicit `hasMore`: each request reads one position
past the page (at most `limit` + 1), returns `limit` jobs at most, and sets
`hasMore` only when that extra position held a job. It carries no `total` and
does not expose cross-tenant totals. Global queue clean,
pause/resume, stats (including repeatable job metadata), worker status, queue
health and metrics, discovery aggregates, schedule listings and both discovery
and ETL provider/type schedule updates return the same fixed 403 for every
authenticated role until the global-operation policy exists. The web UI shows
the global queue/schedule controls as unavailable without requesting them;
organization-owned job lists continue to load.
Legacy `GET /discovery/jobs` accepts `limit` 1–100 and non-negative `offset`;
larger limits receive 400. `limit` applies **per discovery queue/state**, not
to the merged response: each queue/state reads at most `limit` BullMQ jobs
starting at `offset`, and the response returns every owned job in those windows,
sorted by timestamp (up to 16 × `limit` with four queues and four states).
This reaches later windows without scanning preceding foreign jobs. Pagination
reports `count` (returned jobs), `offset`, `limit` (per-source window), and
`truncated: true`; it deliberately omits exact `total`. These windows are not
a tenant-wide ranking: under mixed states/queues or high foreign volume, pages
can be incomplete or overlap. A tenant-exact pagination contract remains HAP-546.

`cmdb jobs run:discovery nmap --config '{"targets":["192.0.2.1"]}'`
calls the authenticated `POST /jobs/discovery/{provider}` endpoint rather than
writing to BullMQ directly. Set `CMDB_API_URL` (or global `--url`) and supply
`CMDB_API_KEY` (or global `--key`) via the configured `API_KEY_HEADER_NAME`
(default `X-API-Key`), or a JWT via `CMDB_ACCESS_TOKEN` (or `--token`).
The API derives the organization from the verified credential; missing,
invalid, or tenantless credentials fail without queueing a job. Authenticated
SSH requests to either `POST /jobs/discovery/ssh` or the legacy
`POST /discovery/schedule` return the same fixed 409 regardless of target shape;
SSH credential-backed execution is restored by HP1-S5.



### Business Services (`/api/v1/business-services`)
Scoped to the caller's organization: 403 without an organization claim; a service outside the caller's organization returns the same 404 as a missing one. Create assigns a globally unique `service_id`; supplied IDs are rejected with 400.
- `GET /business-services` - C1 list (HAP-1425): `?lifecycle=&cursor=&limit=` (limit 1-100, default 50) answers `{items[], next_cursor|null, as_of}`, each item the C1 service read below; follow `next_cursor` until null. The cursor is opaque, bound to the token's organization and valid for 1 hour: altered, foreign or expired is 404. `tenant_id`/`organization_id` parameters and an unknown `lifecycle` are 400. Read-only consumers use a `viewer` principal, which every write route refuses with 403. `page` is deprecated (old `{data, pagination}` offset envelope)
- `POST /business-services` - Create business service
- `GET /business-services/{service_id}` - Get business service with mapped-CI and dependency counts, plus the Suite Contracts v2 C1 fields (`tenant_id`, `owner`, `criticality`, `lifecycle`, `dependencies[]`, `offerings[]`)
- `GET /business-services/availability` - 24 h availability of the top services (HAP-1926 BW10), `?limit=1..50` (default 5). Incident-derived, not probed: P1/P2 incidents (not cancelled) on the service's mapped CIs, clipped to the last 24 h (a resolved/closed incident with no `resolved_at`/`closed_at` ends at `updated_at`), overlaps merged; `basis: "incident_derived"`. A mapped service with no such incident reads 100 (no P1/P2 recorded, not a verified uptime); a service with no mapped CI has `null` figures listed in `unavailable`. Services are `live`/`retiring`, most critical first. A read that hits its statement timeout is `503` `Analytics resource limit exceeded`. Registered before `/{service_id}`.
- `PATCH /business-services/{service_id}` - Update business service (409 when moving out of live while an offering is live)
- `DELETE /business-services/{service_id}` - Delete business service (409 when it has CI mappings, dependencies or offerings: retire it)
- `GET /business-services/{service_id}/cis` - Mapped CIs
- `POST /business-services/{service_id}/cis` - Map CIs
- `DELETE /business-services/{service_id}/cis/{ci_id}` - Unmap CI
- `GET /business-services/{service_id}/dependencies` - Service dependencies
- `GET /business-services/{service_id}/context` - C1 context read: dependency and impact subgraph (services and mapped CIs, both directions, depth 5 / 100 nodes / 400 adjacency rows / 5 s statements; refused with 503/504 over a bound, never truncated). CI-to-CI edges carry `currentness` and `evidence` (HAP-2030); service-to-service and MAPPED_CI edges carry neither
- `POST /business-services/{service_id}/dependencies` - Create dependency
- `DELETE /business-services/{service_id}/dependencies/{depends_on_service_id}` - Delete dependency
- `GET /business-services/{service_id}/health` - Incident and change metrics (7/30-day UTC windows)
- `GET /business-services/{service_id}/costs` - Monthly cost summary
- `GET /business-services/{service_id}/offerings` - The service's offerings (C1 offering reads, oldest first)
- `POST /business-services/{service_id}/offerings` - Create offering (`write`; 409 under a retired service, or live under a service that is not live)

### Service Offerings (`/api/v1/service-offerings`)
Offerings belong to one business service of the caller's organization (HAP-1424); another organization's offering returns the same 404 as a missing one, and the database refuses an offering whose service is another tenant's. Each write appends one `SERVICE_OFFERING` row to the hash-chained audit log.
- `GET /service-offerings/{offering_id}` - C1 offering read (`offering_id`, `service_id`, `tenant_id`, `name`, `description`, `audience`, `lifecycle`, `service_level`, `version`, `updated_at`)
- `PATCH /service-offerings/{offering_id}` - Update offering (`write`; optional `If-Match: "<version>"`; retire with `lifecycle = retired`; lifecycle moves forward only)

### Health (`/api/v1/cmdb-health`)
- `GET /cmdb-health`, `/ready` - Public dependency status (`{ "_status": "healthy" | "unhealthy" }` or `{ "_ready": boolean }`); 200 when ready, 503 otherwise. Both routes share a five-second completion-based cache, including failures, and a two-second response deadline. At most one physical operation per dependency is outstanding, even after a timeout; no further probe begins on that dependency until it settles. No dependency details, version, uptime, timestamp, capacity or raw errors are public. `GET /alive` is a public process-only liveness probe returning 200 `{ "_alive": true }` without dependency I/O.
  Supplying credentials to these public paths does not enable detailed output; authenticated UI and operator diagnostics remain on `/cmdb-health/services`.
- `GET /cmdb-health/services` - Authenticated service status and latency (JWT or API key); probes share an in-flight request and are cached for 5 seconds, including down statuses. Each physical dependency (Neo4j, Redis, PostgreSQL) is limited to one outstanding probe; a two-second timeout returns down without starting another probe until the old operation settles. Discovery Engine and ETL Processor have no bounded probe here, so they report `unknown` (never `healthy`, no `response_time_ms`, `last_check` = assessment time) and add no I/O; `response_time_ms` appears only on measured healthy probes. Header and HealthDashboard use the authenticated `apiClient` and show `unknown` as a neutral "Not probed" state.
- `GET /cmdb-health/metrics`, `/timeseries` - Authentication required, then fixed 403 for every role; global counts and trends are not tenant-scoped. The Health dashboard shows service availability without polling refused aggregates.

## Authentication

All API endpoints except `/auth` public actions, `/cmdb-health`, `/cmdb-health/ready`, `/cmdb-health/alive` and `/api-docs` (mounted only when `API_DOCS_ENABLED=true`, then unauthenticated) require authentication. `/cmdb-health/metrics` and `/timeseries` authenticate before their fixed refusal; `/cmdb-health/services` authenticates before probing.
Root Prometheus `/metrics` (outside `/api/v1`) accepts only `Authorization: Bearer $METRICS_SCRAPE_TOKEN` (401 otherwise) and answers 404 while that token is unset or shorter than 32 characters.

### JWT Token Authentication

1. Login to get token:
```bash
curl -X POST http://localhost:3000/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"password123"}'
```

2. Use token in requests:
```bash
curl -H "Authorization: Bearer YOUR_JWT_TOKEN" \
  http://localhost:3000/api/v1/cis
```

### API Key Authentication

1. Create API key:
```bash
curl -X POST http://localhost:3000/api/v1/auth/api-keys \
  -H "Authorization: Bearer YOUR_JWT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Production Automation"}'
```

2. Use API key in requests:
```bash
curl -H "X-API-Key: YOUR_API_KEY" \
  http://localhost:3000/api/v1/cis
```

## Rate Limiting

The API mounts no global rate limiter (`ApiServer.setupMiddleware`), so there is no per-token or per-API-key hourly or burst budget. Limiters sit on four auth routes registered in `AuthController` and on `POST /api/v1/agents/heartbeat`:

| Route | Limiter | Budget (`rateLimit.endpoints`) |
|-------|---------|--------------------------------|
| `POST /api/v1/auth/login` | `RateLimitMiddleware.limit('auth', …)` | `auth` (default 20 per hour per client address), `authAccount` (5 per 15 minutes per account and client address), `authAccountGlobal` (20 per 15 minutes per account) |
| `PUT /api/v1/auth/password` | `RateLimitMiddleware.limit('auth', { perUser: true })` | `auth` per client address, `authAccount` per verified user |
| `POST /api/v1/auth/sessions/revoke-others` | `RateLimitMiddleware.limit('auth', { perUserClient: true, perSession: true })` | `auth` per client address, `authAccount` per verified user AND client address, and `authAccount` per verified user AND session (the access token's `_authTime`, constant across refresh; across all client addresses; HAP-1716). A token without `_authTime` gets `401` before the limiter |
| `POST /api/v1/auth/refresh` | `RateLimitMiddleware.custom(endpointBudget('rest'), 'auth-refresh')` | `rest` (default 1000 per hour per client address); not mounted when `rest.max` is `0` |
| `POST /api/v1/agents/heartbeat` | `RateLimitMiddleware.custom(endpointBudget('agentHeartbeat'), 'agent-heartbeat', { admittedOnly: true })` | `agentHeartbeat` (default 600 per hour per verified user: the user behind the JWT or API key), checked before body validation; only admitted requests count; not mounted when `agentHeartbeat.max` is `0` |

Analysis requests (`executeBoundedAnalysis`) and GraphQL requests (`admitGraphQLRequest`) have in-process admission gates that answer `429` without the headers below. The shipped `infrastructure/docker/nginx.conf` adds per-client-address zones, each answering `limit_req_status 429`: `api_limit` (100r/s, `burst=50`, `location /api/`), `auth_limit` (5r/m, `burst=2`, login and password change only), `auth_session_limit` (2r/s, `burst=20`, the other `/api/v1/auth/` paths) and `graphql_limit` (50r/s, `burst=20`, `location /graphql`). The full rules are in [API_DOCUMENTATION.md](../../docs/API_DOCUMENTATION.md#rate-limiting).

Rate limit headers (sent only by the auth endpoints `POST /api/v1/auth/login`, `POST /api/v1/auth/refresh` and `PUT /api/v1/auth/password`, and by `POST /api/v1/agents/heartbeat`; no other route sends them; absent when `rateLimit.enabled` is `false`, on a bypass-header match, when the endpoint's `max` is `0` or on a limiter store error):
- `X-RateLimit-Limit`: Maximum requests
- `X-RateLimit-Remaining`: Remaining requests
- `X-RateLimit-Reset`: Unix epoch milliseconds when the limit resets

Requests refused before the limiter runs carry no rate-limit headers: `requireAuthHeader` on refresh, and `authenticate()` / `requireJwtSession()` on password.

## Common Response Codes

| Code | Description |
|------|-------------|
| 200 | Success |
| 201 | Created |
| 204 | No Content (successful deletion) |
| 400 | Bad Request (validation error) |
| 401 | Unauthorized (authentication required) |
| 403 | Forbidden (insufficient permissions) |
| 404 | Not Found |
| 409 | Conflict (duplicate resource) |
| 429 | Too Many Requests (rate limit) |
| 500 | Internal Server Error |
| 503 | Service Unavailable |

## Reusable Schemas

The OpenAPI spec defines comprehensive schemas for:

### Core Types
- `CI` - Configuration Item
- `CIType` - CI type enumeration (24 types)
- `CIStatus` - CI status (active, inactive, maintenance, decommissioned)
- `Environment` - Deployment environment
- `Relationship` - CI relationship
- `RelationshipType` - Relationship types (18 types)

### Credentials
- `Credential` - Unified credential
- `CredentialSummary` - Credential list item
- `AuthProtocol` - Authentication protocols (14 protocols)
- `CredentialScope` - Credential scopes
- `CredentialAffinity` - Affinity matching rules
- `CredentialSet` - Credential set with fallback

### Discovery
- `DiscoveryDefinition` - Discovery configuration
- `DiscoveryProvider` - Provider types (14 providers)
- `DiscoveryMethod` - connector vs agent
- `DiscoveryAgent` - Agent registration

### Connectors
- `ConnectorRegistryEntry` - Registry metadata
- `InstalledConnector` - Local installation

### Reconciliation
- `MatchRequest` - CI matching request
- `MergeRequest` - CI merge request
- `ReconciliationConflict` - Conflict details
- `ReconciliationRule` - Reconciliation rules

### Analytics & Monitoring
- `Anomaly` - Anomaly detection result
- `Job` - Background job status
- `AuditEntry` - Audit trail entry

### Business Services
- `BusinessService`, `BusinessServiceDetail` - Service (detail adds counts and the C1 fields)
- `BusinessServiceContext`, `BusinessServiceContextReach`, `C1Lifecycle` - C1 context subgraph and lifecycle
- `BusinessServiceInput`, `BusinessServiceUpdate` - Create / update bodies
- `BusinessServiceCIMapping`, `BusinessServiceDependency` - Child read items
- `BusinessServiceHealth`, `BusinessServiceCosts` - Metric bodies
- `CountValue` - Integer count, emitted as a decimal string

## Code Generation

### Generate TypeScript Client

```bash
npm install -g @openapitools/openapi-generator-cli

openapi-generator-cli generate \
  -i http://localhost:3000/api-docs/openapi.json \
  -g typescript-axios \
  -o ./generated-client
```

### Generate Python Client

```bash
openapi-generator-cli generate \
  -i http://localhost:3000/api-docs/openapi.json \
  -g python \
  -o ./generated-client-python
```

### Generate Java Client

```bash
openapi-generator-cli generate \
  -i http://localhost:3000/api-docs/openapi.json \
  -g java \
  -o ./generated-client-java
```

## Testing with Swagger UI

1. Open Swagger UI: `http://localhost:3000/api-docs`
2. Click "Authorize" button
3. Enter JWT token or API key
4. Explore endpoints and execute test requests

## Best Practices

### Pagination
Most list endpoints support pagination:
```
GET /api/v1/cis?_limit=100&_offset=0
```

### Filtering
Use query parameters for filtering:
```
GET /api/v1/cis?_type=server&_status=active&_environment=production
```

### Metadata Filtering
Search CIs by metadata fields:
```json
POST /api/v1/search/advanced
{
  "_query": "web",
  "_metadata_filters": {
    "os": "Ubuntu",
    "cpu_cores": 8
  }
}
```

### Error Handling
All errors follow standard format:
```json
{
  "error": "Validation Error",
  "message": "Invalid CI type provided",
  "details": [
    {
      "field": "_type",
      "error": "must be one of [server, virtual-machine, ...]"
    }
  ]
}
```

## Validation

The API uses Joi validation schemas with comprehensive rules:

- String length limits
- Enum validation
- UUID format validation
- CIDR network format
- Date/time format
- Nested object validation
- Array item validation

## Security

### Authentication Methods
1. **JWT Tokens**: Short-lived session tokens
2. **API Keys**: Long-lived programmatic access

### Security Headers
- Content Security Policy (CSP)
- CORS enabled
- Helmet security middleware

### Credential Encryption
All credentials stored with AES-256 encryption:
- Credentials encrypted at rest
- Secrets redacted in responses
- Audit logging for credential access

## Monitoring

### Health Check
```bash
curl http://localhost:3000/api/v1/cmdb-health
```

Response (200; returns 503 with `{ "_status": "unhealthy" }` if unavailable):
```json
{ "_status": "healthy" }
```

### API Documentation Health
```bash
curl http://localhost:3000/api-docs/health
```

Response:
```json
{
  "status": "ok",
  "openapi_version": "3.0.0",
  "api_version": "2.0.0",
  "paths_count": 100,
  "schemas_count": 45
}
```

## Updating the Specification

When adding new endpoints:

1. Edit `openapi.yaml`
2. Add path definition under `paths:`
3. Define request/response schemas under `components/schemas:`
4. Add examples for request bodies
5. Document all parameters and responses
6. Restart API server to reload spec

## Additional Resources

- **Swagger Editor**: https://editor.swagger.io/ (paste YAML for validation)
- **OpenAPI Specification**: https://swagger.io/specification/
- **Swagger UI Documentation**: https://swagger.io/tools/swagger-ui/
- **HappyCMDB Docs**: http://localhost:8080

## Support

For issues or questions about the API:
- GitHub Issues: https://github.com/happycmdb/happycmdb/issues
- Documentation: http://localhost:8080
- Email: support@happycmdb.io
