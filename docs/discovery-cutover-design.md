# Discovery cutover (S5): journaled, credential-less nmap first

Status: design for security and reliability review (HAP-4307, under HAP-1452). Nothing described here as **Proposed** exists. Baseline: `b1bb7c0b` (`origin/main`); every `file:line` is read at that commit.

Labels: **[Observed]** read in the code or history at the baseline. **[Inferred]** follows from observed facts or from library behaviour that no test here pins. **[Proposed]** design decision for a later slice.

Authority: the founder ruling of 2027-01-01 on HAP-4307 ("Authorize the S5 journaled discovery cutover now under HAP-1452... Design with security and reliability review first, then slices. First slice: credential-less nmap, public targets only, platform admins only, credential runs fail closed, all switches off. No deploy and no switch turned on without my separate approval.") and the design brief "HappyCMDB: Discovery in production and cost per service" v1 (2026-11-02; slices D1–D6, quoted in section j; the brief is not in this repository). Where they differ the ruling wins. One such case: the brief's D5 waits for D4, but the first slice is credential-less, so it does not wait.

File aliases used below:

| Alias | File |
|---|---|
| `routes` | `packages/api-server/src/rest/routes/discovery-definition.routes.ts` |
| `service` | `packages/api-server/src/services/discovery-definition.service.ts` |
| `controller` | `packages/api-server/src/rest/controllers/discovery-definition.controller.ts` |
| `jobs` | `packages/api-server/src/rest/controllers/jobs.controller.ts` |
| `job-scope` | `packages/api-server/src/rest/controllers/job-scope.ts` |
| `auth` | `packages/api-server/src/middleware/auth.middleware.ts` |
| `orchestrator` | `packages/discovery-engine/src/orchestrator/discovery-orchestrator.ts` |
| `switch` | `packages/discovery-engine/src/schedulers/scheduling-switch.ts` |
| `scheduler` | `packages/discovery-engine/src/schedulers/discovery-scheduler.ts` |
| `sync` | `packages/discovery-engine/src/schedulers/scheduler-sync.service.ts` |
| `worker` | `packages/discovery-engine/src/workers/nmap-discovery.worker.ts` |
| `egress` | `packages/common/src/security/discovery-egress.ts` |
| `scan-config` | `packages/common/src/utils/discovery-scan-config.ts` |
| `queue-config` | `packages/common/src/queues/queue-config.ts` |
| `neo4j` | `packages/database/src/neo4j/client.ts` |
| `journal` | `packages/database/src/journal/journal.ts` |

## a. Why the server refuses schedule and run today

**[Observed]** The refusals:

| What | Where | Behaviour |
|---|---|---|
| Shared refusal | `packages/api-server/src/rest/routes/discovery-definition.routes.ts:41-44` | 503 "Discovery execution is disabled until the journaled cutover". |
| Every `/:id/schedule*` path | `packages/api-server/src/rest/routes/discovery-definition.routes.ts:45-46` | `requirePlatformAdmin()`, then 503. Mounted before the organization check at `:47`. |
| Run | `packages/api-server/src/rest/routes/discovery-definition.routes.ts:176-181` | `write` permission, then 503. |
| Enable/disable handlers | `packages/api-server/src/rest/routes/discovery-definition.routes.ts:183-195` | Unreachable: the mount at `:45-46` answers first. |
| Legacy `POST /discovery/schedule` | `packages/api-server/src/rest/routes/discovery.routes.ts:56-60` | `write`, then the same 503. `test-connection` (`:89-92`) answers it too. |
| `POST /jobs/discovery/:provider` | `packages/api-server/src/rest/controllers/jobs.controller.ts:136-141` | 409 "Create runs through organization-owned definitions". |
| Workers | `packages/discovery-engine/src/orchestrator/discovery-orchestrator.ts:22-32` | Every discovery queue gets a drain that empties job data (`:26`) and returns `_refused: 1`. |
| Orchestrator entry points | `packages/discovery-engine/src/orchestrator/discovery-orchestrator.ts:36-50` | Trigger and schedule methods throw. |
| Scheduler switch | `packages/discovery-engine/src/schedulers/scheduling-switch.ts:28` | Anything but the exact string `true` starts nothing; called at `packages/api-server/src/index.ts:68` and `packages/cli/src/commands/worker.command.ts:43-45`. |

**[Observed]** The stated reason (`routes:39-40`): stored legacy definition payloads may hold inline credentials, so nothing may enqueue or enable them.

**[Inferred]** Setting `DISCOVERY_SCHEDULER_ENABLED=true` today would scan nothing: repeatables land on `discovery-nmap`, which the drain consumes (`queue-config:207-209`).

**[Observed]** Gaps the cutover must close. Removing the 503s alone would be unsafe.

| # | Gap | Evidence |
|---|---|---|
| G1 | A run is enqueued before its transaction commits. | `service:495-513` versus `service:525` |
| G2 | Run-time answers do not name the refusal. A stored over-cap definition counts as unsafe legacy config, so run says "requires migration" (409), not a size refusal; an inactive definition is a 500. | `service:466-468`, `service:480-482`, `scan-config:89-97`, `controller:317` |
| G3 | Cron validation only counts fields and allows 6 (seconds). | `service:637-644` |
| G4 | The scheduler arms every `is_active` row that has a `schedule`; `is_active` defaults to true, and create and update need only `write`. Arming the switch would bypass any enable gate. | `scheduler:154-160`, `routes:105`, `routes:129-137`, `routes:160-167` |
| G5 | Change detection reads `MAX(updated_at)` over rows that still have a schedule, so deletions and cleared schedules go unseen; the watermark advances before the sync succeeds. | `sync:106-110`, `sync:126`, `sync:132`, `sync:87` |
| G6 | On a database error at start the scheduler falls back to built-in provider schedules with no organization. | `scheduler:115-119`, `scheduler:44-59` |
| G7 | Repeatable job data snapshots the scan config; resync compares only the cron string. | `scheduler:482-488`, `scheduler:589` |
| G8 | Retries multiply: 3 attempts inside a scan, 3 BullMQ attempts on a manual run. The queue defaults use `_attempts`/`_backoff` keys. | `worker:99`, `service:507`, `queue-config:16-25`, `packages/common/src/queues/queue-manager.ts:72` |
| G9 | No scan time limit (node-nmap 4.0.0 `index.js:117`, `scanTimeout = 0`), and any stderr output fails the scan (`index.js:184-194`). | dependency, not in the tree |
| G10 | CI id is `nmap-<ip>` with no organization, so two organizations seeing one address collide. | `worker:283` |
| G11 | The worker infers relationships from heuristics. | `worker:519-674` |
| G12 | Nothing consumes jobs into scans, and nothing maps `scanOptions` to a scan type. | `orchestrator:22-32`, `worker:36` |
| G13 | While a scan runs, node-nmap keeps an `uncaughtException` listener on the process, so an uncaught exception no longer ends it (scans run in the API process). Its `exit` listener is unbound and does not kill the child. Its 10 ms timer is cleared only on success. | node-nmap 4.0.0 `index.js:163-165`, `:123-128`, `:212-214`; each seen by running it against a fake nmap |

