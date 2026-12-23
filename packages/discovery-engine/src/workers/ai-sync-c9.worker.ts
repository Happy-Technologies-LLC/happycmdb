// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1447 (AAI S4): the C9 delivery-definition sync queue. The fan-out job (data `{}`, every 15 minutes) enqueues one
 * tenant job per organization holding a happyhive-c9 principal; a tenant job's data is exactly `{organizationId}` and
 * its result is counts only. The token is resolved inside syncC9Definitions and never reaches job data, a result or a
 * log line.
 */
import { CodedJobError, codedProcessor, jobErrorCode, logger } from '@cmdb/common';
import { getNeo4jClient, getPostgresClient, getRedisClient, getUnifiedCredentialService } from '@cmdb/database';
import { Queue, Worker, type Job } from 'bullmq';

import { c9Origin } from '../ai-sync/c9-client';
import {
  AI_SYNC_C9_QUEUE, C9_FANOUT_JOB, C9_TENANT_JOB, enqueueC9DefinitionSyncs, syncC9Definitions,
} from '../ai-sync/c9-definition-sync';

/** Every 15 minutes, like the other AI syncs. */
export const C9_SYNC_CRON = '*/15 * * * *';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESULT_SHAPES = [
  { enqueued: 'count' },
  { success: 'flag', services: 'count', added: 'count', removed: 'count' },
] as const;

/**
 * Starts the scheduler and worker for the HappyHive named by `configuredUrl` (server configuration, never tenant data).
 * Returns null, starting nothing, when it is unset or not an http(s) URL without userinfo.
 */
export async function startAISyncC9(configuredUrl: string | undefined): Promise<{ close(): Promise<void> } | null> {
  const baseUrl = c9Origin(configuredUrl);
  if (baseUrl === null) {
    logger.info('C9 definition sync disabled (HAPPYHIVE_C9_URL is not an http(s) URL)');
    return null;
  }
  const connection = getRedisClient().getConnection().duplicate({ maxRetriesPerRequest: null });
  const queue = new Queue(AI_SYNC_C9_QUEUE, { connection });
  const worker = new Worker(AI_SYNC_C9_QUEUE, codedProcessor(AI_SYNC_C9_QUEUE, RESULT_SHAPES, async (job: Job) => {
    const data = job.data as Record<string, unknown> | null;
    const keys = data !== null && typeof data === 'object' ? Object.keys(data) : null;
    if (job.name === C9_FANOUT_JOB && keys?.length === 0) {
      return { enqueued: await enqueueC9DefinitionSyncs(queue, getUnifiedCredentialService(getPostgresClient().pool)) };
    }
    const organizationId = data?.['organizationId'];
    if (job.name !== C9_TENANT_JOB || keys?.length !== 1 || typeof organizationId !== 'string' || !UUID.test(organizationId)) {
      throw new CodedJobError('ERR_VALIDATION');
    }
    return syncC9Definitions(organizationId, { neo4j: getNeo4jClient(), pool: getPostgresClient().pool, baseUrl });
  }), { connection, concurrency: 2 });
  worker.on('failed', (_job, error) => logger.error('[AISyncC9Worker] Job failed', { code: jobErrorCode(error) }));
  worker.on('error', error => logger.error('[AISyncC9Worker] Worker error', { code: jobErrorCode(error) }));
  await queue.add(C9_FANOUT_JOB, {}, { repeat: { pattern: C9_SYNC_CRON }, jobId: `${C9_FANOUT_JOB}-repeatable`,
    removeOnComplete: true, removeOnFail: true });
  logger.info('[AISyncC9Worker] C9 definition sync started', { schedule: C9_SYNC_CRON });
  return {
    async close() {
      await worker.close();
      await queue.close();
      await connection.quit();
    },
  };
}
