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

import { runC6ReceiptSync } from './c6-receipt-run';

export const AI_SYNC_C6_QUEUE = 'ai-sync-c6-receipts';
export const C6_FANOUT_JOB = 'c6-receipts-fanout';
export const C6_TENANT_JOB = 'c6-receipts';
const STREAM = 'c6_receipts';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How long a worker statement waits on another transaction's row lock (the receipt rebuild holds its locks for a whole rebuild). */
const LOCK_TIMEOUT_SQL = "SET LOCAL lock_timeout = '5s'";

/**
 * Each statement on its own connection and transaction, with a lock timeout: a sync of an organization whose rows a
 * rebuild holds locked fails fast (the next tick retries, the sync is idempotent) instead of holding a worker slot.
 */
function withLockTimeout(pool: Pool): { query<R = unknown>(text: string, params?: unknown[]): Promise<{ rows: R[] }> } {
  return {
    async query<R = unknown>(text: string, params: unknown[] = []): Promise<{ rows: R[] }> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(LOCK_TIMEOUT_SQL);
        const { rows } = await client.query(text, params);
        await client.query('COMMIT');
        return { rows: rows as R[] };
      } catch (error) {
        await client.query('ROLLBACK').catch((): void => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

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

/** The tenant job's result: counts only (the failure's or progress code is logged, never returned). */
export interface C6SyncCounts {
  success: boolean;
  inserted: number;
  seen: number;
}

export async function syncC6Receipts(organizationId: string, deps: { pool: Pool; baseUrl: string }): Promise<C6SyncCounts> {
  if (!UUID.test(organizationId)) {
    throw new Error('syncC6Receipts: invalid organization id');
  }
  const principal = await new UnifiedCredentialService(deps.pool).resolveHiveC6Principal(organizationId);
  const locked = withLockTimeout(deps.pool);
  if ('code' in principal) {
    await new AISyncCursors(locked).recordError(organizationId, STREAM, principal.code);
    logger.warn('[C6ReceiptSync] not synced', { organizationId, last_error_code: principal.code });
    return { success: false, inserted: 0, seen: 0 };
  }
  const stores = { receipts: new AIReceiptIndex(locked), cursors: new AISyncCursors(locked) };
  const { success, inserted, seen, code } = await runC6ReceiptSync(stores, organizationId, principal.token, deps.baseUrl);
  if (success) {
    logger.info('[C6ReceiptSync] synced', { organizationId, inserted, seen, ...(code === undefined ? {} : { code }) });
  } else {
    logger.warn('[C6ReceiptSync] not synced', { organizationId, last_error_code: code, inserted, seen });
  }
  return { success, inserted, seen };
}