## b. Admission: who may save, enable, disable and run

**[Proposed]** Slice 1 matrix. "Platform admin" is the existing `requirePlatformAdmin()` (`auth:227-250`): JWT session only, a freshly loaded enabled user with the platform flag, never a seeded account (`packages/api-server/src/auth/platform-admin.ts:30-32`). Each row below also requires an organization claim, and the definition is always selected by `(id, organization_id)`.

| Action | Route | Who in slice 1 |
|---|---|---|
| Save (create, update, delete) | existing definition routes | `write`, unchanged. Saving never arms anything. |
| Run | `POST /discovery/definitions/:id/run` | platform admin + org claim |
| Enable schedule | `POST /discovery/definitions/:id/schedule/enable` | platform admin + org claim |
| Disable schedule | `POST /discovery/definitions/:id/schedule/disable` | platform admin + org claim; allowed with every switch off |
| Organization switch | `PUT /discovery/switch` (new) | platform admin + org claim, own organization only |
| Run history | `GET /discovery/definitions/:id/runs` (new) | platform admin + org claim |

**[Proposed]** The `/:id/schedule` mount at `routes:45-46` is removed, so both schedule routes pass the organization check. Consequence: a platform admin can enable and run only their own organization's definitions. In slice 1 that is the internal tenant, which matches D6.

**[Proposed]** Definition revision. It binds what a platform admin saw to what is scanned, because a `write` user (`packages/api-server/src/auth/types.ts:175-180`) may edit targets at any moment (`routes:160-167`). `revision` is a server-computed hash over the stored provider, method, credential ids, config, field mappings, schedule and `is_active`. The definition read and list responses return it, except for a row with unsafe config (below). Run and enable take it in the request body. They first read the definition without a lock and run every check of the order below on that read, DNS included. Then, inside the admission transaction, they read the row `FOR NO KEY UPDATE`, repeat the unsafe-config and revision checks, and write. No DNS lookup runs while the row is locked. A missing or different value at either comparison is 409 `DEFINITION_CHANGED`. The checks that count other rows (`SCHEDULE_LIMIT`, `RUN_ALREADY_ACTIVE`, `RUN_RATE_LIMITED`) run inside that transaction. Run stores the revision in the run row and enable stores it as `approved_revision`, in that same transaction, so no PUT falls between compare and store. The consumer compares it again at claim and while the run is running (sections c and d).

**[Proposed]** No revision for unsafe config. A row whose stored config fails `hasUnsafeDiscoveryDefinitionConfig` (`scan-config:89-97`; the stored value, not the public projection) has no `revision`. Every path that would compute one (read, list, any other response carrying a definition, admission, schedule reconcile, claim, the 5 s check) tests this first and computes, returns, stores and logs none. Such a row may hold inline credentials, which the API withholds by returning `{}` (`scan-config:80-87`). The two read routes need only an organization claim (`routes:140-144`, `:154-157`), so a hash of the raw config would let any member, a `viewer` included, test password guesses offline. These rows cannot run, and update already answers 409 for them (`service:266`), so omitting the value costs nothing. A keyed HMAC would also close this; omission needs no new secret.

**[Proposed]** Enable is an approval, stored apart from `is_active`: `schedule_enabled` (default false, no backfill), `schedule_enabled_by`, `schedule_enabled_at`, `approved_revision`. A PUT that changes any hashed field, deactivation included, clears the approval. The scheduler arms only approved rows whose current revision equals `approved_revision`, so an edit by an older image, which does not clear the approval, is not armed either; this closes G4. Enabling an already approved, unchanged revision keeps `schedule_enabled_at`. Disable clears the approval and leaves `is_active` alone (today it sets `is_active = false`, `service:625-626`, which also blocks manual runs).

**[Proposed]** Order of checks for run and enable, first failure answers: authentication (401), platform admin, organization claim, definition lookup (404), deployment switches, excluded-address list (section e), organization switch, stored address volume (`TARGET_REFUSED`), unsafe config (`CONFIG_MIGRATION_REQUIRED`), revision, definition state, bounds. Unsafe config comes before revision because such a row has none and must not answer `DEFINITION_CHANGED`. Volume comes before both because an over-cap row also counts as unsafe (G2). Foreign and missing definitions give the same 404.

**[Proposed]** Named refusals. 403 bodies keep the existing BW16 shape and codes (`packages/api-server/src/middleware/forbidden-response.ts:20-26`); 409 bodies are `{ success: false, error: 'Conflict', code, message }` with fixed messages that echo no target or config.

