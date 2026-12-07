// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-865: httpMetrics() mounted by RestAPIServer.setupMiddleware records every finished request, including the
 * 400 and 413 responses the body parsers produce before any router runs (route `unmatched`). Same stack and
 * substitutions as error-handler.test.ts; the registry is the real @cmdb/common one in this module registry.
 */

import { randomBytes } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import request from 'supertest';

// Placeholder config so loadConfig() validates; no Neo4j/Redis/PostgreSQL server is contacted.
Object.assign(process.env, {
  JWT_SECRET: randomBytes(32).toString('hex'),
  NEO4J_URI: 'bolt://127.0.0.1:1', NEO4J_USERNAME: 'unused', NEO4J_PASSWORD: 'unused',
  POSTGRES_HOST: '127.0.0.1', POSTGRES_DB: 'unused', POSTGRES_USER: 'unused', POSTGRES_PASSWORD: 'unused',
  REDIS_HOST: '127.0.0.1', KAFKA_CLIENT_ID: 'unused', KAFKA_GROUP_ID: 'unused',
});

jest.mock('@cmdb/database', () => ({
  getPostgresClient: () => ({}),
  getNeo4jClient: () => ({}),
  getAuditService: () => ({}),
  getUnifiedCredentialService: () => ({}),
  getCredentialSetService: () => ({}),
  getRedisClient: () => ({ getConnection: () => ({}) }),
}));
jest.mock('bcrypt', () => ({}));
jest.mock('../../auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: function Neo4jAuthRepository() { return { findUserById: async () => null }; },
}));
jest.mock('../routes/jobs.routes', () => ({
  __esModule: true,
  default: jest.requireActual('express').Router(),
}));
jest.mock('../../middleware/rate-limit.middleware', () => {
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return {
    RateLimitMiddleware: function RateLimitMiddleware() {
      return new Proxy({}, { get: () => () => pass });
    },
  };
});

import { getMetricsRegistry, logger } from '@cmdb/common';
import { RestAPIServer } from '../server';

const server = new RestAPIServer();
server.getApp().get('/test/throw', () => { throw new Error('connect ECONNREFUSED pg-internal.svc:5432'); });
server.getApp().get('/test/conflict', (_req: Request, _res: Response, next: NextFunction) => {
  next(Object.assign(new Error('conflict'), { status: 409 }));
});
server.setupErrorHandling();
const app = server.getApp();

type Sample = { metricName?: string; labels: Record<string, string>; value: number };
const register = getMetricsRegistry().register;
const samples = async (metricName: string): Promise<Sample[]> =>
  (await register.getMetricsAsJSON()).flatMap(metric =>
    (metric.values as Sample[]).filter(sample => (sample.metricName ?? metric.name) === metricName));
const observed = async (metricName: string) => (await samples(metricName)).map(s => [s.labels, s.value]);

describe('HTTP metrics through RestAPIServer', () => {
  beforeEach(() => {
    register.resetMetrics();
    jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
  });

  it('records a malformed JSON body (400) as route unmatched', async () => {
    await request(app).post('/api/v1/business-services')
      .set('Content-Type', 'application/json').send('not json at all').expect(400);
    const labels = { method: 'POST', route: 'unmatched', status_code: '400' };
    expect(await observed('cmdb_http_requests_total')).toEqual([[labels, 1]]);
    expect(await observed('cmdb_http_request_duration_seconds_count')).toEqual([[labels, 1]]);
  });

  it('records a body over the 10mb limit (413) as route unmatched', async () => {
    await request(app).post('/api/v1/business-services')
      .set('Content-Type', 'application/json').send(`{"a":"${'x'.repeat(10 * 1024 * 1024)}"}`).expect(413);
    expect(await observed('cmdb_http_requests_total'))
      .toEqual([[{ method: 'POST', route: 'unmatched', status_code: '413' }, 1]]);
  });

  it('records fault routes under their declared template with the handler-assigned status', async () => {
    await request(app).get('/test/throw').expect(500);
    await request(app).get('/test/conflict').expect(409);
    expect(await observed('cmdb_http_requests_total')).toEqual(expect.arrayContaining([
      [{ method: 'GET', route: '/test/throw', status_code: '500' }, 1],
      [{ method: 'GET', route: '/test/conflict', status_code: '409' }, 1],
    ]));
    expect(await observed('cmdb_http_requests_total')).toHaveLength(2);
    expect(await observed('cmdb_http_request_duration_seconds_count')).toEqual(expect.arrayContaining([
      [{ method: 'GET', route: '/test/throw', status_code: '500' }, 1],
      [{ method: 'GET', route: '/test/conflict', status_code: '409' }, 1],
    ]));
  });
});
