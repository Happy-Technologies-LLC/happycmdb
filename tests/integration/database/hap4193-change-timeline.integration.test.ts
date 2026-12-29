// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4193: `GET /analytics/change-timeline` counts the audit rows the CI journal appends, on the suite's disposable
 * PostgreSQL/Timescale and Neo4j. Writes go through the mounted REST routes with real JWTs; only the identity
 * directory and the event producer are stubbed. Every test uses its own organizations and principals.
 */
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { getNeo4jClient, getPostgresClient } from '@cmdb/database';
import { loadConfig } from '@cmdb/common';

type Principal = { _id: string; _username: string; _role: 'admin'; _enabled: true; _organizationId: string };
const mockUsers = new Map<string, Principal>();
// Plain functions, not jest.fn: this config resets mock implementations between tests.
jest.mock('../../../packages/api-server/src/auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: class { findUserById = async (id: string) => mockUsers.get(id) ?? null; },
}));
jest.mock('@cmdb/event-processor', () => ({
  ...jest.requireActual<object>('@cmdb/event-processor'), getEventProducer: () => ({ emit: async () => [] }),
}));

import { JWTService } from '../../../packages/api-server/src/auth/jwt.service';
import { getAuthMiddleware } from '../../../packages/api-server/src/auth/auth-bootstrap';
import { ciRoutes } from '../../../packages/api-server/src/rest/routes/ci.routes';
import { reconciliationRoutes } from '../../../packages/api-server/src/rest/routes/reconciliation.routes';
import { analyticsRoutes } from '../../../packages/api-server/src/rest/routes/analytics.routes';

const graph = getNeo4jClient();
const sql = getPostgresClient();
const jwt = new JWTService(loadConfig().auth.jwt);
const app = express();
app.use(express.json());
app.use('/api/v1', getAuthMiddleware().authenticate());
app.use('/api/v1/cis', ciRoutes);
app.use('/api/v1/reconciliation', reconciliationRoutes);
app.use('/api/v1/analytics', analyticsRoutes);

/** Direct rows carry this actor and no chain hash, so removing them leaves the audit chain intact. */
const SEED_ACTOR = 'hap4193-seed';

const principal = (): Principal => {
  const id = `hap4193-${randomUUID()}`;
  const user: Principal = { _id: id, _username: id, _role: 'admin', _enabled: true, _organizationId: randomUUID() };
  mockUsers.set(id, user);
  return user;
};
const api = (user: Principal) => {
  const auth = { authorization: `Bearer ${jwt.generateAccessToken(user._id, user._username, user._role,
    user._organizationId, 0, Math.floor(Date.now() / 1000))}` };
  return {
    get: (path: string) => request(app).get(`/api/v1${path}`).set(auth),
    delete: (path: string) => request(app).delete(`/api/v1${path}`).set(auth),
    post: (path: string, body: object) => request(app).post(`/api/v1${path}`).set(auth).send(body),
    put: (path: string, body: object) => request(app).put(`/api/v1${path}`).set(auth).send(body),
  };
};

type Day = { date: string; created: number; updated: number; deleted: number };
const timeline = async (user: Principal, query = '') => {
  const response = await api(user).get(`/analytics/change-timeline${query}`);
  expect([response.status, response.body.success]).toEqual([200, true]);
  return response.body as { data: Day[]; filters: { start_date: string; end_date: string } };
};
const totals = (days: Day[]) => days.reduce(
  (sum, day) => ({ created: sum.created + day.created, updated: sum.updated + day.updated, deleted: sum.deleted + day.deleted }),
  { created: 0, updated: 0, deleted: 0 });

/** One REST create, one merge create, one update and one delete. Returns the id of the deleted CI. */
const writeSet = async (user: Principal): Promise<string> => {
  const tag = randomUUID();
  const created = await api(user).post('/cis', { name: `rest-${tag}`, type: 'server' });
  expect(created.status).toBe(201);
  const merged = await api(user).post('/reconciliation/merge', { name: `merge-${tag}`, ci_type: 'server',
    source: 'hap4193', source_id: tag, identifiers: { serial_number: `serial-${tag}` } });
  expect(merged.status).toBe(200);
  expect((await api(user).put(`/cis/${merged.body.data.ci_id}`, { name: `renamed-${tag}` })).status).toBe(200);
  expect((await api(user).delete(`/cis/${created.body.data.id}`)).status).toBe(204);
  return created.body.data.id;
};

