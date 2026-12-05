# ADR: per-org BullMQ job index (HAP-551): architecture review

- Status: **proposed**. Date: 2026-12-05. Base: `origin/main` cd79d7d1. Review only: no code, flag or config.
- Labels: **Observed** = read at the base commit or measured here. **Inferred** = reasoned, not verified.
- Out of scope and untouched (reserved for Nick): any live Redis touch (INFO, CONFIG, census, backfill, purge); a staging or production flag flip; an eviction-policy or topology change; `redis_data` volume handling; whether tenant-attributed job metadata is persisted or visible (data model and privacy).
- Separate documentation fix, not done here: `README.md:38` and `packages/api-server/src/openapi/README.md:271` describe tenant-scoped job lists, but every job route is platform-admin only (`packages/api-server/src/rest/routes/jobs.routes.ts:57-59`).

## 1. Consumer, SLA, attribution

**Consumer (Observed).** The only reader is a verified platform administrator: `router.use(authMiddleware.requirePlatformAdmin())` guards every job route (`jobs.routes.ts:59`). No organization-facing job list exists. No latency or freshness target for job lists appears in the jobs controller or routes (Inferred: those two files only). The cost today is bounded by HAP-550a: `MAX_JOB_PAGE_SIZE = 100` and `MAX_JOB_START = 10_000` (`packages/api-server/src/rest/controllers/jobs.controller.ts:34-35`), deep starts answered `Deep job pages unavailable` (`jobs.controller.ts:98`, `jobs.controller.ts:405`). Retained history is also small: completed jobs keep 100 and failed 500 (`packages/common/src/queues/queue-config.ts:23-24`), discovery queues add 24 h and 7 d age limits (`queue-config.ts:29-30`), and the ETL and cost queues set similar counts (`packages/etl-processor/src/jobs/sync-cis-to-datamart.job.ts:460-461`). Only backlogs can reach the cap (Inferred).

**Attribution is the hard part, not pagination (Observed).**
- Dead-letter rewrite: on exhausted attempts, `updateData` replaces the payload with `_runId` or `_definitionId` when a UUID, else `{ _legacy: true }` (`packages/common/src/queues/error-handler.ts:140-149`). Non-discovery queues always become `_legacy` (`error-handler.ts:148`).
- No producer writes `_runId` or `_definitionId`: the only references are the rewrite above and the reader `packages/api-server/src/rest/controllers/job-scope.ts:27-31`. Every dead-lettered job is therefore unattributable from its payload today, and the failed set is where administrators look.
- Producers that know an organization: the definition run (`packages/api-server/src/services/discovery-definition.service.ts:458-466`), the manual discovery trigger (`packages/discovery-engine/src/schedulers/discovery-scheduler.ts:229-238`), the C4 per-tenant fan-out (`packages/discovery-engine/src/ai-sync/c4-release-sync.ts:37`).
- Producers with no organization: repeat discovery (`discovery-scheduler.ts:185-193`), cost-sync (`packages/discovery-engine/src/schedulers/cost-sync-scheduler.ts:81`, `packages/tbm-cost-engine/src/integrations/cost-sync.service.ts:161`), v3-etl (`packages/etl-processor/src/schedulers/v3-etl-scheduler.ts:84`, `:184`), the C4 fan-out parent (`packages/discovery-engine/src/schedulers/ai-sync-scheduler.ts:19`).
- Correction to the brief: `packages/api-server/src/rest/controllers/tbm.controller.ts` enqueues nothing; the tbm producer is `CostSyncService` in `tbm-cost-engine`, with no api-server caller (Observed by grep).

**Rule (proposed).** Attribute only at enqueue time, from the verified organization the producer holds; never infer from a payload after the rewrite. Repeat, scheduler and cost/ETL jobs are `system`; pre-index and rewritten jobs are `legacy`. Neither is ever shown as an organization's.

**Source of truth.** A Postgres run record (HP1-S5, a Linear story named in the issue; its design is not reviewed here) survives retention and the rewrite and can carry the verified actor in the same store as the run. A Redis index written at enqueue cannot outlive retention (section 2) and still misses the producers above. HP1-S5 also owns credential-backed runs (`discovery-definition.service.ts:432`), so it is already on the roadmap for the same producers.

## 2. Consistency

