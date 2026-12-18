// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1448 (AAI S5): the C6 receipt index sync queue. The fan-out job (data `{}`, every 15 minutes) enqueues one tenant job
 * per organization holding a hive-c6 principal; a tenant job's data is exactly `{organizationId}` and its result is counts
 * only. The token is resolved inside syncC6Receipts and never reaches job data, a result or a log line.
 */
import { CodedJobError, codedProcessor, jobErrorCode, logger } from '@cmdb/common';
import { getPostgresClient, getRedisClient, getUnifiedCredentialService } from '@cmdb/database';
import { Queue, Worker, type Job } from 'bullmq';

import { c6Origin } from '../ai-sync/c6-client';
import { AI_SYNC_C6_QUEUE, C6_FANOUT_JOB, C6_TENANT_JOB, enqueueC6ReceiptSyncs, syncC6Receipts } from '../ai-sync/c6-receipt-sync';

/** Every 15 minutes (the sync resumes from its watermark, so a missed run costs only latency). */
export const C6_SYNC_CRON = '*/15 * * * *';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const C6_RESULT_SHAPES = [
  { enqueued: 'count' },
  { success: 'flag', inserted: 'count', seen: 'count' },
] as const;

/** The job handler: the fan-out enqueues the tenant jobs; a tenant job (data exactly `{organizationId}`) syncs that organization. */
export function createC6Handler(queue: Pick<Queue, 'add'>, baseUrl: string) {
  return async (job: Job) => {
    const data = job.data as Record<string, unknown> | null;
    const keys = data !== null && typeof data === 'object' ? Object.keys(data) : null;
    if (job.name === C6_FANOUT_JOB && keys?.length === 0) {
      return { enqueued: await enqueueC6ReceiptSyncs(queue, getUnifiedCredentialService(getPostgresClient().pool)) };
    }
    const organizationId = data?.['organizationId'];
    if (job.name !== C6_TENANT_JOB || keys?.length !== 1 || typeof organizationId !== 'string' || !UUID.test(organizationId)) {
      throw new CodedJobError('ERR_VALIDATION');
    }
    return syncC6Receipts(organizationId, { pool: getPostgresClient().pool, baseUrl });
  };
}

/**
 * Starts the scheduler and worker for the C6 named by `configuredUrl` (server configuration, never tenant data). Returns
 * null, starting nothing, when it is unset or not an http(s) URL without userinfo.
 */
export async function startAISyncC6(configuredUrl: string | undefined): Promise<{ close(): Promise<void> } | null> {
  const baseUrl = c6Origin(configuredUrl);
  if (baseUrl === null) {
    logger.info('C6 receipt sync disabled (HIVE_C6_URL is not an http(s) URL)');
    return null;
  }
  const connection = getRedisClient().getConnection().duplicate({ maxRetriesPerRequest: null });
  const queue = new Queue(AI_SYNC_C6_QUEUE, { connection });
  const worker = new Worker(AI_SYNC_C6_QUEUE, codedProcessor(AI_SYNC_C6_QUEUE, C6_RESULT_SHAPES, createC6Handler(queue, baseUrl)),
    { connection, concurrency: 2 });
  worker.on('failed', (_job, error) => logger.error('[AISyncC6Worker] Job failed', { code: jobErrorCode(error) }));
  worker.on('error', error => logger.error('[AISyncC6Worker] Worker error', { code: jobErrorCode(error) }));
  await queue.add(C6_FANOUT_JOB, {}, { repeat: { pattern: C6_SYNC_CRON }, jobId: `${C6_FANOUT_JOB}-repeatable`,
    removeOnComplete: true, removeOnFail: true });
  logger.info('[AISyncC6Worker] C6 receipt sync started', { schedule: C6_SYNC_CRON });
  return {
    async close() {
      await worker.close();
      await queue.close();
      await connection.quit();
    },
  };
}
