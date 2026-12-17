// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1354 (AAI S3a): one organization's sync of the Hive Cell C8 cell inventory read into `cell` CIs, written only
 * through AISyncWriter with that organization's own hivecell-c8 principal. One run is one sync window: the served cell is
 * upserted as `live`, and every other held cell is retired (kept, never deleted; live again if a later read serves it).
 * A failed read is no information: nothing is written or retired and the cursor stays. `last_seen` is not stored, so a
 * heartbeat alone never rewrites or audits a CI; the as-of stamp (`c8_as_of`) is exempt from the writer's unchanged check.
 */
import { logger } from '@cmdb/common';
import { AISyncCursors, AISyncWriter, UnifiedCredentialService, type Neo4jClient } from '@cmdb/database';
import type { Queue } from 'bullmq';
import type { Pool } from 'pg';

import { C8Client, C8Error } from './c8-client';

export const AI_SYNC_C8_QUEUE = 'ai-sync-c8-cells';
export const C8_FANOUT_JOB = 'c8-cells-fanout';
export const C8_TENANT_JOB = 'c8-cells';
const STREAM = 'c8_cells';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface C8SyncResult {
  success: boolean;
  created: number;
  updated: number;
  unchanged: number;
  retired: number;
}

/** The fan-out: one tenant job per organization holding a hivecell-c8 principal. Job data is the organization id only. */
export async function enqueueC8CellSyncs(queue: Pick<Queue, 'add'>,
  credentials: Pick<UnifiedCredentialService, 'listHiveCellC8PrincipalOrganizations'>): Promise<number> {
  const organizations = await credentials.listHiveCellC8PrincipalOrganizations();
  for (const organizationId of organizations) {
    await queue.add(C8_TENANT_JOB, { organizationId },
      { jobId: `${C8_TENANT_JOB}-${organizationId}`, removeOnComplete: true, removeOnFail: true });
  }
  return organizations.length;
}

export async function syncC8Cells(organizationId: string, deps: { neo4j: Neo4jClient; pool: Pool; baseUrl: string }):
  Promise<C8SyncResult> {
  if (!UUID.test(organizationId)) {
    throw new Error('syncC8Cells: invalid organization id');
  }
  const cursors = new AISyncCursors(deps.pool);
  const result: C8SyncResult = { success: false, created: 0, updated: 0, unchanged: 0, retired: 0 };
  const principal = await new UnifiedCredentialService(deps.pool).resolveHiveCellC8Principal(organizationId);
  if ('code' in principal) {
    await cursors.recordError(organizationId, STREAM, principal.code);
    logger.warn('[C8CellSync] not synced', { organizationId, last_error_code: principal.code });
    return result;
  }
  const writer = new AISyncWriter(deps.neo4j);
  let asOf: string;
  try {
    const cell = await new C8Client(deps.baseUrl, principal.token).getCell();
    asOf = new Date().toISOString(); // C8 carries no as_of: the read time, taken after the response arrived
    const { action } = await writer.upsert(organizationId, STREAM, {
      class: 'cell', name: cell.name, lifecycle: 'live',
      attributes: {
        cell_id: cell.cell_id, endpoint: cell.endpoint, parent_cell_id: cell.parent_cell_id,
        enforcement_version: cell.enforcement_version, sandbox_image_digest: cell.sandbox_image_digest,
        cell_binary_version: cell.cell_binary_version, cell_status: cell.status, c8_as_of: asOf,
      },
    });
    result[action]++;
    // A held cell this read does not serve is gone from the inventory for this window: retired, never deleted.
    for (const key of await writer.heldKeys(organizationId, 'cell')) {
      if (key === cell.cell_id) {
        continue;
      }
      if (await writer.retire(organizationId, STREAM, 'cell', key, asOf) === 'retired') {
        result.retired++;
      }
    }
  } catch (error) {
    if (!(error instanceof C8Error)) {
      throw error;
    }
    await cursors.recordError(organizationId, STREAM, error.code);
    logger.warn('[C8CellSync] not synced', { organizationId, last_error_code: error.code, ...result });
    return result;
  }
  await cursors.advance(organizationId, STREAM, asOf, new Date(asOf), null);
  result.success = true;
  logger.info('[C8CellSync] synced', { organizationId, c8_as_of: asOf, ...result });
  return result;
}