| Status | `code` | Reason | run | enable |
|---|---|---|---|---|
| 403 | `PLATFORM_ADMIN_REQUIRED` | not a platform admin, API key, seeded account (also disable) | yes | yes |
| 403 | `ORGANIZATION_REQUIRED` | no organization claim (also disable) | yes | yes |
| 404 | `DEFINITION_NOT_FOUND` | missing or another organization's (also disable) | yes | yes |
| 409 | `DISCOVERY_DISABLED` | deployment execution switch off | yes | yes |
| 409 | `SCHEDULER_DISABLED` | deployment scheduler switch off | | yes |
| 409 | `EXCLUSIONS_UNCONFIGURED` | `DISCOVERY_EXCLUDED_CIDRS` unset, empty or malformed (section e) | yes | yes |
| 409 | `ORGANIZATION_DISABLED` | organization switch off | yes | yes |
| 409 | `DEFINITION_CHANGED` | request `revision` missing or not the stored one | yes | yes |
| 409 | `DEFINITION_INACTIVE` | `is_active = false` | yes | yes |
| 409 | `CREDENTIAL_RUNS_UNAVAILABLE` | `credential_id` or `credential_set_id` set | yes | yes |
| 409 | `PROVIDER_UNSUPPORTED` | provider is not `nmap` | yes | yes |
| 409 | `METHOD_UNSUPPORTED` | `method = agent` (no agent execution path) | yes | yes |
| 409 | `SCAN_MODE_UNSUPPORTED` | any `scanOptions` flag true (slice 1 is host discovery only) | yes | yes |
| 409 | `FIELD_MAPPINGS_UNSUPPORTED` | non-empty `field_mappings` (not applied in slice 1) | yes | yes |
| 409 | `CONFIG_MIGRATION_REQUIRED` | unsafe legacy config | yes | yes |
| 400 run / 409 enable | `TARGET_REFUSED` | non-public, excluded, over-cap, unresolvable or empty target set. 400 at run follows D1 ("400 at write and at run"). | yes | yes |
| 409 | `SCHEDULE_MISSING` | no `schedule` (today 400, `controller:363-368`) | | yes |
| 409 | `SCHEDULE_UNSUPPORTED` | not 5-field cron, or more often than hourly | | yes |
| 409 | `SCHEDULE_LIMIT` | organization already has 5 approved schedules | | yes |
| 409 | `RUN_ALREADY_ACTIVE` | a queued or running run exists for the definition | yes | |
| 429 | `RUN_RATE_LIMITED` | section e limits | yes | |
| 503 | `JOURNAL_UNAVAILABLE` | journal schema or `AUDIT_CHAIN_KEY` missing, or the audit append failed; nothing is enqueued or armed | yes | yes |
| 503 | `QUEUE_UNAVAILABLE` | enqueue failed; the run row is marked failed | yes | |

**[Proposed]** `PUT /discovery/switch` takes exactly `{ "enabled": boolean }`. It refuses with 401, 403 `PLATFORM_ADMIN_REQUIRED`, 403 `ORGANIZATION_REQUIRED`, 400 for any other body and, only when turning on, 503 `JOURNAL_UNAVAILABLE`. Disable refuses with 401, the two 403s and 404 `DEFINITION_NOT_FOUND`. Turning something off has no switch, revision or audit-path refusal.

**[Proposed]** Audit depends on the direction of the change, and needs a new `audit_entity_type` value.

- Run, enable and organization switch on append an `audit_log` row through `appendAuditEntry` in the same PostgreSQL transaction (the HAP-1423 precedent). If the append fails, the transaction rolls back and the answer is 503 `JOURNAL_UNAVAILABLE`.
- Stops (disable, organization switch off, cancel) must not depend on the audit chain. **[Observed]** `appendAuditEntry` takes a global lock with a 5 s timeout (`packages/database/src/postgres/audit.service.ts:123-124`) and throws without `AUDIT_CHAIN_KEY` (`audit.service.ts:89-94`). **[Proposed]** One transaction commits the state change and a row in a new table `discovery_audit_outbox` (actor, organization, action, entity, time, address, user agent), taking no chain lock. The API process then appends the chain entry, with the time of the stop in its metadata, and deletes the outbox row in one transaction, retrying every 60 s with every switch off or on until it succeeds. An audit outage delays the chain entry, never the stop.

**[Proposed]** Later widening to "admin or operator per the BW16 role contract" is not part of slice 1. It needs all of:

1. Founder approval.
2. A role check (`admin`, `operator`) answering 403 `ROLE_REQUIRED` with `required.roles`. Not `requirePermission('discover')` or `'write'`: the `agent` role holds both (`packages/api-server/src/auth/types.ts:175-180`).
3. A decision on API keys; the default stays JWT only (`JWT_SESSION_REQUIRED`).
4. A per-organization target allowlist approved by a platform admin, because a tenant operator would otherwise choose any public address.
5. Per-organization quotas, and a tenant-scoped run list (the job routes are platform-admin only: `packages/api-server/src/rest/routes/jobs.routes.ts:59`).
6. The UI reading the server's role grants (`packages/api-server/src/rest/auth.controller.ts:98`), not a copy.
7. Two-tenant tests for every route. The organization switch stays platform-admin.

## c. One path: schedule to job to worker to journal

**[Proposed]**

```text
POST /:id/run ── admission ── run row(queued) + audit, COMMIT ── add job ─┐
                                                                          ├─ queue discovery-nmap
approved schedule ── DiscoveryScheduler repeatable ───────────────────────┘        │
                                                                                   v
   consumer: parse ─ claim run ─ re-read definition, approval, switches ─ validate targets
             ─ scan range by range ─ journaled CI writes ─ finalize run row
```

**[Proposed]** Job rules (D2), in force before anything is enqueued:

- One data shape for manual and scheduled jobs: exactly `{ "v": 2, "_definitionId": "<uuid>", "organizationId": "<uuid>" }`. No targets, config, actor or credential. The worker reads them from PostgreSQL at dequeue, which closes G7.
- The BullMQ job id is the run id. Manual: `nmap-<uuid>` as today (`service:486`), returned by the API. Scheduled: BullMQ's own per-occurrence repeat id. **[Inferred]** It is unique per slot; a test pins this.
- `attempts: 1` on both enqueue paths. The only retry is inside the scan (section e).
- The run row commits before `queue.add` (closes G1). A failed add marks the row failed. A crash between the two is caught by the stale-run sweep (section g).

**[Proposed]** Replacing the drain without running old payloads: only `discovery-nmap` gets the new consumer. The drain loop (`orchestrator:30-32`) skips that queue in every process and keeps serving the others. Only a process given the approver authorizer of section h (the API server) registers the consumer; any other, such as the CLI worker (`packages/cli/src/commands/worker.command.ts:39-40`), registers nothing on `discovery-nmap`, so it takes no job and the job waits for the API process. The consumer accepts the exact key set and types above. Anything else is handled as the drain handles it today: `updateData({})`, return `_refused: 1`, never read or log values. **[Observed]** Both legacy payload shapes carry `provider` and `config` (`service:498-504`, `scheduler:482-488`), so neither can pass. **[Proposed]** No separate queue: a second name would have to be added to every hard-coded discovery queue list (`jobs:419-426`), and an old image already drains `discovery-nmap`, which is the safe direction on rollback.

