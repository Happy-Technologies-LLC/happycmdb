// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1354 (AAI S3a): the C8 cell sync queue. The fan-out job (data `{}`, every 15 minutes) enqueues one tenant job per
 * organization holding a hivecell-c8 principal; a tenant job's data is exactly `{organizationId}` and its result is counts
 * only. The token is resolved inside syncC8Cells and never reaches job data, a result or a log line.
 */
import { CodedJobError, codedProcessor, jobErrorCode, logger } from '@cmdb/common';
import { getNeo4jClient, getPostgresClient, getRedisClient, getUnifiedCredentialService } from '@cmdb/database';
import { Queue, Worker, type Job } from 'bullmq';

import { AI_SYNC_C8_QUEUE, C8_FANOUT_JOB, C8_TENANT_JOB, enqueueC8CellSyncs, syncC8Cells } from '../ai-sync/c8-cell-sync';
import { c8Origin } from '../ai-sync/c8-client';

/** Every 15 minutes: one run is one sync window. */
export const C8_SYNC_CRON = '*/15 * * * *';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESULT_SHAPES = [
  { enqueued: 'count' },
  { success: 'flag', created: 'count', updated: 'count', unchanged: 'count', retired: 'count' },
] as const;

/**
 * Starts the scheduler and worker for the C8 named by `configuredUrl` (server configuration, never tenant data). Returns
 * null, starting nothing, when it is unset or not an http(s) URL without userinfo.
 */
export async function startAISyncC8(configuredUrl: string | undefined): Promise<{ close(): Promise<void> } | null> {
  const baseUrl = c8Origin(configuredUrl);
  if (baseUrl === null) {
    logger.info('C8 cell sync disabled (HIVECELL_C8_URL is not an http(s) URL)');
    return null;
  }
  const connection = getRedisClient().getConnection().duplicate({ maxRetriesPerRequest: null });
  const queue = new Queue(AI_SYNC_C8_QUEUE, { connection });
  const worker = new Worker(AI_SYNC_C8_QUEUE, codedProcessor(AI_SYNC_C8_QUEUE, RESULT_SHAPES, async (job: Job) => {
    const data = job.data as Record<string, unknown> | null;
    const keys = data !== null && typeof data === 'object' ? Object.keys(data) : null;
    if (job.name === C8_FANOUT_JOB && keys?.length === 0) {
      return { enqueued: await enqueueC8CellSyncs(queue, getUnifiedCredentialService(getPostgresClient().pool)) };
    }
    const organizationId = data?.['organizationId'];
    if (job.name !== C8_TENANT_JOB || keys?.length !== 1 || typeof organizationId !== 'string' || !UUID.test(organizationId)) {
      throw new CodedJobError('ERR_VALIDATION');
    }
    return syncC8Cells(organizationId, { neo4j: getNeo4jClient(), pool: getPostgresClient().pool, baseUrl });
  }), { connection, concurrency: 2 });
  worker.on('failed', (_job, error) => logger.error('[AISyncC8Worker] Job failed', { code: jobErrorCode(error) }));
  worker.on('error', error => logger.error('[AISyncC8Worker] Worker error', { code: jobErrorCode(error) }));
  await queue.add(C8_FANOUT_JOB, {}, { repeat: { pattern: C8_SYNC_CRON }, jobId: `${C8_FANOUT_JOB}-repeatable`,
    removeOnComplete: true, removeOnFail: true });
  logger.info('[AISyncC8Worker] C8 cell sync started', { schedule: C8_SYNC_CRON });
  return {
    async close() {
      await worker.close();
      await queue.close();
      await connection.quit();
    },
  };
}
