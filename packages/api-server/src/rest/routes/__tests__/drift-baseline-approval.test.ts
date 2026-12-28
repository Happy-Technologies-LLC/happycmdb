// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4195: list and approve a CI's drift baseline. Real auth middleware, routes, controller and drift detector over
 * in-memory PostgreSQL (production DDL) and an in-memory graph.
 */
import { fork } from 'child_process';
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import express from 'express';
import request from 'supertest';

Object.assign(process.env, {
  JWT_SECRET: randomBytes(32).toString('hex'),
  NEO4J_URI: 'bolt://127.0.0.1:1', NEO4J_USERNAME: 'unused', NEO4J_PASSWORD: 'test-unused',
  POSTGRES_HOST: '127.0.0.1', POSTGRES_DB: 'unused', POSTGRES_USER: 'unused', POSTGRES_PASSWORD: 'test-unused',
  REDIS_HOST: '127.0.0.1', KAFKA_CLIENT_ID: 'unused', KAFKA_GROUP_ID: 'unused',
});

const host = fork(join(__dirname, 'fixtures/pglite-host.cjs'), [], { serialization: 'advanced' });
let nextId = 0;
const pending = new Map<number, { resolve: (rows: any[]) => void; reject: (error: Error) => void }>();
host.on('message', ({ id, rows, error }: { id: number; rows: any[]; error?: string }) => {
  const waiter = pending.get(id)!;
  pending.delete(id);
  if (error) waiter.reject(new Error(error));
  else waiter.resolve(rows);
});
function send(op: 'exec' | 'query', sql: string, params: unknown[] = []): Promise<any[]> {
  return new Promise((resolve, reject) => {
    pending.set(++nextId, { resolve, reject });
    host.send({ id: nextId, op, sql, params });
  });
}

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

type Node = { id: string; name: string; organization_id: string; incarnation_id: string; environment: string };
const nodes = new Map<string, Node>();
let graphDown = false;
const owned = (id: string, org: string) => {
  if (graphDown) throw new Error('graph-detail-that-must-not-leak');
  const node = nodes.get(id);
  return node?.organization_id === org ? node : null;
};
const graph = {
  getCI: async (id: string, org: string) => {
    const node = owned(id, org);
    return node ? { ...node, _incarnation_id: node.incarnation_id } : null;
  },
  ensureCIIncarnation: async (id: string, org: string) => owned(id, org)?.incarnation_id ?? null,
  getSession: () => ({
    run: async (statement: string, params: { ciId: string; organizationId: string }) => {
      if (!/MATCH \(ci:CI \{id: \$ciId\}\)\s+WHERE ci\.organization_id = \$organizationId\s+RETURN ci$/.test(statement)) {
        throw new Error(`Unmodelled graph statement: ${statement}`);
      }
      const node = owned(params.ciId, params.organizationId);
      return { records: node ? [{ get: () => ({ properties: { ...node } }) }] : [] };
    },
    close: async () => undefined,
  }),
};
const query = async (sql: string, params: unknown[] = []) => ({ rows: await send('query', sql, params) });
jest.mock('@cmdb/database', () => ({
  ...jest.requireActual<object>('@cmdb/database/journal/journal'),
  ...jest.requireActual<object>('@cmdb/database/journal/encoding'),
  getNeo4jClient: () => graph,
  getPostgresClient: () => ({ query, pool: { query, connect: async () => ({ query, release: () => undefined }) } }),
  getAuditService: () => ({}),
}));
jest.mock('bcrypt', () => ({}));
jest.mock('@cmdb/event-processor', () => ({
  getEventProducer: () => ({ emit: async () => undefined }),
  EventType: { RECONCILIATION_CONFLICT: 'reconciliation.conflict' },
}));
const USERS: Record<string, { _id: string; _username: string; _role: string; _enabled: boolean; _organizationId: string }> = {
  admin: { _id: 'admin', _username: 'alice-admin', _role: 'admin', _enabled: true, _organizationId: A },
  writer: { _id: 'writer', _username: 'walt-writer', _role: 'operator', _enabled: true, _organizationId: A },
  viewer: { _id: 'viewer', _username: 'vera-viewer', _role: 'viewer', _enabled: true, _organizationId: A },
  other: { _id: 'other', _username: 'bob-admin', _role: 'admin', _enabled: true, _organizationId: B },
};
jest.mock('../../../auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({ findUserById: async (id: string) => USERS[id] ?? null })),
}));