**[Inferred]** In a rolling deploy an old replica's drain may take a new job. It fails closed: nothing is scanned and the sweep fails the run. With switches off there are no new jobs.

**[Proposed]** Claim: one conditional update from `queued` to `running`. A job with a `queued` row for its id is a manual run. A BullMQ repeatable occurrence is a scheduled run and inserts its row, unique on `(definition_id, scheduled_for)`, with the definition's `approved_revision`; if the definition or organization already has its limit of active runs, that row is `refused`, `RUN_ALREADY_ACTIVE`. Any other job is refused. The claim reads the definition, checks the excluded-address list, stored volume and unsafe config in the order of section b, then compares its revision with the run's. The first failure ends the run `refused` with that reason (`DEFINITION_CHANGED` for a difference), with no scanner started. Targets come from that same read and are not read again. A job whose row is already `running` or terminal (stalled redelivery, operator retry) never scans again.

**[Proposed]** Cancel is a stop (section b). It marks the caller organization's `queued` or `running` nmap run `cancelled`, removes a waiting job, leaves a locked active job to the worker, which stops the scan at the next 5 s check, and answers 400 for a terminal run. **[Observed]** Two routes remove jobs today: `DELETE /discovery/jobs/:id` (`packages/api-server/src/rest/controllers/discovery.controller.ts:125-139`) and `DELETE /jobs/discovery-nmap/:jobId` (`packages/api-server/src/rest/routes/jobs.routes.ts:86-87`). **[Proposed]** Both take the run-based path; removing only the BullMQ job would leave a `queued` row that blocks the next run until the sweep. A job with no run row and not of the new shape keeps today's behaviour. Retry on `discovery-nmap` answers 409; a re-run goes through the API.

**[Proposed]** Run record, new table `discovery_runs`: `run_id` (primary key), `organization_id`, `definition_id` (no cascade delete), `trigger` (`manual`, `schedule`), `scheduled_for`, `status` (`queued`, `running`, `completed`, `partial`, `failed`, `refused`, `cancelled`, `missed`), `reason_code`, `requested_by`, `revision`, counts (`addresses`, `hosts_seen`, `created`, `updated`, `unchanged`, `write_failed`), timestamps. A partial unique index allows one `queued`/`running` row per `(organization_id, definition_id)`. Kept 90 days. No targets, errors or nmap output are stored. The table needs its `cmdb_app` grant in `deploy/build01-staging-app-login.sql` (`$hap2126$` block) and in `deploy/cmdb-app-grants.expected`. `discovery_definitions.last_run_status` allows only four values (`packages/database/src/postgres/migrations/001_complete_schema.sql:1159-1161`): `partial` maps to `completed`, `refused` and `cancelled` to `failed`.

**[Proposed]** Runs visible in Discovery jobs: `listDiscoveryJobs` (`jobs:397-549`) builds its nmap entries from `discovery_runs` for the caller's organization, not from Redis. Same response fields, with `status` mapped to the job-state words (`queued`→`waiting`, `running`→`active`, `completed`/`partial`→`completed`, the rest→`failed`) plus `runStatus` and `reasonCode`. This survives Redis retention (`queue-config:28-31`) and shows refused and missed runs. `publicJob` (`job-scope:36-60`) learns the new data shape and exposes `_definitionId` only; today it would print `_legacy`. The other `/jobs/:queueName` reads and `/jobs/discovery/stats` stay views of the queue.

**[Observed]** The web UI reads a job's detail and result from `GET /discovery/jobs/:id` (`web-ui/src/services/discovery.service.ts:277-287`). Its controller has its own `publicJob`, which takes `job.data.provider` (`packages/api-server/src/rest/controllers/discovery.controller.ts:42-57`), and the list filters on the same field (`discovery.controller.ts:111`). New jobs carry no `provider`, and missed or expired runs have no job. **[Proposed]** For nmap both reads use `discovery_runs`, scoped to the caller's organization (none without an organization claim): `id` is the run id, `provider` is `nmap`, `status` as above, `timestamp`, `processedOn` and `finishedOn` come from the run's created, started and finished times, `summary.discoveredCIs` is `hosts_seen` for `completed`/`partial`, and `failureCode` is `reason_code` for a failed state. The list's `status` filter selects `pending`→`queued`, `running`→`running`, `completed`→`completed`/`partial`, `failed`→the rest. The detail falls back to Redis only for a job that is not of the new shape, so another organization's run stays 404.

**[Proposed]** Journaled writes:

- Only through `Neo4jClient.createCI` (`neo4j:470-494`) and `updateCIProperties` (`neo4j:504-518`). Both refuse without the journal schema and audit key (`neo4j:445-449`, `journal:167-199`).
- CI id = hash of `(organization, 'nmap', ip)`, as the AI sync derives ids (`packages/database/src/ai-inventory/ai-sync-writer.ts:172`). Closes G10. No `external_id`, so nothing collides with a user's own.
- Create if absent; update only the discovery-owned fields, only if they changed, and only when the stored `discovery_provider` is `nmap` (the `guard` argument, `neo4j:506`). Never change type, environment or status on update; never delete or retire on absence.
- Actor: the requester for a manual run (`actorType: 'user'`); `discovery:schedule:<definitionId>` with `actorType: 'system'` (`journal:426`) for a scheduled one. The run id goes into the created CI's metadata and audit metadata.
- No relationships. `inferRelationships` output (G11) is not persisted: sharing a public /24 is no evidence of a dependency.
- **[Observed]** Ping discovery reports no ports, so the worker's classifier types every host `network-device` (`worker:461-462`). **[Proposed]** Keep that at create; operators can correct it and rediscovery will not overwrite it. "Last seen" is not tracked in slice 1.

**[Proposed]** D5's "ETL goes through the journal" needs no new work if the graph-write gate stays green: **[Observed]** `packages/api-server/src/__tests__/hp1-s4a-graph-write-inventory.test.ts` allows no `etl-processor` graph mutation.

## d. Kill switches (all default off)

**[Proposed]**

