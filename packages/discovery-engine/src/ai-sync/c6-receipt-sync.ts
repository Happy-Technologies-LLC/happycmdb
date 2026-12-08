// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1448 (AAI S5): one organization's sync of HIVE C6 receipts into the read-only ai_receipt_index, with that
 * organization's own `hive-c6` bearer principal. The run itself (watermark, overlap, insert-if-absent) is
 * c6-receipt-run.ts; this file resolves the principal and fans the organizations out.
 */
import { logger } from '@cmdb/common';
import { AIReceiptIndex, AISyncCursors, UnifiedCredentialService } from '@cmdb/database';
import type { Queue } from 'bullmq';
import type { Pool } from 'pg';

import { runC6ReceiptSync, type C6SyncResult } from './c6-receipt-run';

export const AI_SYNC_C6_QUEUE = 'ai-sync-c6-receipts';
export const C6_FANOUT_JOB = 'c6-receipts-fanout';
export const C6_TENANT_JOB = 'c6-receipts';
const STREAM = 'c6_receipts';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The fan-out: one tenant job per organization holding a hive-c6 principal. Job data is the organization id only. */
export async function enqueueC6ReceiptSyncs(queue: Pick<Queue, 'add'>,
  credentials: Pick<UnifiedCredentialService, 'listHiveC6PrincipalOrganizations'>): Promise<number> {
  const organizations = await credentials.listHiveC6PrincipalOrganizations();
  for (const organizationId of organizations) {
    await queue.add(C6_TENANT_JOB, { organizationId },
      { jobId: `${C6_TENANT_JOB}-${organizationId}`, removeOnComplete: true, removeOnFail: true });
  }
  return organizations.length;
}

export async function syncC6Receipts(organizationId: string, deps: { pool: Pool; baseUrl: string }): Promise<C6SyncResult> {
  if (!UUID.test(organizationId)) {
    throw new Error('syncC6Receipts: invalid organization id');
  }
  const principal = await new UnifiedCredentialService(deps.pool).resolveHiveC6Principal(organizationId);
  if ('code' in principal) {
    await new AISyncCursors(deps.pool).recordError(organizationId, STREAM, principal.code);
    logger.warn('[C6ReceiptSync] not synced', { organizationId, last_error_code: principal.code });
    return { success: false, inserted: 0, seen: 0 };
  }
  const stores = { receipts: new AIReceiptIndex(deps.pool), cursors: new AISyncCursors(deps.pool) };
  const result = await runC6ReceiptSync(stores, organizationId, principal.token, deps.baseUrl);
  if (result.success) {
    logger.info('[C6ReceiptSync] synced', { organizationId, inserted: result.inserted, seen: result.seen });
  } else {
    logger.warn('[C6ReceiptSync] not synced', { organizationId, last_error_code: result.code, inserted: result.inserted, seen: result.seen });
  }
  return result;
}