- **Authoritative or best-effort: best-effort only.** `queue.add` is one BullMQ Lua call; an index write is a second command, so a crash between them leaves a job with no entry (or, in the other order, an entry with no job).
- **Retention emits no event.** `moveToFinished` prunes by age and count (`node_modules/bullmq/dist/esm/commands/moveToFinished-14.lua:178`, `:182`) and publishes nothing for the pruned jobs; the only `removed` event comes from explicit removal (`node_modules/bullmq/dist/esm/commands/includes/removeJobWithChildren.lua:91`), and `clean` emits a count, not ids (`node_modules/bullmq/dist/esm/commands/cleanJobsInSet-3.lua:57`). An event-driven index cannot learn that a retained job vanished (installed bullmq 5.61.0, `package-lock.json:10483`).
- **Two managers plus direct queues (Observed).** `EnhancedQueueManager` is `packages/common/src/queues/queue-manager.ts:41` (obtained through `getQueueManager`, `:420`; used by the jobs controller and the discovery and ETL schedulers). `QueueManager` is `packages/database/src/bullmq/queue-manager.ts:16` (used by `discovery-definition.service.ts:5`, the orchestrator and `discovery.controller.ts:5`). Producers bypass both with `new Queue`: `cost-sync-scheduler.ts:45`, `v3-etl-scheduler.ts:45`, `cost-sync.service.ts:59`, `packages/discovery-engine/src/workers/ai-sync.worker.ts:33`. A hook in either manager misses them.
- **The listing API cannot see those queues anyway.** `getQueue` throws `Unknown queue` for any name outside `QUEUE_CONFIGS` (`packages/common/src/queues/queue-manager.ts:65`); `QUEUE_CONFIGS` lists 12 queues (`queue-config.ts:64`), not `cost-sync*`, `etl-cis` or `ai-sync`.
- **Reconciliation, if built:** a periodic sweep per known queue that reads the BullMQ state structures and diffs them against the index, cost bounded by retention. It repairs missing entries but cannot recover attribution lost before the entry was written.

## 3. Redis facts

- **Eviction (Observed).** `allkeys-lru` is declared in `infrastructure/docker/docker-compose.yml:167`, `infrastructure/kubernetes/statefulsets/redis-statefulset.yaml:115`, `infrastructure/docker/docker-compose.test.yml:71` and `tests/e2e/docker-compose.e2e.yml:70`. The installed BullMQ warns that the policy "should be `noeviction`" (`node_modules/bullmq/dist/esm/classes/redis-connection.js:257-258`). Under memory pressure LRU may drop job hashes, and an index would add a second evictable structure (Inferred). Changing the policy is reserved.
- **Topology (Observed from manifests; live state not read).** The k8s statefulset is cluster mode: `--cluster-enabled` (`redis-statefulset.yaml:102`), 6 replicas (`:27`). The shipped clients are standalone: `new IORedis({ host, port })` (`packages/common/src/queues/queue-manager.ts:30`, `packages/database/src/bullmq/queue-manager.ts:10-11`), no `Cluster` client and no `prefix` anywhere in either manager. The api-server deployment passes `REDIS_CLUSTER_NODES` (`infrastructure/kubernetes/deployments/api-server-deployment.yaml:81`) but no source reads it, and sets no `REDIS_HOST`. The ruling's "k8s cluster mode" is confirmed server-side and corrected client-side: the code cannot use that cluster as shipped. Staging is standalone: `deploy-staging.sh:256` builds from `docker-compose.yml`, whose Redis has no cluster flag, and `:343` pings `cmdb-redis`.
- **Is a backfill needed? No.** Retention (section 1) flushes pre-index discovery jobs within 7 days of a write-only soak, and the attribution a backfill would need was erased from every failed job by the rewrite. If an operator still wants one: enumerate the BullMQ state structures (`wait`, `active`, `delayed`, `prioritized`, `completed`, `failed`, `paused`) for the queue names in `QUEUE_NAMES` (`queue-config.ts:175`) plus the direct-`Queue` names above, never a keyspace `SCAN`, with `(queue, state, last score, last job id)` stored in a Postgres cursor table. Running it is reserved.

## 4. Read and rollout (if built)

- **Read:** `GET` with a `state` filter; the index returns at most 500 candidates per request (scan budget), state is resolved per candidate, the page ends at 100 matches or when the budget is spent, and the response carries `hasMore` plus a cursor.
- **Cursor:** reuse `packages/api-server/src/services/c1-list-cursor.ts`: its `ListPosition { ts, id }` (`c1-list-cursor.ts:18`) is a keyset over `(enqueuedAt, jobId)`, HMAC-bound to the tenant with a one-hour TTL (`:15`, `:27`, `:35`). No new cursor format.
- **Flag:** `off | write-only | read`, not one boolean: `write-only` lets the index soak and be checked without serving it, `read` serves it. Rollback is a step back (`read` to `write-only` to `off`); deletion rollback drops the index-owned keys only and never touches BullMQ's own structures.

## 5. Benchmark

### Pre-registered kill criterion