import { loadConfig } from '@cmdb/common';
import { JWTService } from '../../../auth/jwt.service';
import { getAuthMiddleware } from '../../../auth/auth-bootstrap';
import { driftRoutes } from '../drift-impact.routes';

const jwt = new JWTService(loadConfig().auth.jwt);
const app = express();
app.use(express.json());
app.use('/api/v1', getAuthMiddleware().authenticate());
app.use('/api/v1/drift', driftRoutes);

const auth = (id: string) => {
  const user = USERS[id]!;
  return { Authorization: `Bearer ${jwt.generateAccessToken(id, user._username, user._role as 'admin', user._organizationId, 0, Math.floor(Date.now() / 1000))}` };
};
const createBaseline = async (ciId = 'ci-a'): Promise<string> => {
  const response = await request(app).post('/api/v1/drift/baseline')
    .set(auth('writer')).send({ ci_id: ciId, snapshot_type: 'configuration' });
  expect(response.status).toBe(201);
  return response.body.data.id;
};
const approve = (baselineId: string, user = 'admin') =>
  request(app).post(`/api/v1/drift/baseline/${baselineId}/approve`).set(auth(user));
const list = (ciId = 'ci-a', user = 'writer') => request(app).get(`/api/v1/drift/baselines/${ciId}`).set(auth(user));
const detect = () => request(app).post('/api/v1/drift/detect/ci-a').set(auth('writer'));
const history = () => request(app).get('/api/v1/drift/history/ci-a').set(auth('writer'));
const insertRow = async (ciId: string, organizationId: string, incarnationId: string, createdAt: string) => {
  const id = randomUUID();
  await send('query', `INSERT INTO baseline_snapshots
    (id, ci_id, snapshot_type, snapshot_data, created_at, created_by, is_approved, ci_incarnation_id, organization_id)
    VALUES ($1, $2, 'configuration', '{"environment":"production"}', $3, 'seed', false, $4, $5)`,
  [id, ciId, createdAt, incarnationId, organizationId]);
  return id;
};

