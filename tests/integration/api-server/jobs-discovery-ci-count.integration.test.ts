// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
/**
 * GET /jobs/discovery CI counts, read from real BullMQ jobs on the integration suite's real Redis
 * (REDIS_HOST/REDIS_PORT from the global setup). A real worker completes each job, and the request goes
 * through the real route, platform-admin gate and controller. A count is what the job itself returned,
 * only for the caller's organization; everything else is null, and a reported 0 stays 0.
 */
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { Queue, QueueEvents, Worker } from 'bullmq';
import express from 'express';
import { Redis } from 'ioredis';
import request from 'supertest';
import type { ConfigSchema } from '@cmdb/common';
import type { AuthService } from '../../../packages/api-server/src/auth/auth.service';
import type { AuthMiddleware as AuthMiddlewareClass } from '../../../packages/api-server/src/middleware/auth.middleware';

// The controller's other collaborators are never reached by the list route.
jest.mock('@cmdb/discovery-engine', () => ({ getDiscoveryJobScheduler: () => ({}) }));
jest.mock('@cmdb/etl-processor', () => ({ getETLScheduler: () => ({}) }));
jest.mock('@cmdb/database', () => ({ getNeo4jClient: () => ({}) }));
jest.mock('../../../packages/api-server/src/auth/auth-bootstrap', () => {
  const { AuthMiddleware } = jest.requireActual<{ AuthMiddleware: typeof AuthMiddlewareClass }>(
    '../../../packages/api-server/src/middleware/auth.middleware');
  const service = {
    findEnabledUser: async (id: string) => ({ _id: id, _enabled: true, _role: 'admin', _platformAdmin: true }),
  } as unknown as AuthService;
  return { getAuthMiddleware: () => new AuthMiddleware(service, { apiKeys: { headerName: 'X-API-Key' } } as ConfigSchema['auth']) };
});

import { getQueueManager } from '@cmdb/common';
import jobsRoutes from '../../../packages/api-server/src/rest/routes/jobs.routes';

const QUEUE = 'discovery-nmap';
const OWN_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';

/** What each job returns when the worker completes it. */
const RESULTS: Record<string, unknown> = {
  counted: { discovered: 412 },
  'found-none': { discovered: 0 },
  'no-count': { _refused: 1 },
  'bad-count': { discovered: -1 },
  'other-org': { discovered: 7 },
  unowned: { discovered: 9 },
  'null-owner': { discovered: 5 },
  retried: { discovered: 3 },
};
const OWNERS: Record<string, string | null | undefined> = { 'other-org': OTHER_ORG, unowned: undefined, 'null-owner': null };

let connection: Redis;
let queue: Queue;

beforeAll(async () => {
  if (!process.env['REDIS_HOST'] || !process.env['REDIS_PORT']) throw new Error('REDIS_HOST/REDIS_PORT unset: the integration global setup did not start Redis');
  connection = new Redis({ host: process.env['REDIS_HOST'], port: Number(process.env['REDIS_PORT']), maxRetriesPerRequest: null });
  queue = new Queue(QUEUE, { connection });
  await queue.obliterate({ force: true });

  const events = new QueueEvents(QUEUE, { connection: connection.duplicate() });
  await events.waitUntilReady();
  const jobs = await Promise.all(Object.keys(RESULTS).map((name) => {
    const organizationId = name in OWNERS ? OWNERS[name] : OWN_ORG;
    return queue.add(name, organizationId === undefined ? {} : { organizationId }, { jobId: name });
  }));
  const worker = new Worker(QUEUE, async (job) => RESULTS[job.name], { connection: connection.duplicate() });
  await Promise.all(jobs.map((job) => job.waitUntilFinished(events)));
  await worker.close();
  await events.close();
  // Completed, then sent back to the queue: its earlier count no longer stands.
  await (await queue.getJob('retried'))!.retry('completed');
  // Never ran: no worker is left to take it.
  await queue.add('waiting', { organizationId: OWN_ORG }, { jobId: 'waiting' });
});

afterAll(async () => {
  await queue?.obliterate({ force: true });
  await queue?.close();
  await getQueueManager().closeAll();
  connection?.disconnect();
});

async function countsFor(organizationId: string | undefined): Promise<Record<string, number | null>> {
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req, { user: { _userId: 'platform', _organizationId: organizationId }, credentialType: 'jwt' });
    next();
  });
  app.use('/api/v1', jobsRoutes);
  const response = await request(app).get('/api/v1/jobs/discovery?provider=nmap&limit=50').expect(200);
  return Object.fromEntries((response.body.data as { id: string; discoveredCIs: number | null }[])
    .map((job) => [job.id, job.discoveredCIs]));
}

describe('GET /jobs/discovery CI counts on a real Redis', () => {
  it('gives each of the caller\'s completed jobs the count it reported, and null where it reported none', async () => {
    expect(await countsFor(OWN_ORG)).toEqual({
      counted: 412, 'found-none': 0,
      'no-count': null, 'bad-count': null, 'other-org': null, unowned: null, 'null-owner': null,
      retried: null, waiting: null,
    });
  });

  it('gives another organization only its own count', async () => {
    const counts = await countsFor(OTHER_ORG);
    expect(counts['other-org']).toBe(7);
    expect(Object.entries(counts).filter(([, count]) => count !== null)).toEqual([['other-org', 7]]);
  });

  it('gives no count to a caller without an organization', async () => {
    expect(Object.values(await countsFor(undefined)).every((count) => count === null)).toBe(true);
  });
});