<!-- criterion:start -->
**Kill criterion (committed before any measurement; not to be edited afterwards).** Harness: one throwaway local Redis (loopback, ephemeral port, `noeviction`, persistence off, started and removed by a scratch script) and BullMQ 5.61.0. Fixture: per state under test (`waiting`; `completed` with retention disabled), one queue of 20,000 jobs whose data carries an organization id; the decisive organization holds exactly 2% (400 jobs); three context organizations hold 0.5% (100), 10% (2,000) and 50% (10,000) and the remaining 37.5% is spread over 90 organizations. Compared reads, each returning the first page of 100 jobs of the decisive organization: (A) the shipped capped read at the HAP-550a bounds, `getJobs(state, start, start + 100)` unfiltered, at start 0 and at start 10,000; (B) the same capped read repeated in pages of 100 from start 0 up to the 10,000 cap (at most 10,101 positions) until 100 decisive-organization jobs are found, which is the per-organization page without an index; (C) the index read: a per-organization sorted set scored by enqueue time, a scan budget of 500 entries, state resolved per candidate. Sample size: 300 timed reads per read and state after 50 discarded warm-ups; the statistic is the 95th percentile (p95) of wall-clock latency. Write cost: 2,000 `queue.add` calls without and 2,000 with a follow-up `ZADD`, interleaved. Memory: `MEMORY USAGE` of the whole index divided by indexed jobs, against the mean `MEMORY USAGE` of 1,000 sampled job hashes. **The index is killed (the verdict cannot be `build`) if any of these holds:** K1, p95 of (B) is below 100 ms in either state (the capped scan already serves a per-organization page in interactive time); K2, p95 of (C) is not at least 5 times lower than p95 of (B) in either state; K3, p95 of add-plus-`ZADD` minus p95 of add alone exceeds 2 ms; K4, index bytes per job exceed 25% of a job hash's bytes; K5, any cell above could not be measured. Surviving every test only keeps `build` eligible: the verdict still needs a named consumer (section 1). Reads (A) and the 0.5%, 10% and 50% organizations are reported for context and are not part of the test.
<!-- criterion:end -->

### Results (Observed, measured 2026-12-05)

Redis 7.2.5 (built from source under the lane's scratch directory, loopback, ephemeral port, persistence off, removed afterwards), Node v22.23.2, BullMQ 5.61.0; `JOBS=20000 SAMPLES=300 WARMUP=50 WRITES=2000 node bench.mjs` (scratch script, not committed). No other Redis was contacted.

| p95 ms, n = 300 | waiting | completed |
|---|---|---|
| (A) shipped read, start 0 / start 10,000 | 2.70 / 2.64 | 3.29 / 3.20 |
| (B) 2% organization, no index | 114.24 | 119.57 |
| (C) 2% organization, index | 16.71 | 4.43 |
| B / C | 6.8x | 27.0x |

Context (B vs C p95): 0.5% organization (B fills only 50 of 100 under the cap) 240.94 vs 51.91 waiting, 277.45 vs 5.09 completed; 10%: 14.99 vs 6.03, 14.13 vs 4.99; 50%: 3.00 vs 6.84 (index slower), 17.70 vs 5.13. Commands per 2% read (waiting): B 4,935, C 801. Write: add p95 0.18 ms, add plus `ZADD` 0.21 ms (+0.03 ms; p50 +0.05 ms). Memory: 76.5 bytes of index per job against a 266.3-byte job hash (28.7%) in `waiting`; 78.2 against 344.7 (22.7%) in `completed`.

**Criterion outcome:** K1 not met (B 114.24 and 119.57 ms, both at least 100). K2 not met (6.8x and 27.0x). K3 not met (+0.03 ms). **K4 met in `waiting` (28.7% > 25%).** K5 not met (every cell measured). The index is killed by K4 alone, and narrowly. Caveats (Inferred): short numeric job ids and about 100-byte payloads shrink index entries and hashes alike, so K4 is fixture-sensitive in either direction; the fixture favors the index (every candidate matches the state); B makes about 100 sequential round trips, so a networked Redis widens its gap; `waiting` state resolution uses `getJobState`, hence C is slower there.

## Verdict

**Verdict: close**

Strongest reason: no consumer exists. The only reader is a platform administrator (`jobs.routes.ts:59`), the HAP-550a read costs 2.6 to 3.3 ms p95 at the caps, and the one thing the index adds, a per-organization page, costs an administrator 114 to 120 ms unindexed. A measured index win does not create a consumer, and attribution, the real gap, cannot come from Redis: the dead-letter rewrite erases it (`error-handler.ts:140-149`) and retention removes jobs silently (section 2). If an organization-facing job list is ever wanted, its source is the Postgres run record (HP1-S5), not this index; that product decision is reserved for Nick.
