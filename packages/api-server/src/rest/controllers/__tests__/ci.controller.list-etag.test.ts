// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-865 (X-29): GET /cis converts each row once, after the read fence, and sends the same bytes, headers and
 * conditional-GET behavior as the former `res.json`. Real express app, real CIController, real read-admission fence;
 * only the database clients are replaced. `mockLog` records every fence snapshot, graph query and conversion in order.
 */
import express from 'express';
import request from 'supertest';
import neo4j from 'neo4j-driver';
import { logger } from '@cmdb/common';

const mockLog: string[] = [];
const ORG = '11111111-1111-4111-8111-111111111111';

const dateTime = () => ({
  year: neo4j.int(2026), month: neo4j.int(3), day: neo4j.int(4),
  hour: neo4j.int(5), minute: neo4j.int(6), second: neo4j.int(7),
});
const nodes = () => [
  { properties: {
    id: 'ci-1', name: 'web-1', _internal: neo4j.int(7), created_at: dateTime(), tags: [neo4j.int(1), 'x'],
    metadata: '{"owner":" alice "}',
  } },
  { properties: { id: 'ci-2', name: 'db-\u00e9\u2028', ip_address: '10.0.0.5' } },
];
// Hand-written: `_` prefix dropped, Integers and DateTime converted, normalized fields appended, `health` null
// because the health transaction below fails (which never fails the read).
const EXPECTED_BODY =
  '{"success":true,"data":[' +
  '{"id":"ci-1","name":"web-1","internal":7,"created_at":"2026-03-04T05:06:07.000Z","tags":[1,"x"],' +
  '"metadata":"{\\"owner\\":\\" alice \\"}","owner":"alice","provider":null,"ip_address":null,"tier":null,"health":null},' +
  '{"id":"ci-2","name":"db-\u00e9\u2028","ip_address":"10.0.0.5","owner":null,"provider":null,"tier":null,"health":null}' +
  '],"pagination":{"total":2,"count":2,"offset":0,"limit":100,"page":1,"pageSize":100,"totalPages":1}}';

jest.mock('@cmdb/database', () => ({
  getNeo4jClient: () => ({
    getSession: () => ({
      run: async (cypher: string) => {
        if (cypher.includes('count(ci)')) {
          mockLog.push('neo4j:count');
          return { records: [{ get: () => ({ toNumber: () => 2 }) }] };
        }
        mockLog.push('neo4j:page');
        return { records: nodes().map(node => ({ get: () => node })) };
      },
      close: async () => {},
    }),
  }),
  getPostgresClient: () => ({
    pool: {
      query: async (query: { text: string }) => {
        if (query.text.includes('ci_reconciliation_epochs')) mockLog.push('snapshot');
        return { rows: [{ epoch: '0', pending: [] }] };
      },
    },
    transaction: async () => { throw new Error('health unavailable'); },
  }),
}));
jest.mock('../../../services/ci-normalized-fields', () => {
  const actual = jest.requireActual('../../../services/ci-normalized-fields');
  return {
    ...actual,
    // A plain wrapper, not jest.fn: the repo's jest config resets mock implementations between tests.
    withNormalizedCIFields: (...args: unknown[]) => {
      mockLog.push('normalize');
      return actual.withNormalizedCIFields(...args);
    },
  };
});

import { CIController } from '../ci.controller';

const sends: unknown[][] = [];
const controller = new CIController();
const app = express();
app.get('/list', (req, res, next) => {
  (req as unknown as { user: unknown }).user = { _organizationId: ORG };
  const send = res.send.bind(res);
  res.send = ((...args: unknown[]) => { sends.push(args); return (send as (...a: unknown[]) => unknown)(...args); }) as typeof res.send;
  next();
}, (req, res) => controller.getAllCIs(req, res));
app.get('/plain', (_req, res) => { res.json(JSON.parse(EXPECTED_BODY)); });

beforeEach(() => {
  mockLog.length = 0;
  sends.length = 0;
  jest.spyOn(logger, 'warn').mockImplementation(() => logger);
});

describe('GET /cis list response', () => {
  it('sends the same body bytes, status, Content-Type and ETag as res.json, via one res.send of a string', async () => {
    const list = await request(app).get('/list?limit=100');
    const plain = await request(app).get('/plain');
    expect(list.status).toBe(200);
    expect(list.text).toBe(EXPECTED_BODY);
    expect([list.status, list.headers['content-type'], list.headers['etag']])
      .toEqual([plain.status, plain.headers['content-type'], plain.headers['etag']]);
    expect(list.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(sends).toHaveLength(1);
    expect(typeof sends[0]![0]).toBe('string');
  });

  it('answers 304 to a repeat request carrying the ETag', async () => {
    const first = await request(app).get('/list?limit=100');
    const repeat = await request(app).get('/list?limit=100').set('If-None-Match', first.headers['etag']!);
    expect(repeat.status).toBe(304);
    expect(repeat.text).toBe('');
  });

  it('converts and normalizes every row exactly once, only after the second fence snapshot', async () => {
    await request(app).get('/list?limit=100').expect(200);
    expect(mockLog.filter(entry => entry === 'snapshot')).toHaveLength(2);
    expect(mockLog.filter(entry => entry === 'normalize')).toHaveLength(2);
    const secondSnapshot = mockLog.lastIndexOf('snapshot');
    expect(mockLog.indexOf('neo4j:page')).toBeLessThan(secondSnapshot);
    expect(mockLog.indexOf('normalize')).toBeGreaterThan(secondSnapshot);
  });
});