const migrations = join(__dirname, '../../../../../database/src/postgres/migrations');
const migration = (name: string) => readFileSync(join(migrations, name), 'utf8');
const extract = (source: string, name: string) => {
  const match = source.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\);`));
  if (!match) throw new Error(`Missing production schema: ${name}`);
  return match[0];
};

jest.setTimeout(30_000);

beforeAll(async () => {
  const schema = migration('001_complete_schema.sql');
  for (const name of ['baseline_snapshots', 'drift_detection_results', 'impact_analyses', 'ci_criticality_scores', 'ci_change_history']) {
    await send('exec', extract(schema, name));
  }
  await send('exec', migration('025_ci_derived_incarnation.sql'));
  // 030 after its precondition block, which needs tables this suite does not use; 038 is the org contract.
  await send('exec', migration('030_drift_impact_org_provenance.sql').split('$hp1$;')[1]!);
  await send('exec', migration('038_drift_impact_org_contract.sql'));
  await send('exec', extract(migration('028_change_history_reconciliation_org_provenance.sql'), 'ci_reconciliation_operations'));
});
afterAll(() => { host.kill(); });
beforeEach(async () => {
  graphDown = false;
  await send('query', 'DELETE FROM drift_detection_results');
  await send('query', 'DELETE FROM baseline_snapshots');
  nodes.clear();
  nodes.set('ci-a', { id: 'ci-a', name: 'A', organization_id: A, incarnation_id: randomUUID(), environment: 'production' });
  nodes.set('ci-a2', { id: 'ci-a2', name: 'A2', organization_id: A, incarnation_id: randomUUID(), environment: 'production' });
});

it('creates a baseline, approves it as an administrator, then detects drift and adds one history entry', async () => {
  const id = await createBaseline();
  expect((await list()).body.data).toMatchObject([{ id, is_approved: false, created_by: 'writer' }]);
  expect((await detect()).status).toBe(404);
  expect((await history()).body.data).toEqual([]);

  const approved = await approve(id);
  expect(approved.status).toBe(200);
  expect((await list()).body.data).toMatchObject([{ id, is_approved: true }]);

  const detected = await detect();
  expect(detected.status).toBe(200);
  expect(detected.body.data).toMatchObject({ has_drift: false, baseline_snapshot_id: id });
  expect((await history()).body.data).toMatchObject([{ baseline_snapshot_id: id }]);
});

it('refuses an approval by a writer or a viewer with 403 and leaves the baseline pending', async () => {
  const id = await createBaseline();

  for (const user of ['writer', 'viewer']) {
    expect((await approve(id, user)).status).toBe(403);
    const listed = await list('ci-a', user);
    expect(listed.status).toBe(200);
    expect(listed.body.data).toMatchObject([{ id, is_approved: false }]);
  }
});

it('lists nothing for a CI of another organization or an unknown CI', async () => {
  await createBaseline();

  for (const response of [await list('ci-a', 'other'), await list('ci-missing')]) {
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, data: [] });
  }
});

it('omits a row another organization holds under the same CI id and incarnation', async () => {
  const own = await createBaseline();
  await insertRow('ci-a', B, nodes.get('ci-a')!.incarnation_id, '2030-01-01T00:00:00Z');

  expect((await list()).body.data.map((row: { id: string }) => row.id)).toEqual([own]);
});

it('omits baselines of an earlier incarnation of the CI', async () => {
  await createBaseline();
  nodes.get('ci-a')!.incarnation_id = randomUUID();

  expect((await list()).body.data).toEqual([]);

  const current = await createBaseline();
  expect((await list()).body.data.map((row: { id: string }) => row.id)).toEqual([current]);
});

it('lists the newest 50 baselines of that CI only, without snapshot data', async () => {
  const incarnation = nodes.get('ci-a')!.incarnation_id;
  const ids: string[] = [];
  for (let minute = 0; minute < 51; minute++) {
    ids.push(await insertRow('ci-a', A, incarnation, new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString()));
  }
  await insertRow('ci-a2', A, incarnation, '2030-01-01T00:00:00Z');

  const response = await list();

  expect(response.body.data.map((row: { id: string }) => row.id)).toEqual(ids.slice(1).reverse());
  expect(response.body.data[0]).toEqual({
    id: ids[50], snapshot_type: 'configuration', created_by: 'seed', created_at: '2026-01-01T00:50:00.000Z', is_approved: false,
  });
});

it('detects against a newer baseline once it is approved', async () => {
  const older = await createBaseline();
  await approve(older);
  nodes.get('ci-a')!.environment = 'staging';
  await new Promise(resolve => setTimeout(resolve, 5)); // created_at has millisecond precision
  const newer = await createBaseline();
  const waiting = (await list()).body.data.filter((row: { is_approved: boolean }) => !row.is_approved);
  expect(waiting.map((row: { id: string }) => row.id)).toEqual([newer]);

  const before = await detect();
  expect(before.body.data).toMatchObject({ has_drift: true, baseline_snapshot_id: older });

  expect((await approve(waiting[0].id)).status).toBe(200);
  const after = await detect();
  expect(after.body.data).toMatchObject({ has_drift: false, baseline_snapshot_id: newer });
});

it('answers a failed list read with a 500 that carries no error detail', async () => {
  graphDown = true;

  const response = await list();

  expect(response.status).toBe(500);
  expect(response.body).toEqual({ success: false, error: 'Failed to list baselines', message: 'Internal error' });
});