const seed = (organizationId: string | null, entityType: string, action: string, daysAgo: number) => sql.query(
  `INSERT INTO audit_log (entity_type, entity_id, action, actor, actor_type, organization_id, timestamp)
   VALUES ($1, $2, $3, $4, 'system', $5, now() - make_interval(days => $6))`,
  [entityType, `hap4193-${randomUUID()}`, action, SEED_ACTOR, organizationId, daysAgo]);
const daysBeforeNow = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

afterAll(async () => {
  await sql.query('DELETE FROM audit_log WHERE actor = $1', [SEED_ACTOR]);
  const session = graph.getSession();
  try {
    await session.run('MATCH (c:CI) WHERE c.organization_id IN $orgs DETACH DELETE c',
      { orgs: [...mockUsers.values()].map(user => user._organizationId) });
  } finally {
    await session.close();
  }
});

it('counts a REST create, a merge create, one update and one delete as created 2, updated 1, deleted 1', async () => {
  const a = principal();
  await writeSet(a);
  const { data } = await timeline(a);
  expect(totals(data)).toEqual({ created: 2, updated: 1, deleted: 1 });
  for (const day of data) expect(Object.keys(day).sort()).toEqual(['created', 'date', 'deleted', 'updated']);
});

it('keeps the counts unchanged when another organization writes, including a create that reuses the deleted CI id', async () => {
  const [a, b] = [principal(), principal()];
  const deletedId = await writeSet(a);
  const before = await timeline(a);
  await writeSet(b);
  await graph.createCI({ _id: deletedId, name: 'reused', _type: 'server' }, b._organizationId, b._id);
  expect((await timeline(a)).data).toEqual(before.data);
  expect(totals((await timeline(b)).data)).toEqual({ created: 3, updated: 1, deleted: 1 });
});

it('counts audit rows without an organization for nobody', async () => {
  const [a, b] = [principal(), principal()];
  await seed(a._organizationId, 'CI', 'CREATE', 1);
  for (const action of ['CREATE', 'UPDATE', 'DELETE']) await seed(null, 'CI', action, 1);
  expect(totals((await timeline(a)).data)).toEqual({ created: 1, updated: 0, deleted: 0 });
  expect((await timeline(b)).data).toEqual([]);
});

it('returns ascending days of CI create, update and delete rows only, within the default 30 and maximum 90 days', async () => {
  const a = principal();
  await seed(a._organizationId, 'CI', 'DELETE', 3);
  await seed(a._organizationId, 'CI', 'UPDATE', 6);
  await seed(a._organizationId, 'CI', 'RELATIONSHIP_ADD', 10);
  await seed(a._organizationId, 'BUSINESS_SERVICE', 'CREATE', 3);
  await seed(a._organizationId, 'CI', 'CREATE', 40);

  const recent = await timeline(a);
  expect(recent.data.map(({ created, updated, deleted }) => [created, updated, deleted])).toEqual([[0, 1, 0], [0, 0, 1]]);
  expect(recent.data[0]!.date < recent.data[1]!.date).toBe(true);
  expect(Date.parse(recent.filters.end_date) - Date.parse(recent.filters.start_date)).toBe(30 * 86_400_000);

  const older = await timeline(a, `?start_date=${daysBeforeNow(45)}&end_date=${daysBeforeNow(5)}`);
  expect(totals(older.data)).toEqual({ created: 1, updated: 1, deleted: 0 });

  const tooLong = await api(a).get(`/analytics/change-timeline?start_date=${daysBeforeNow(91)}`);
  expect(tooLong.status).toBe(400);
});

it('keeps the work bounds: an eleventh read in a minute or a second in-flight read is 429, a query past 10 seconds is 503', async () => {
  const busy = principal();
  for (let read = 0; read < 10; read++) expect((await api(busy).get('/analytics/change-timeline')).status).toBe(200);
  expect((await api(busy).get('/analytics/change-timeline')).status).toBe(429);

  const a = principal();
  const blocker = await sql.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE audit_log IN ACCESS EXCLUSIVE MODE');
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const first = api(a).get('/analytics/change-timeline').then(response => response);
    // Lock waits are only observable from another session, never as an event.
    for (let tries = 0; ; tries++) {
      const waiting = await sql.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
      if (waiting.rows.length > 0) break;
      expect(tries).toBeLessThan(100);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect((await api(a).get('/analytics/change-timeline')).status).toBe(429);
    const timedOut = await first;
    expect([timedOut.status, timedOut.body.error]).toEqual([503, 'Analytics resource limit exceeded']);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});