| Switch | Scope | Off means |
|---|---|---|
| `DISCOVERY_EXECUTION_ENABLED` (new) | deployment env, exact `true` | no manual or scheduled scan |
| `DISCOVERY_SCHEDULER_ENABLED` (**[Observed]** exists, `switch:19`) | deployment env, exact `true` | no schedule is armed or fires |
| `DISCOVERY_RESULTS_ENABLED` (new, D5) | deployment env, exact `true` | no discovery CI write; a scan still runs and records counts with reason `RESULTS_DISABLED` |
| `discovery_tenant_switches` row | per organization, database, no row = off | no run, enable, firing, scan or CI write for that organization |

An unreadable switch counts as off.

| Check point | Execution | Scheduler | Organization | Results |
|---|---|---|---|---|
| Admission (API) | yes | enable | yes | |
| Enqueue (manual add, repeatable arm) | yes | repeatable | yes | |
| Dequeue | yes | scheduled jobs | yes | |
| Before each range | yes | scheduled runs | yes | |
| Before each CI write | yes | scheduled runs | yes | yes |

**[Proposed]** On turn-off:

- Queued work: the consumer still runs, claims each job, marks it `cancelled` with the switch as reason and does not scan. Nothing is replayed when the switch returns.
- Running work: every 5 seconds while the run is `running` (scan and writes) the worker re-reads the organization switch, the run row and the definition. A switch off, a cancel, a deleted definition, unsafe config, a revision that differs from the run's or, for a scheduled run, a cleared approval kills the nmap child (section e). The run is `cancelled` with that reason (`CONFIG_MIGRATION_REQUIRED` for unsafe config, tested before any revision is computed; `DEFINITION_CHANGED` for any other edit, deactivation included); writes already committed stay and are journaled.
- Schedules: reconcile removes that organization's repeatables within one 60 s tick; the dequeue check covers the gap.
- **[Observed]** With the scheduler switch off at start, nothing touches queues (`switch:10-11`), so repeatables from an earlier process stay in Redis. **[Proposed]** The dequeue check refuses them.
- **[Inferred]** An env switch changes only on restart. The organization switch is the runtime stop.

## e. Targets and bounds

**[Observed]** Already on `main`: blocked private, reserved, metadata and platform ranges (`egress:11-30`); DNS answers all checked and the address pinned (`egress:86-112`); 4096 addresses per range and 65536 per definition (`egress:115-129`); CIDR overlap with blocked space refused, IPv6 CIDR only `/128` (`egress:132-157`); 256 targets (`scan-config:16`); 4 concurrent ranges (`worker:11`, `worker:138`); a target refusal is never retried (`packages/common/src/utils/retry.ts:66-68`).

**[Proposed]** Scope rule. nmap receives only definition CIDRs, definition literals, or the pinned address of a definition hostname, and a fixed argument list with no user-supplied flags: `-sn -n --max-rate 50 --max-retries 1 -oX -`. Today's `quick` mode is `-sP` (node-nmap `index.js:236-240`), the same ping scan without these limits and with reverse DNS. `-n` keeps attacker-controlled PTR names out of CI names (name = address). There is no `--host-timeout`: upstream nmap's `scan_engine.cc` does not apply it to a ping scan (**[Inferred]** for the version in the image), so the time bound is the hard limit per range below. A reported address outside the requested set is dropped. No port, version, OS or script scan in slice 1.

**[Proposed]** Scan process. L2 spawns `nmap` itself (`child_process.spawn`, an argument array of those flags and the target, no shell) instead of using node-nmap, because of G9 and G13. A cancel or the range deadline (one `setTimeout`) sends SIGKILL. A bound `process` `exit` listener kills the child, and no `uncaughtException` listener is added. Timer and listener are removed when the child closes, however the scan ends. Success is exit status 0 with parsable XML; stderr output alone does not fail a scan.

**[Proposed]** Checked three times:

| When | Checks | On failure |
|---|---|---|
| Save | syntax and volume (existing), plus blocked literals/CIDRs, platform names and excluded CIDRs, without DNS | 400 |
| Run, enable, dequeue | all of the above, plus every DNS answer of every hostname; volume is evaluated before the legacy-config check (closes G2) | `TARGET_REFUSED`; run `refused`, no scanner started |
| Scan | re-resolve and pin (existing, `worker:42-43`) | whole run `refused` |

**[Proposed]** `DISCOVERY_EXCLUDED_CIDRS` (deployment env, comma-separated IP literals or CIDRs) lists the platform's own public addresses, which the built-in block list cannot know. Setting it is a switch-on precondition, and the code enforces it. If it is unset, empty, or has any entry that is not an IP literal or CIDR, run and enable answer 409 `EXCLUSIONS_UNCONFIGURED` and a dequeued run ends `refused` with that reason, no scanner started. A bad entry is never skipped. Save applies a valid list and is not refused without one, because saving arms nothing.

**[Proposed]** Numbers (code constants; raising one is a reviewed change):

| Bound | Slice 1 |
|---|---|
| Addresses per range / per definition | 1024 / 1024 (tighter than the 4096 / 65536 ceilings, so the largest single range is a `/22`) |
| Targets per definition | 256 (existing) |
| Concurrent scans | 1 per deployment (`setGlobalConcurrency(1)`, available in BullMQ 5.61.0) and 1 range at a time |
| Queued or running runs | 1 per definition, 3 per organization |
| Manual runs | 1 per definition per 10 minutes, 12 per organization per hour |
| Schedules | 5-field cron, UTC, at most hourly, 5 approved per organization |
| Packet rate | `--max-rate 50` |
| Time | 5 minutes hard per range (deadline timer, scan process above), 15 minutes per run |
| Retries | 2 scan attempts per range per run, 1 BullMQ attempt, 0 for a refusal, no rescan on redelivery |
| Writes | at most 1024 CIs per run, serial |

**[Inferred]** Unprivileged `-sn` probes TCP 80 and 443. A 1024-address scan then sends at most about 4096 probes per attempt (about 82 s at 50 per second) and 8192 with the retry. Worst case per organization per day: about 983,000 probes from 5 hourly schedules, plus 2.4 million if 12 manual runs are requested every hour. L2 measures this against a fake network before the numbers are final, including whether `--max-rate` binds connect probes. A run that reaches its 15-minute deadline stops as `partial`, reason `RUN_DEADLINE`.

## f. Credentials

