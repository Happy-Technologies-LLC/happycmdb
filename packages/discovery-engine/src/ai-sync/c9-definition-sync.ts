// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1447 (AAI S4): one organization's binding of agent releases to business services from HappyHive's active delivery
 * definitions (Suite Contracts v2 C9), read with that organization's own happyhive-c9 principal, one request per live
 * service. A service's `provides` mappings to this organization's `agent-release` CIs follow its active version: the
 * release it names is mapped, any other is removed; a release with no CI yet maps nothing and is retried next run.
 * `provides` mappings to other CI types and every other mapping type are not the sync's. No service or CI is created.
 * One transaction per service, each mapping change with its own BUSINESS_SERVICE audit row. A failed read stops the run.
 */
import { logger, type AuditChange } from '@cmdb/common';
import {
  ADMISSION_LOCK_KEY, AISyncCursors, AISyncWriter, appendAuditEntry, UnifiedCredentialService, type Neo4jClient,
} from '@cmdb/database';
import type { Queue } from 'bullmq';
import type { Pool, PoolClient } from 'pg';

import { C9Client, C9Error, type C9Definition } from './c9-client';

export const AI_SYNC_C9_QUEUE = 'ai-sync-c9-definitions';
export const C9_FANOUT_JOB = 'c9-definitions-fanout';
export const C9_TENANT_JOB = 'c9-definitions';
const STREAM = 'c9_definitions';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A skip that does not stop the run; the first one of a finished run is stored as its `last_error_code`. */
type C9SkipCode = 'service_not_found' | 'c9_release_ci_missing';

export interface C9SyncResult {
  success: boolean;
  services: number;
  added: number;
  removed: number;
}

interface SyncDeps {
  neo4j: Neo4jClient;
  pool: Pool;
  baseUrl: string;
}

/** The fan-out: one tenant job per organization holding a happyhive-c9 principal. Job data is the organization id only. */
export async function enqueueC9DefinitionSyncs(queue: Pick<Queue, 'add'>,
  credentials: Pick<UnifiedCredentialService, 'listHappyHiveC9PrincipalOrganizations'>): Promise<number> {
  const organizations = await credentials.listHappyHiveC9PrincipalOrganizations();
  for (const organizationId of organizations) {
    await queue.add(C9_TENANT_JOB, { organizationId },
      { jobId: `${C9_TENANT_JOB}-${organizationId}`, removeOnComplete: true, removeOnFail: true });
  }
  return organizations.length;
}

/**
 * Bring one service's release mappings to its definition, in one transaction: the organization's admission lock (shared),
 * the service row FOR UPDATE, then the deletes, the insert and one audit row for each row they actually changed.
 */
