// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const query = jest.fn();
const run = jest.fn();
const close = jest.fn();
const emit = jest.fn();
const mockGetEngine = jest.fn();

jest.mock('@cmdb/common', () => ({
  ...jest.requireActual('@cmdb/common'),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  sanitizeCITypeForLabel: (s: string) => s,
  validate: (schema: { validate: (input: unknown) => { value: unknown; error?: Error } }, input: unknown) => {
    const { value, error } = schema.validate(input);
    return { valid: !error, value, error: error?.message };
  },
}));
jest.mock('@cmdb/database', () => ({
  ...jest.requireActual<object>('@cmdb/database/journal/journal'),
  ...jest.requireActual<object>('@cmdb/database/journal/encoding'),
  getNeo4jClient: () => ({
    getSession: () => ({ run, close }), assertJournalReady: async () => undefined, // schema present
    getCI: (...args: unknown[]) => run('getCI', ...args),
    // The journaled merge (journal internals run in tests/integration) plans, then replays its graph write.
    reconcileOwned: async (ciId: string, organizationId: string, _actor: string, _operation: string,
      plan: (current: Record<string, unknown>) => Promise<{ graph: { params: { props: Record<string, unknown> } } | null }>,
      result: (groupId: string) => Promise<unknown>) => {
      const planned = await plan({ incarnation_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' });
      const written = await run(`MATCH (ci:CI {id: $ciId}) WHERE ci.organization_id = $organizationId
        SET ci += $properties RETURN ci.incarnation_id AS incarnation_id`, { ciId, organizationId, properties: planned.graph?.params.props });
      return written.records.length ? result('group') : null;
    },
    // An unmatched REST merge is one journaled create (its journal internals run in tests/integration).
    journal: { run: async (write: { plan: () => Promise<unknown>; result: (group: string) => Promise<unknown> }) => { await write.plan(); return write.result('group'); } },
  }),
  getPostgresClient: () => ({ query }),
  getAuditService: () => ({}),
  getUnifiedCredentialService: () => ({}),
  getCredentialSetService: () => ({}),
  getRedisClient: () => ({ getConnection: () => ({}) }),
}));
jest.mock('@cmdb/event-processor', () => ({ getEventProducer: () => ({ emit }), EventType: { CI_UPDATED: 'updated' } }));
jest.mock('@cmdb/identity-resolution', () => ({ getIdentityReconciliationEngine: () => mockGetEngine() }));
jest.mock('../../../auth/auth-bootstrap', () => ({ getAuthService: () => ({}), getAuthMiddleware: () => ({
  authenticate: () => (req: Request, res: Response, next: NextFunction) => {
    const org = req.get('authorization');
    if (!org) return res.status(401).json({ error: 'Unauthorized' });
    (req as Request & { user: object }).user = { _userId: 'u-route', _role: 'operator', _organizationId: org === 'Bearer org-a' ? ORG_A : org === 'Bearer org-b' ? ORG_B : undefined };
    next();
  },
  requirePermission: () => (_req: Request, _res: Response, next: NextFunction) => next(),
  requireRole: () => (_req: Request, _res: Response, next: NextFunction) => next(),
  requirePlatformAdmin: () => (_req: Request, _res: Response, next: NextFunction) => next(),
  requireJwtSession: () => (_req: Request, _res: Response, next: NextFunction) => next(),
  requireScope: () => (_req: Request, _res: Response, next: NextFunction) => next(),
  requireOrganization: () => (req: Request, res: Response, next: NextFunction) => {
    if (!(req as Request & { user: { _organizationId?: string } }).user._organizationId) return res.status(403).json({ error: 'Forbidden' });
    next();
  },
}) }));
jest.mock('../../../middleware/audit.middleware', () => ({ auditMiddleware: (_req: Request, _res: Response, next: NextFunction) => next() }));
jest.mock('../jobs.routes', () => ({ __esModule: true, default: jest.requireActual('express').Router() }));
jest.mock('../auth.routes', () => ({ authRoutes: jest.requireActual('express').Router() }));
jest.mock('../../../middleware/rate-limit.middleware', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction) => next();
  return { RateLimitMiddleware: function RateLimitMiddleware() { return new Proxy({}, { get: () => () => pass }); } };
});

import { IdentityReconciliationEngine } from '../../../../../identity-resolution/src/engine/identity-reconciliation-engine';
mockGetEngine.mockImplementation(() => IdentityReconciliationEngine.getInstance());
import { RestAPIServer } from '../../server';
import { logger } from '@cmdb/common';

// The real server mounts authentication and reconciliation at /api/v1.
const app = new RestAPIServer().getApp();

const payload = { name: 'host', ci_type: 'server', source: 'test', source_id: 'source', identifiers: { serial_number: 'same' }, attributes: { status: 'changed' } };
let node: { id: string; organization_id: string | null; serial_number: string; status?: string } | null;
beforeEach(() => {
  jest.clearAllMocks();
  node = null;
  query.mockResolvedValue({ rows: [] });
  run.mockImplementation(async (cypher: string, params: { organizationId: string; ciId?: string; properties?: { status: string } }) => {
    const found = node && node.organization_id === params.organizationId &&
      (cypher.includes('ci.serial_number') ? node.serial_number === 'same' : node.id === params.ciId) ? node : null;
    if (found && cypher.includes('SET ci += $properties')) Object.assign(found, params.properties);
    return { records: found ? [{ get: (key: string) => key === 'ci_id' ? found.id : found }] : [] };
  });
});