**[Observed]** A definition may be saved with a credential, but run and enable refuse it (`service:471-476`, `service:591-596`) and the scheduler excludes it (`scheduler:158`, `scheduler:455`). A non-nmap provider is refused with the same credential message (`service:474-476`).

**[Proposed]** Slice 1 keeps that, as `CREDENTIAL_RUNS_UNAVAILABLE` at admission and again at dequeue. The consumer imports no credential resolver.

**[Proposed]** Later design (D4, then D5 own-organization runs):

- Supported types start with SSH (`ssh_password`, `ssh_key`, `service:20`). SSH targets stay hostnames or literals, no CIDR (`service:33-38`). Active Directory and SNMP stay `PROVIDER_UNSUPPORTED` until each has its own reviewed design.
- The caller is the requester of a manual run, or the approver of a schedule. A credential is usable only if it belongs to the definition's organization, was created by the caller, and has a protocol allowed for the provider. A credential set is usable only if the set and every member pass; an empty set is refused.
- Foreign, missing and NULL-organization credentials get one identical refusal.
- Checked at save, run, enable, dequeue and immediately before connecting. **[Observed]** The organization-scoped attach check and execution-time resolver exist (`packages/database/src/postgres/credential-services/crud.service.ts:296`, `:308`); resolving sets is new work.
- Job data keeps the three keys of section c: no secret and no credential id. Secrets exist only in worker memory, never in the run row, logs, audit metadata or job results. Changing a credential binding clears schedule approval.
- Legacy rows move by operator, one row at a time, with rollback and a redacted receipt. **[Observed]** Migration 041 and `packages/api-server/src/scripts/migrate-legacy-discovery-definitions.ts` provide the ledger.

## g. Missed runs, retries, dead letters, health

**[Proposed]** Missed runs need a record of when schedules were expected to fire. A new append-only table `discovery_switch_history` holds `scope` (`deployment` or an organization id), `enabled` and `changed_at` (database clock). The organization switch route appends in the same transaction as the switch change. The API server appends the deployment value (execution and scheduler both on) at every start when it differs from the latest row, on or off, retries until it succeeds, and arms nothing before that. Only the API server writes it and only the API server schedules definitions: the CLI worker's `--schedulers` stops starting discovery scheduling (`packages/cli/src/commands/worker.command.ts:43-45`).

**[Proposed]** On each 60 s tick, for every approved, armed definition, the scheduler computes the cron slots after the later of `schedule_enabled_at` and 90 days ago (run retention), and keeps those that have no run row and at which both the deployment and the organization row in force were enabled. Downtime writes no row, so its slots count; slots between an off row and the next on row do not. Downtime that ends in a start with a switch off counts as missed up to that start, because nothing records when the variable changed (this over-reports). A kept slot older than 60 minutes becomes `missed` (generated `run_id`, insert, ignore on conflict; at most 24 per definition per tick, oldest first). The latest recorded slot is not a lower bound, because a later run would hide an older unrecorded one: on an hourly schedule with an outage over 11:00 and 12:00, 11:00 is recorded at 12:05, 13:00 runs, and 12:00 would never be recorded. The consumer applies the same 60-minute limit: it does not scan an occurrence more than 60 minutes after its slot, so a job waiting behind other runs cannot be both missed and executed. There is no catch-up scan. The occurrence's `scheduled_for` is the slot BullMQ records for it (**[Inferred]** `opts.prevMillis`; a test pins the mapping).

**[Proposed]** Reconciliation runs every tick against approved rows, replacing the watermark (G5). The built-in default schedules and their fallback are removed (G6); a database error leaves nothing newly armed and is retried. One scheduling process is assumed; reconciliation takes a PostgreSQL advisory lock so a second replica waits.

**[Observed]** Job routes read or disable those provider-level schedules (`jobs:604`, `jobs:766`, `jobs:837`), and `disableSchedule` throws for a provider with none (`scheduler:316-317`). **[Proposed]** With the defaults gone, `PUT /jobs/schedules/discovery/:provider` with `enabled: false` answers 200 `enabled: false` without calling it, the schedule list has no discovery entry and stats omit `enabled`.

**[Proposed]** Retries and dead letters:

| Failure | Run result |
|---|---|
| All ranges fail | `failed`, `SCAN_FAILED`; no job retry, the next slot or a new manual run tries again |
| Some ranges fail, or the run deadline is reached | `partial` |
| Target refusal | `refused`, `TARGET_REFUSED`, terminal |
| Journal or audit unavailable | stop writing; `failed`, `JOURNAL_UNAVAILABLE` |
| One CI write aborted | count `write_failed`, continue, `partial` |
| `queued` over 60 min | `failed`, `QUEUE_TIMEOUT`; the job, if it still runs, does not scan |
| `running` over 30 min | `failed`, `WORKER_LOST` (both swept by the consumer process, also with the scheduler off) |

The dead-letter record is the run row plus the BullMQ failed set (7 days, 500 jobs, `queue-config:28-31`). **[Observed]** From discovery data the DLQ keeps at most `_runId` or `_definitionId` (`packages/common/src/queues/error-handler.ts:142-150`), and such jobs cannot be retried (`packages/common/src/queues/queue-manager.ts:280-289`). A re-run goes through the API.

**[Proposed]** Health metrics on the existing registry (`packages/common/src/metrics/discovery-metrics.ts`), with no organization or target labels: `cmdb_discovery_switch_state{switch}`, `cmdb_discovery_schedules_approved`, `cmdb_discovery_schedules_armed`, `cmdb_discovery_schedule_last_sync_timestamp_seconds`, `cmdb_discovery_runs_total{trigger,status,reason}`, `cmdb_discovery_missed_runs_total`, `cmdb_discovery_oldest_queued_run_age_seconds`, `cmdb_discovery_audit_outbox_pending`, `cmdb_discovery_job_duration_seconds` (existing, `:15-21`). Alert on armed ≠ approved for 5 minutes, sync age over 3 minutes, any missed run, queued age over 15 minutes, a pending outbox row for 5 minutes.

## h. Security and reliability review notes