async function bindService(deps: SyncDeps, organizationId: string, serviceId: string, definition: C9Definition):
  Promise<{ added: number; removed: number; skipped: C9SkipCode | null }> {
  const client: PoolClient = await deps.pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    // Journaled CI writes of the organization wait on the admission lock held here, so no wait below is unbounded.
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(`SELECT pg_advisory_xact_lock_shared(${ADMISSION_LOCK_KEY})`, [organizationId]);
    const service = (await client.query<{ version: number }>(
      'SELECT version FROM dim_business_services WHERE service_id = $1 AND organization_id = $2 FOR UPDATE',
      [serviceId, organizationId])).rows[0];
    let added: string[] = [];
    let removed: string[] = [];
    let skipped: C9SkipCode | null = null;
    if (service === undefined) {
      skipped = 'service_not_found';
    } else {
      const digest = definition.release_digest;
      const desired = digest === null ? null
        : await new AISyncWriter(deps.neo4j).findCiId(organizationId, 'agent-release', digest);
      if (digest !== null && desired === null) {
        skipped = 'c9_release_ci_missing';
      }
      const mapped = (await client.query<{ ci_id: string }>(
        `SELECT ci_id FROM ci_business_service_mappings WHERE service_id = $1 AND mapping_type = 'provides' ORDER BY ci_id`,
        [serviceId])).rows.map(row => row.ci_id);
      const stale: string[] = [];
      for (const ciId of mapped) {
        if (ciId !== desired && (await deps.neo4j.getCIProperties(ciId, organizationId))?.['type'] === 'agent-release') {
          stale.push(ciId);
        }
      }
      if (stale.length > 0) {
        removed = (await client.query<{ ci_id: string }>(
          `DELETE FROM ci_business_service_mappings
           WHERE service_id = $1 AND mapping_type = 'provides' AND ci_id = ANY($2::text[]) RETURNING ci_id`,
          [serviceId, stale])).rows.map(row => row.ci_id);
      }
      if (desired !== null && !mapped.includes(desired)) {
        // A CI with an unfinished or failed journaled write is not yet a CI to reference.
        const gap = await client.query(
          `SELECT 1 FROM ci_reconciliation_operations
           WHERE organization_id = $1 AND ci_id = $2 AND state IN ('pending','failed') LIMIT 1`,
          [organizationId, desired]);
        if (gap.rows.length > 0) {
          skipped = 'c9_release_ci_missing';
        } else {
          added = (await client.query<{ ci_id: string }>(
            `INSERT INTO ci_business_service_mappings (ci_id, service_id, mapping_type, confidence_score)
             VALUES ($1, $2, 'provides', 1.0) ON CONFLICT (ci_id, service_id, mapping_type) DO NOTHING RETURNING ci_id`,
            [desired, serviceId])).rows.map(row => row.ci_id);
        }
      }
      const changes = [
        ...removed.map((ciId): AuditChange => ({ field: 'ci_mapping', old_value: ciId, new_value: null })),
        ...added.map((ciId): AuditChange => ({ field: 'ci_mapping', old_value: null, new_value: ciId })),
      ];
      for (const change of changes) {
        await appendAuditEntry(client, {
          entity_type: 'BUSINESS_SERVICE', entity_id: serviceId, action: 'UPDATE', actor: `sync:${STREAM}`, actor_type: 'system',
          changes: [change],
          metadata: { operation: 'update', version: service.version, stream: STREAM, definition_id: definition.definition_id },
        }, organizationId);
      }
    }
    await client.query('COMMIT');
    return { added: added.length, removed: removed.length, skipped };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      broken = rollbackError instanceof Error ? rollbackError : new Error('rollback failed');
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

export async function syncC9Definitions(organizationId: string, deps: SyncDeps): Promise<C9SyncResult> {
  if (!UUID.test(organizationId)) {
    throw new Error('syncC9Definitions: invalid organization id');
  }
  const cursors = new AISyncCursors(deps.pool);
  const result: C9SyncResult = { success: false, services: 0, added: 0, removed: 0 };
  const principal = await new UnifiedCredentialService(deps.pool).resolveHappyHiveC9Principal(organizationId);
  if ('code' in principal) {
    await cursors.recordError(organizationId, STREAM, principal.code);
    logger.warn('[C9DefinitionSync] not synced', { organizationId, last_error_code: principal.code });
    return result;
  }
  const source = new C9Client(deps.baseUrl, principal.token);
  const asOf = new Date().toISOString();
  let firstSkip: C9SkipCode | null = null;
  try {
    const { rows } = await deps.pool.query(
      `SELECT service_id FROM dim_business_services WHERE organization_id = $1 AND lifecycle = 'live' ORDER BY service_id`,
      [organizationId]);
    for (const { service_id: serviceId } of rows as Array<{ service_id: string }>) {
      const definition = await source.getDefinition(serviceId);
      result.services++;
      if (definition === null) {
        continue;
      }
      if (definition.service_id !== serviceId) {
        const own = await deps.pool.query('SELECT 1 FROM dim_business_services WHERE service_id = $1 AND organization_id = $2',
          [definition.service_id, organizationId]);
        // Another service of this organization answering for this one is a broken read, not an unknown service.
        if (own.rows.length > 0) {
          throw new C9Error('c9_invalid_response');
        }
        firstSkip ??= 'service_not_found';
        continue;
      }
      const bound = await bindService(deps, organizationId, serviceId, definition);
      result.added += bound.added;
      result.removed += bound.removed;
      firstSkip ??= bound.skipped;
    }
  } catch (error) {
    if (!(error instanceof C9Error)) {
      throw error;
    }
    await cursors.recordError(organizationId, STREAM, error.code);
    logger.warn('[C9DefinitionSync] not synced', { organizationId, last_error_code: error.code, ...result });
    return result;
  }
  await cursors.advance(organizationId, STREAM, asOf, new Date(asOf), firstSkip);
  result.success = true;
  logger.info('[C9DefinitionSync] synced', { organizationId, last_error_code: firstSkip, ...result });
  return result;
}