it('merges own CI; foreign, org-less and missing targets get the identical created response without writing them', async () => {
  const masked = (response: request.Response) => ({ status: response.status, body: { ...response.body, data: { ...response.body.data, ci_id: '<server>' } } });
  node = { id: 'target', organization_id: ORG_A, serial_number: 'same' };
  const success = await request(app).post('/api/v1/reconciliation/merge').set('authorization', 'Bearer org-a').send(payload);
  expect(success.status).toBe(200);
  expect(success.body.data.ci_id).toBe('target');
  expect(node.status).toBe('changed');

  node.status = undefined;
  const missing = await request(app).post('/api/v1/reconciliation/merge').set('authorization', 'Bearer org-b').send(payload);
  expect([missing.status, missing.body.data.action]).toEqual([200, 'created']);
  expect(node.status).toBeUndefined();
  node.organization_id = null;
  const orgless = await request(app).post('/api/v1/reconciliation/merge').set('authorization', 'Bearer org-a').send(payload);
  expect(masked(orgless)).toEqual(masked(missing));
  expect(node.status).toBeUndefined();
  node = null;
  const absent = await request(app).post('/api/v1/reconciliation/merge').set('authorization', 'Bearer org-a').send(payload);
  expect(masked(absent)).toEqual(masked(missing));
  expect(run.mock.calls.filter(([cypher]) => String(cypher).includes('SET ci += $properties'))).toHaveLength(1);
  expect(emit).toHaveBeenCalledTimes(4); // one ci.updated, three ci.discovered
});

it('HAP-499/HAP-1732: a reconciliation 500 never reflects the database error; only its class is logged server-side', async () => {
  const raw = new Error("Node(42) already exists with label `CI` and property `external_id` = 'secret-ext'");
  run.mockRejectedValue(raw);
  query.mockRejectedValue(raw);
  const as = (test: request.Test) => test.set('authorization', 'Bearer org-a');
  const responses = [await as(request(app).post('/api/v1/reconciliation/match')).send({ identifiers: { serial_number: 'same' } }),
    await as(request(app).post('/api/v1/reconciliation/merge')).send(payload),
    ...await Promise.all(['conflicts', 'lineage/target', 'field-sources/target'].map(path => as(request(app).get(`/api/v1/reconciliation/${path}`))))];
  expect(responses.map(response => [response.status, /secret-ext|Node\(42\)/.test(response.text)])).toEqual(Array(5).fill([500, false]));
  const logged = jest.mocked(logger.error).mock.calls;
  expect(logged.map(([, detail]) => detail)).toEqual(Array(5).fill({ errorClass: 'Error' }));
  expect(JSON.stringify(logged)).not.toMatch(/secret-ext|Node\(42\)/);
});

describe('POST /reconciliation/conflicts/:id/resolve id shape', () => {
  const UUID_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const body = { resolution: 'accept_source', expected_revision: 'a'.repeat(64) };
  const resolve = (id: string) => request(app).post(`/api/v1/reconciliation/conflicts/${id}/resolve`).set('authorization', 'Bearer org-a').send(body);
  let engineResolve: jest.SpyInstance;
  beforeEach(() => { engineResolve = jest.spyOn(IdentityReconciliationEngine.getInstance(), 'resolveConflict'); });
  afterEach(() => engineResolve.mockRestore());

  it('answers the missing-conflict 404 for a non-UUID id without calling the engine or reaching the 22P02 500', async () => {
    engineResolve.mockRejectedValue(Object.assign(new Error('invalid input syntax for type uuid'), { code: '22P02' }));
    const response = await resolve('not-a-uuid');
    expect([response.status, response.body]).toEqual([404, { success: false, error: 'Not Found', message: 'Conflict not found' }]);
    expect(engineResolve).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('gives a valid UUID the engine verdict: null is the same 404, a result is 200 echoing the id', async () => {
    engineResolve.mockResolvedValueOnce(null);
    const missing = await resolve(UUID_ID);
    expect([missing.status, missing.body]).toEqual([404, { success: false, error: 'Not Found', message: 'Conflict not found' }]);

    engineResolve.mockResolvedValueOnce({ status: 'resolved', correlation_id: 'corr-1' } as never);
    const resolved = await resolve(UUID_ID);
    expect(resolved.status).toBe(200);
    expect(resolved.body.data).toMatchObject({ conflict_id: UUID_ID, resolution: 'accept_source', status: 'resolved', correlation_id: 'corr-1' });
    expect(engineResolve).toHaveBeenCalledTimes(2);
  });

  it('accepts an uppercase UUID', async () => {
    engineResolve.mockResolvedValueOnce({ status: 'resolved', correlation_id: 'corr-2' } as never);
    const response = await resolve(UUID_ID.toUpperCase());
    expect(response.status).toBe(200);
    expect(response.body.data.conflict_id).toBe(UUID_ID.toUpperCase());
    expect(engineResolve).toHaveBeenCalledTimes(1);
  });
});