| Topic | Decision | Residual risk |
|---|---|---|
| Authentication | Platform-admin gate is JWT only and reloads the user. | A stolen platform-admin session can scan public addresses within section e. |
| Authorization | Own-organization definitions only; manual run and approval bound to a definition revision; any material edit refuses or cancels the run and clears the approval. Dequeue re-checks that the requester or approver is still an enabled platform admin of that organization, through an authorizer the API server injects; a process without one (the CLI worker) takes no nmap job. | A `write` user can edit a definition and so stop its run or schedule. This is the safe direction. |
| Credential scope | No credential is read in slice 1. Legacy inline credentials stay hidden: a row with unsafe config has no `revision`. | None until D4. |
| Blast radius | Ping only, 1024 addresses, one scan at a time, serial journaled writes, no deletes, no relationships, never overwrites a non-nmap CI. | Up to 1024 wrong or unwanted CIs per run; the audit chain and journal record each. |
| Abuse and IP reputation | **[Observed]** nmap is installed in the API image (`infrastructure/docker/Dockerfile.api:134`) and the worker runs in the API process, so scans leave from the API's address. Public targets only, no port scan, fixed rate, platform-admin approval, no scan without a valid excluded-address list. | Ownership of a target is not verified; an abuse complaint lands on the platform. Use a dedicated egress address before any widening. |
| DNS | Every answer checked, address pinned, re-checked at scan time; no lookup under a row lock. | A hostname in scope can later point to a third party's public address. |
| Tenant isolation | Organization in every query and CI id; per-organization switch; run list filtered; job organization must match the definition row. | Concurrency 1 and the global audit-chain lock let one organization delay another. |
| Data integrity | Journaled writes only; chained audit rows. | An address is a weak identity: a reassigned public IP continues the old CI's history. |
| Reliability | One retry layer, hard timeouts, stale-run sweep, missed-run records. | The scan shares CPU and memory with the API. Single scheduling process assumed. |
| Rollback | Order: organization switches off, scheduler off, execution off, no active run and an empty audit outbox, then image rollback. Migrations are additive. The audited-pending-operations drain rule for journal rollbacks (HAP-784) applies. An old image drains `discovery-nmap`. | Committed CIs are not removed by rollback. |

These notes are the author's review. An independent security and reliability review of this document precedes lane L1.

## i. Test plan

**[Proposed]** At most 2 Jest workers. nmap is always faked; no test sends a packet to a real target. Firing tests use the real PostgreSQL, Neo4j and Redis containers of the integration setup (`tests/setup/integration.global-setup.ts:94-106`).

| Area | Cases |
|---|---|
| Gate | Each route × anonymous, viewer, operator, non-platform admin, platform admin's API key, seeded admin, platform admin without organization, platform admin: exact status and `code`. |
| Refusal reasons | One table-driven case per row of the section b table, with the scanner and queue asserted untouched. |
| Targets | Blocked and excluded addresses; over-cap 400 at write and at run; stored over-cap refused without constructing a scanner (negative control); DNS rebinding; reported host outside scope dropped. `DISCOVERY_EXCLUDED_CIDRS` unset, empty, or with one bad entry among good ones: run and enable 409 `EXCLUSIONS_UNCONFIGURED`, a queued run `refused`, no scanner built. A resolver that never answers during run does not block a PUT of that definition. |
| Kill switches | Each switch at each check point of section d; running fake child is killed; results off writes nothing; unreadable switch is off; queued job after turn-off is `cancelled`. |
| Definition revision | Edit between read and run or enable: 409 `DEFINITION_CHANGED`, nothing enqueued or armed; no `revision`: same. Edit after run admission, before claim: `refused`, no scanner built. Edit during a scan: child killed, `cancelled`. Edit that leaves the approval columns set: not armed, not scanned. Unsafe legacy row with a planted inline secret: a `viewer`'s detail and list responses carry no `revision`, and changing only the stored secret leaves both unchanged apart from `updated_at`; run and enable, with or without `revision`: 409 `CONFIG_MIGRATION_REQUIRED`. A row made unsafe after approval or run admission: not armed, `refused`. Stored over-cap row without `revision`: `TARGET_REFUSED`. |
| Stops without audit | With no `AUDIT_CHAIN_KEY`, and with the chain lock held: disable, switch off and cancel succeed with one outbox row each, appended once after recovery; run, enable and switch on answer 503 and change nothing. |
| Scheduler firing | Server startup arms an approved definition and it fires with no manual `start()`; unapproved, edited, deleted and switched-off definitions do not; restart leaves one repeatable. |
| Missed runs | Slots during downtime with switches on are `missed` once; slots while the deployment switches or the organization switch were off are not. Hourly schedule, outage over two slots, then the next slot's run is recorded before any tick has marked the later lost slot: both lost slots still become `missed`. |
| Job rules | Exact data shape and no secret; each legacy payload is scrubbed and scans nothing; two runs in one millisecond get distinct ids; the API's id finds the job and run; redelivery does not rescan; a process without the authorizer leaves a queued nmap job waiting. |
| Scan process | Fake nmap binary: cancel and deadline kill the child; an uncaught exception during a scan still ends the process and the child; success, failure and cancel leave no timer or process listener; stderr output with exit 0 succeeds. |
| Job views | List, detail, status filter and both cancel routes for queued, running, missed and Redis-expired runs; another organization gets 404; retry is 409; disabling a retired provider schedule is 200. |
| Two tenants | B cannot run, enable, disable or list A's definition (identical 404); forged job organization is refused; one IP in both organizations gives two CIs; B's switch does not affect A. |
| Journal | Create, update, unchanged (no write), non-nmap CI untouched, no relationship; `hp1-s3-source-gates` and `hp1-s4a-graph-write-inventory` stay green. |
| Health | Missed-run, stale-run and outbox metrics; `/metrics` carries no organization or target label. |

## j. Slice plan

**[Proposed]** One lane, one PR, in order. The first slice of the ruling is L1–L4: credential-less nmap, public targets, platform admins, credential runs failing closed, **every switch off**. **No lane deploys or turns a switch on; each needs the founder's separate approval.**

| Lane | Delivers | Main files | Tests | Entry condition |
|---|---|---|---|---|
| L1 Bounds, admission, switches | Organization switch and its history rows, `DISCOVERY_EXECUTION_ENABLED`, approval columns, definition revision (none for unsafe rows), excluded-address list check, audit enum and outbox; the section b gates (run and enable still end in today's 503 once every gate passes); disable works; the UI sends `revision`; save-time target policy; 1024 cap; cron validation | `routes`, `controller`, `service`, `egress`, `scan-config`, new migration, grants files, openapi README, `doc-site/docs/api/rest/discovery.md` and `doc-site/docs/components/discovery-definitions.md` (run and enable now send `revision`), `web-ui/src/services/discovery.service.ts`, `web-ui/src/hooks/useDiscoveryDefinitions.ts` | gate, refusal, revision at admission, unsafe-row reads, stops without audit, target (write and run), two-tenant | this design reviewed |
| L2 Manual run, one path | `discovery_runs`, job shape, consumer replaces the nmap drain, nmap spawned directly with fixed arguments and bounds, journaled writes, `DISCOVERY_RESULTS_ENABLED`, revision at claim and mid-run, cancel, stale sweep, job list and detail from runs; run route opens behind switches; read-only over-cap count script | `orchestrator`, new consumer, `worker`, `service`, `jobs`, `job-scope`, `packages/api-server/src/rest/controllers/discovery.controller.ts`, grants files | job rules, job views, revision, kill switch, journal, targets at dequeue and scan, scan process | L1 merged. **[Observed]** HAP-774 S1 (`9702652e`, #131), HAP-774 R3 (`3a0c4de9`, #133) and HAP-1079 (`2c7e7133`, #135) are on `main` at the baseline |
| L3 Scheduling | Enable opens; approved rows only; reconcile per tick; default schedules removed; deployment switch history and missed runs; startup wiring | `scheduler`, `sync`, `switch`, `controller`, `service`, `jobs`, `packages/cli/src/commands/worker.command.ts` | scheduler firing, missed runs, provider-schedule disable, two-tenant | L2 merged; HAP-546 items 5, 7 and 8 read from the issue and mapped (their text is not in the repository) |
| L4 Health and operations | Metrics, alerts, env passthrough in compose with switches unset, operator runbook in `doc-site` | `discovery-metrics.ts`, `infrastructure/docker`, `deploy` docs | health | L3 merged |
| L5 Credential consumer (D4) | Section f for SSH; legacy row transfer | consumer, credential services, transfer script | two-organization fail-first | D3 installed in staging |
| L6 Own-organization credential runs (rest of D5) | Credential admission opened for L5's types | `service`, `controller`, consumer | refusal identity, job data | L2, L3, L5 merged; live over-cap definition count reported |
| L7 Activation (D6) | Staging, then production, with receipts | none (operational) | receipt | L6 merged; founder activation decision; separate approval for each deploy and switch |

Brief constraints and acceptance lines, mapped:

| Brief line | Lane | Note |
|---|---|---|
| D1 "Bound total scan address space (minimum CIDR prefix, per-definition address cap)" | L1 | **[Observed]** caps exist (`egress:115-157`); L1 tightens them. |
| D1 "cap scanNetworks concurrency" | L2 | **[Observed]** 4 (`worker:11`); L2 uses 1. |
| D1 "bound retries per range" | L2 | 2 per run, one retry layer. |
| D1 entry "milestone promoted" (HAP-1079) | L2 entry | |
| D1 acceptance "a definition with a range larger than the cap is 400 at write and at run; a stored over-cap definition is refused at run without scanning (negative control)" | L1 (write, run), L2 (dequeue) | **[Observed]** the route already answers 400 for an over-cap write (`routes:50-59`). |
| D2 "Choose the single production scheduler" | done | **[Observed]** `DiscoveryScheduler` with `SchedulerSyncService` (`switch:7-9`). |
| D2 "arm it with a mounted test" | L3 | **[Observed]** the startup test replaces both with recorders (`packages/api-server/src/__tests__/discovery-scheduling-startup.test.ts:24-29`). |
| D2 "one job-data shape, return the enqueued BullMQ id, collision-free ids" | L2 | Random ids exist (`service:484-486`). |
| D2 "remaining pre-existing items 5, 7, 8 on HAP-546" | L3 | |
| D2 entry "D1 merged" | L2 after L1 | |
| D2 acceptance "a definition with a schedule fires in a mounted test without manual start()" | L3 | |
| D2 acceptance "two runs in the same millisecond get distinct ids; the id returned by the API finds the job" | L2 | |
| D4 "supported types, legacy config shape map, credential_id authorization, operator per-row transfer with rollback and redacted receipt; two-org fail-first tests" (HAP-774) | L5 | |
| D4 entry "D3 installed in staging" | L5 entry | D3 (database roles, founder-stored passwords) is not part of this plan. |
| D4/D5 acceptance "tenant B cannot run, read or attach tenant A's credential (identical refusal for foreign, missing, NULL)" | L5, L6 | |
| D4/D5 acceptance "queue job data contains no secret (asserted)" | L2, L5, L6 | |
| D5 "Non-API writers (discovery, ETL) go through the journal" | L2 | ETL: see section c. |
| D5 "DISCOVERY_RESULTS_ENABLED added, default off" | L2 | |
| D5 "own-org credential runs restored, foreign/missing/NULL refused identically, no credential in job data" (HAP-444) | L6 | |
| D5 entry "D1, D2, D4 merged (operator binding); live over-cap definition count reported" | L6 entry | Ruling: the credential-less journaled writes in L2 do not wait for D4. The count is also a switch-on precondition. |
| Binding: HAP-444 "starts only after HAP-774 S1, R3 and HAP-1079"; bound retries per range; live over-cap count before enabling runs | L2, L7 | The three prerequisites are met at the baseline (commits in the L2 row). |
| D6 "Activation for the internal tenant: staging, then production, with an activation receipt stating implemented / deployed / activated / outcome separately" | L7 | |
| D6 entry "D5 merged; founder activation decision (Q2)" | L7 entry | |
| D6 acceptance "the receipt shows the scheduled run, its CIs written through the journal, and the flag state; a stop switch returns discovery to off within one interval" | L7 | Organization switch acts within 5 s on a running scan, 60 s on schedules. |

## k. Founder approvals remaining

1. Every deploy, staging and production.
2. Every switch-on: each of the three deployment switches and each organization switch. The brief's Q2 allows "operator under a standing approval after the staging receipt"; the ruling is stricter, so each activation is the founder's.
3. Whether a credential-less activation (after L4) may happen before D5 is complete. Default: no, D6's entry "D5 merged" stands.
4. Widening beyond platform admins (section b).
