// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/** Mounted authenticated analytics against the integration suite's disposable stores. */
import express from 'express';
import request from 'supertest';
import { getNeo4jClient, getPostgresClient } from '@cmdb/database';
import { loadConfig } from '@cmdb/common';

const A = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const users = {
  a: { _id: 'analytics-a', _username: 'alice', _role: 'admin' as const, _enabled: true, _organizationId: A },
  b: { _id: 'analytics-b', _username: 'bob', _role: 'admin' as const, _enabled: true, _organizationId: B },
  none: { _id: 'analytics-none', _username: 'none', _role: 'admin' as const, _enabled: true },
};
jest.mock('../../src/auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({
    findUserById: async (id: string) => Object.values(users).find(user => user._id === id) ?? null,
  })),
}));

import { JWTService } from '../../src/auth/jwt.service';
import { getAuthMiddleware } from '../../src/auth/auth-bootstrap';
import { analyticsRoutes } from '../../src/rest/routes/analytics.routes';
import { createGraphQLServer } from '../../src/graphql/server';

const graph = getNeo4jClient();
const sql = getPostgresClient();
const jwt = new JWTService(loadConfig().auth.jwt);
const app = express();
app.use(express.json());
app.use('/api/v1', getAuthMiddleware().authenticate());
app.use('/api/v1/analytics', analyticsRoutes);
const auth = (key: keyof typeof users) => {
  const user = users[key];
  return { authorization: `Bearer ${jwt.generateAccessToken(user._id, user._username, user._role, '_organizationId' in user ? user._organizationId : undefined, 0, Math.floor(Date.now() / 1000))}` };
};
const cypher = async (query: string, params: Record<string, unknown> = {}) => {
  const session = graph.getSession();
  try { return await session.run(query, params); } finally { await session.close(); }
};
const rest = (user: keyof typeof users, path: string) => request(app).get(`/api/v1/analytics${path}`).set(auth(user));
const gql = (user: keyof typeof users, query: string) => request(app).post('/graphql').set(auth(user)).send({ query });
let server: { stop(): Promise<void> };

beforeAll(async () => {
  ({ server } = await createGraphQLServer(app));
  await sql.query(`INSERT INTO cmdb.dim_time (date_key, full_date, year, quarter, month, month_name, week, day_of_month, day_of_week, day_name, is_weekend)
    VALUES (20991231, '2099-12-31', 2099, 4, 12, 'December', 53, 31, 4, 'Thursday', false)
    ON CONFLICT (date_key) DO NOTHING`);
  await sql.query(`INSERT INTO cmdb.dim_ci (ci_id, ci_name, ci_type, ci_status, environment, organization_id)
    VALUES ('analytics-a', 'own', 'server', 'active', 'prod', $1),
      ('analytics-a2', 'own dependent', 'server', 'active', 'prod', $1),
      ('analytics-b', 'foreign', 'database', 'inactive', 'secret', $2),
      ('analytics-legacy', 'unproven', 'secret', 'inactive', 'secret', $2)`, [A, B]);
  await sql.query(`INSERT INTO cmdb.fact_ci_relationships (from_ci_key, to_ci_key, date_key, relationship_type, discovered_at)
    SELECT source.ci_key, target.ci_key, 20991231, 'DEPENDS_ON', now()
    FROM cmdb.dim_ci source JOIN cmdb.dim_ci target ON
      (source.ci_id = 'analytics-a' AND target.ci_id = 'analytics-a2') OR
      (source.ci_id = 'analytics-a' AND target.ci_id = 'analytics-b')`);
  await sql.query(`INSERT INTO cmdb.fact_discovery (ci_key, date_key, discovered_at, discovery_job_id, discovery_provider, discovery_method)
    SELECT ci_key, 20991231, now(), 'analytics', 'test', 'test' FROM cmdb.dim_ci WHERE ci_id LIKE 'analytics-%'`);
  await cypher(`CREATE (a:CI {id:'analytics-a', name:'own', type:'server', status:'active', environment:'prod', organization_id:$a})
    CREATE (a2:CI {id:'analytics-a2', name:'own dependent', type:'server', status:'active', environment:'prod', organization_id:$a})
    CREATE (b:CI {id:'analytics-b', name:'foreign', type:'database', status:'inactive', environment:'secret', organization_id:$b})
    CREATE (a)-[:DEPENDS_ON]->(a2) CREATE (a)-[:DEPENDS_ON]->(b)`, { a: A, b: B });
});
afterAll(async () => {
  await server?.stop();
  await sql.query("DELETE FROM cmdb.fact_discovery WHERE discovery_job_id = 'analytics'");
  await sql.query(`DELETE FROM cmdb.fact_ci_relationships WHERE from_ci_key IN
    (SELECT ci_key FROM cmdb.dim_ci WHERE ci_id LIKE 'analytics-%')`);
  await sql.query("DELETE FROM ci_change_history WHERE ci_id LIKE 'analytics-%'");
  await sql.query("DELETE FROM cmdb.dim_ci WHERE ci_id LIKE 'analytics-%'");
  await sql.query("DELETE FROM cmdb.dim_time WHERE date_key = 20991231");
  await cypher("MATCH (ci:CI) WHERE ci.id STARTS WITH 'analytics-' DETACH DELETE ci");
});

it('rejects missing organization before store reads across all analytics entries', async () => {
  for (const path of ['/dashboard', '/ci-counts', '/relationship-matrix', '/change-history?ci_id=analytics-a', '/health-metrics/analytics-a']) {
    expect((await rest('none', path)).status).toBe(403);
  }
  for (const field of ['getCICountsByType { _count }', 'getInventoryReport { _ciId }', 'getChangeHistory(ciId:"analytics-a") { _changeType }']) {
    expect((await gql('none', `{ analytics { ${field} } }`)).body.errors?.[0].extensions.code).toBe('FORBIDDEN');
  }
});

it('keeps every REST aggregate within own dimension and both relationship endpoints', async () => {
  const expectations: Array<[string, string]> = [
    ['/ci-counts', 'secret'], ['/ci-status', 'inactive'], ['/ci-environments', 'secret'],
    ['/top-connected', 'analytics-b'], ['/dependency-depth', 'analytics-b'],
    ['/relationship-matrix', 'database'], ['/dashboard', 'analytics-b'],
  ];
  for (const [path, forbidden] of expectations) {
    const response = await rest('a', path);
    expect(response.status).toBe(200);
    expect(JSON.stringify(response.body)).not.toContain(forbidden);
  }
  expect((await rest('a', '/discovery-stats')).body.data.summary.total_cis).toBe('2');
  expect((await rest('a', '/discovery-timeline')).body.data[0].count).toBe('2');
  expect((await rest('a', '/top-connected')).body.data.find((row: { ci_id: string }) => row.ci_id === 'analytics-a').relationship_count).toBe('1');
  expect((await rest('a', '/relationship-counts')).body.data).toEqual([{ relationship_type: 'DEPENDS_ON', count: '1' }]);
  expect((await rest('a', '/dashboard')).body.total_cis).toBe(2);
});

it('counts critical_relationships once per own relationship with at least one tier_1/tier_2 endpoint (real Neo4j, BW4)', async () => {
  // Org A: c1 tier_1, c2 tier_2, n1 uncategorized, n2 tier_3 (not critical). Org B: bc tier_1, bn uncategorized.
  //   c1->n1 critical source only        n1->c2 critical target only        c1->c2 both ends critical (once)
  //   n1->n2 no critical end             c1->bn, n1->bc cross-org (an end is foreign: never A's)
  //   bc->bn is B's only own critical relationship. A's pre-seeded a->a2 and a->b stay out of both counts.
  // At-least-one-endpoint = 3 for A. An AND of the two ends would give 1, source-only 2, target-only 2, and
  // dropping the organization scope on either end 5: each wrong predicate yields a different number.
  try {
    await cypher(`
      CREATE (c1:CI {id:'analytics-crit-c1', name:'c1', type:'server', organization_id:$a, bsm_business_criticality:'tier_1'})
      CREATE (c2:CI {id:'analytics-crit-c2', name:'c2', type:'server', organization_id:$a, bsm_business_criticality:'tier_2'})
      CREATE (n1:CI {id:'analytics-crit-n1', name:'n1', type:'server', organization_id:$a})
      CREATE (n2:CI {id:'analytics-crit-n2', name:'n2', type:'server', organization_id:$a, bsm_business_criticality:'tier_3'})
      CREATE (bc:CI {id:'analytics-crit-bc', name:'bc', type:'server', organization_id:$b, bsm_business_criticality:'tier_1'})
      CREATE (bn:CI {id:'analytics-crit-bn', name:'bn', type:'server', organization_id:$b})
      CREATE (c1)-[:DEPENDS_ON]->(n1) CREATE (n1)-[:DEPENDS_ON]->(c2) CREATE (c1)-[:HOSTS]->(c2)
      CREATE (n1)-[:DEPENDS_ON]->(n2) CREATE (c1)-[:DEPENDS_ON]->(bn) CREATE (n1)-[:DEPENDS_ON]->(bc)
      CREATE (bc)-[:DEPENDS_ON]->(bn)`, { a: A, b: B });
    const forA = await rest('a', '/dashboard');
    expect(forA.status).toBe(200);
    expect(forA.body.critical_relationships).toBe(3);
    expect((await rest('b', '/dashboard')).body.critical_relationships).toBe(1);
    // BW1/BW4 on the real stores: no open incident yet, so every own CI is healthy and the score is measured, not null.
    expect(forA.body.ci_health).toEqual({ healthy: 6, degraded: 0, critical: 0, total: 6 });
    expect(forA.body.health_score).toBe(100);
    expect(forA.body.unavailable ?? []).not.toContain('health_score');
    await sql.query(`INSERT INTO itil_incidents (incident_number, title, impact, urgency, priority, affected_ci_id, status,
        reported_by, organization_id) VALUES
      ('INC-AT-1', 't', 'high', 'high', 1, 'analytics-crit-c1', 'in_progress', 'x', $1),
      ('INC-AT-2', 't', 'high', 'high', 3, 'analytics-crit-n1', 'new', 'x', $1),
      ('INC-AT-3', 't', 'high', 'high', 1, 'analytics-crit-n2', 'resolved', 'x', $1),
      ('INC-AT-4', 't', 'high', 'high', 1, 'analytics-crit-n1', 'new', 'x', $2),
      ('INC-AT-5', 't', 'high', 'high', 2, 'analytics-crit-bc', 'new', 'x', $2)`, [A, B]);
    const withIncidents = await rest('a', '/dashboard');
    expect(withIncidents.body.ci_health).toEqual({ healthy: 4, degraded: 1, critical: 1, total: 6 });
    expect(withIncidents.body.health_score).toBe(66.7);
    expect((await rest('b', '/dashboard')).body.ci_health).toEqual({ healthy: 2, degraded: 0, critical: 1, total: 3 });
  } finally {
    await sql.query("DELETE FROM itil_incidents WHERE incident_number LIKE 'INC-AT-%'");
    await cypher("MATCH (ci:CI) WHERE ci.id STARTS WITH 'analytics-crit-' DETACH DELETE ci");
  }
});

it('omits pending, failed, backfilled and graph-reassigned top-connected CIs and their edges in REST and GraphQL', async () => {
  const ids = ['analytics-top-pending', 'analytics-top-failed', 'analytics-top-backfilled', 'analytics-top-recycled'];
  await sql.query(`INSERT INTO cmdb.dim_ci
    (ci_id, ci_name, ci_type, ci_status, organization_id, org_backfilled)
    SELECT id, id, 'server', 'active', $2, id = 'analytics-top-backfilled'
    FROM unnest($1::text[]) AS id`, [ids, A]);
  await sql.query(`INSERT INTO ci_reconciliation_operations
    (id, group_id, organization_id, ci_id, origin, operation, graph_effect, state, actor, epoch, lease_expires_at)
    VALUES ('aaaaaaaa-1000-4000-8000-000000000001', 'aaaaaaaa-1000-4000-8000-000000000001',
      $1, $2, 'api', 'update', true, 'pending', 'test', 1, now()),
      ('aaaaaaaa-1000-4000-8000-000000000002', 'aaaaaaaa-1000-4000-8000-000000000002',
      $1, $3, 'api', 'update', true, 'failed', 'test', 1, now())`, [A, ids[0], ids[1]]);
  await sql.query(`INSERT INTO cmdb.fact_ci_relationships
    (from_ci_key, to_ci_key, date_key, relationship_type, discovered_at)
    SELECT source.ci_key, target.ci_key, 20991231, 'DEPENDS_ON', now()
    FROM cmdb.dim_ci source JOIN cmdb.dim_ci target ON target.ci_id = ANY($1::text[])
    WHERE source.ci_id = 'analytics-a'`, [ids]);
  await cypher(`UNWIND $ids AS id CREATE (:CI {id:id, name:id, organization_id:
    CASE WHEN id = 'analytics-top-recycled' THEN $b ELSE $a END})`, { ids, a: A, b: B });
  try {
    const response = await rest('a', '/top-connected?limit=2');
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual([
      { ci_id: 'analytics-a', ci_name: 'own', ci_type: 'server', relationship_count: '1' },
      { ci_id: 'analytics-a2', ci_name: 'own dependent', ci_type: 'server', relationship_count: '1' },
    ]);
    const graphql = await gql('a', '{ analytics { getTopConnectedCIs(limit:2) { _ciId _relationshipCount } } }');
    expect(graphql.body.errors).toBeUndefined();
    expect(graphql.body.data.analytics.getTopConnectedCIs).toEqual([
      { _ciId: 'analytics-a', _relationshipCount: 1 },
      { _ciId: 'analytics-a2', _relationshipCount: 1 },
    ]);
  } finally {
    await sql.query("DELETE FROM cmdb.fact_ci_relationships WHERE to_ci_key IN (SELECT ci_key FROM cmdb.dim_ci WHERE ci_id = ANY($1::text[]))", [ids]);
    await sql.query("DELETE FROM ci_reconciliation_operations WHERE ci_id = ANY($1::text[])", [ids]);
    await sql.query("DELETE FROM cmdb.dim_ci WHERE ci_id = ANY($1::text[])", [ids]);
    await cypher('MATCH (ci:CI) WHERE ci.id IN $ids DETACH DELETE ci', { ids });
  }
});

it('bounds limit-one ranking over large two-org stale inventories and serves the owned tenant page', async () => {
  const stale = Array.from({ length: 1025 }, (_, index) => `analytics-0-volume-a-${String(index).padStart(4, '0')}`);
  const other = Array.from({ length: 1025 }, (_, index) => `analytics-0-volume-b-${String(index).padStart(4, '0')}`);
  await sql.query(`INSERT INTO cmdb.dim_ci (ci_id, ci_name, ci_type, ci_status, organization_id)
    SELECT id, id, 'server', 'active', $2 FROM unnest($1::text[]) AS id`, [stale, A]);
  await sql.query(`INSERT INTO cmdb.dim_ci (ci_id, ci_name, ci_type, ci_status, organization_id)
    SELECT id, id, 'server', 'active', $2 FROM unnest($1::text[]) AS id`, [other, B]);
  // Keep the pre-existing A graph nodes out of this zero-edge stale-inventory case.
  // Otherwise their owned relationship correctly wins the rank before any stale row.
  await sql.query(`INSERT INTO ci_reconciliation_operations
    (id, group_id, organization_id, ci_id, origin, operation, graph_effect, state, actor, epoch, lease_expires_at)
    SELECT id::uuid, id::uuid, $1, ci_id, 'api', 'update', true, 'pending', 'test', 1, now()
    FROM (VALUES
      ('aaaaaaaa-1000-4000-8000-000000000011', 'analytics-a'),
      ('aaaaaaaa-1000-4000-8000-000000000012', 'analytics-a2')
    ) AS excluded(id, ci_id)`, [A]);
  await cypher('CREATE (:CI {id:$id, name:$id, organization_id:$org})', { id: other[0], org: B });
  try {
    const refused = await rest('a', '/top-connected?limit=1');
    expect(refused.status).toBe(503);
    expect(refused.body).toEqual({ success: false, error: 'Top connected CI resource limit exceeded' });
    const rejected = await gql('a', '{ analytics { getTopConnectedCIs(limit:1) { _ciId } } }');
    expect(rejected.body.errors?.[0].extensions.code).toBe('RESOURCE_LIMIT_EXCEEDED');
    const owned = await rest('b', '/top-connected?limit=1');
    expect(owned.status).toBe(200);
    expect(owned.body.data).toEqual([{
      ci_id: other[0], ci_name: other[0], ci_type: 'server', relationship_count: '0',
    }]);
    const graphqlOwned = await gql('b', '{ analytics { getTopConnectedCIs(limit:1) { _ciId _relationshipCount } } }');
    expect(graphqlOwned.body.errors).toBeUndefined();
    expect(graphqlOwned.body.data.analytics.getTopConnectedCIs).toEqual([
      { _ciId: other[0], _relationshipCount: 0 },
    ]);
  } finally {
    await sql.query("DELETE FROM ci_reconciliation_operations WHERE ci_id IN ('analytics-a', 'analytics-a2') AND actor = 'test'");
    await sql.query("DELETE FROM cmdb.dim_ci WHERE ci_id LIKE 'analytics-0-volume-%'");
    await cypher('MATCH (ci:CI {id:$id}) DETACH DELETE ci', { id: other[0] });
  }
  expect((await rest('a', '/top-connected?limit=1')).body.data[0].ci_id).toBe('analytics-a');
});

it('scopes GraphQL aggregates and inventory through mounted execution', async () => {
  // The production request-admission budget caps aggregate fanout; exercise
  // each reader as a separate authenticated operation, not one oversized alias query.
  const readAnalytics = async (field: string) => {
    const response = await gql('a', `{ analytics { ${field} } }`);
    expect(response.body.errors).toBeUndefined();
    expect(JSON.stringify(response.body.data)).not.toContain('analytics-b');
    expect(JSON.stringify(response.body.data)).not.toContain('secret');
    return response.body.data.analytics;
  };
  expect((await readAnalytics('getCICountsByType { _ciType _count }')).getCICountsByType)
    .toEqual([{ _ciType: 'server', _count: 2 }]);
  expect((await readAnalytics('getCICountsByStatus { _status _count }')).getCICountsByStatus)
    .toEqual([{ _status: 'active', _count: 2 }]);
  expect((await readAnalytics('getCICountsByEnvironment { _environment _count }')).getCICountsByEnvironment)
    .toEqual([{ _environment: 'prod', _count: 2 }]);
  expect((await readAnalytics('getRelationshipCounts { _relationshipType _count }')).getRelationshipCounts)
    .toEqual([{ _relationshipType: 'DEPENDS_ON', _count: 1 }]);
  expect((await readAnalytics('getDiscoveryStats { _summary { _totalCis } }')).getDiscoveryStats._summary._totalCis).toBe(2);
  expect((await readAnalytics('getDiscoveryTimeline { _count }')).getDiscoveryTimeline[0]._count).toBe(2);
  expect((await readAnalytics('getTopConnectedCIs { _ciId _relationshipCount }')).getTopConnectedCIs
    .find((row: { _ciId: string }) => row._ciId === 'analytics-a')._relationshipCount).toBe(1);
  expect((await readAnalytics('getDependencyDepthStats { _topCis { _ciId } }')).getDependencyDepthStats._topCis
    .map((row: { _ciId: string }) => row._ciId)).toEqual(['analytics-a']);
  expect((await readAnalytics('getDashboardStats { _summary { _totalCis _totalRelationships } }')).getDashboardStats._summary)
    .toMatchObject({ _totalCis: 2, _totalRelationships: 1 });
  expect((await readAnalytics('getInventoryReport { _ciId _relationshipCount }')).getInventoryReport
    .map((row: { _ciId: string }) => row._ciId).sort()).toEqual(['analytics-a', 'analytics-a2']);
});

it('caps dense cyclic dependency work in both APIs and serves a healthy follow-up', async () => {
  await sql.query(`INSERT INTO cmdb.dim_ci (ci_id, ci_name, ci_type, ci_status, environment, organization_id)
    SELECT 'analytics-depth-' || n, 'depth', 'server', 'active', 'prod', $1
    FROM generate_series(1, 13) AS n`, [A]);
  const edges = await sql.query(`INSERT INTO cmdb.fact_ci_relationships
    (from_ci_key, to_ci_key, date_key, relationship_type, discovered_at)
    SELECT source.ci_key, target.ci_key, 20991231, 'DEPENDS_ON', now()
    FROM cmdb.dim_ci source CROSS JOIN cmdb.dim_ci target
    WHERE source.ci_id LIKE 'analytics-depth-%' AND target.ci_id LIKE 'analytics-depth-%'
      AND source.ci_key <> target.ci_key
    RETURNING relationship_key`);
  try {
    expect((await rest('a', '/dependency-depth')).status).toBe(503);
    const rejected = await gql('a', '{ analytics { getDependencyDepthStats { _topCis { _ciId } } } }');
    expect(rejected.body.errors?.[0].extensions.code).toBe('RESOURCE_LIMIT_EXCEEDED');
  } finally {
    await sql.query('DELETE FROM cmdb.fact_ci_relationships WHERE relationship_key = ANY($1)', [edges.rows.map(row => row.relationship_key)]);
    await sql.query("DELETE FROM cmdb.dim_ci WHERE ci_id LIKE 'analytics-depth-%'");
  }
  expect((await rest('a', '/dependency-depth')).status).toBe(200);
  const healthy = await gql('a', '{ analytics { getDependencyDepthStats { _topCis { _ciId _maxDepth } } } }');
  expect(healthy.body.data.analytics.getDependencyDepthStats._topCis)
    .toEqual([{ _ciId: 'analytics-a', _maxDepth: 1 }]);
});

it('retains event-proven fresh history and fences reused IDs, NULL provenance and foreign IDs', async () => {
  await cypher("CREATE (:CI {id:'analytics-history', name:'fresh', type:'server', organization_id:$org, incarnation_id:randomUUID()})", { org: A });
  const aMarker = (await graph.getCI('analytics-history', A))?._incarnation_id;
  // A pre-036 legacy NULL-org row: the contract CHECK refuses new ones, so seed it with the check lifted.
  await sql.query('ALTER TABLE ci_change_history DROP CONSTRAINT ci_change_history_organization_required');
  try {
    await sql.query(`INSERT INTO ci_change_history (ci_id, change_type, change_source, metadata, ci_incarnation_id, organization_id)
      VALUES ('analytics-history', 'OWN', 'test', $1::jsonb, $2, $3),
        ('analytics-history', 'LEGACY', 'test', NULL, $2, NULL),
        ('analytics-history', 'FOREIGN', 'test', $4::jsonb, $2, $5)`,
      [JSON.stringify({ organization_id: A }), aMarker, A, JSON.stringify({ organization_id: B }), B]);
  } finally {
    await sql.query(`ALTER TABLE ci_change_history ADD CONSTRAINT ci_change_history_organization_required
      CHECK (organization_id IS NOT NULL) NOT VALID`);
  }
  const history = (user: keyof typeof users) => rest(user, '/change-history?ci_id=analytics-history');
  const graphql = (user: keyof typeof users) => gql(user, '{ analytics { getChangeHistory(ciId:"analytics-history") { _changeType } } }');
  expect((await sql.query("SELECT ci_id FROM cmdb.dim_ci WHERE ci_id='analytics-history'")).rows).toEqual([]);
  expect((await history('a')).body.data.map((row: { change_type: string }) => row.change_type)).toEqual(['OWN']);
  expect((await graphql('a')).body.data.analytics.getChangeHistory).toEqual([{ _changeType: 'OWN' }]);
  expect((await history('b')).status).toBe((await rest('b', '/change-history?ci_id=analytics-absent')).status);
  expect((await graphql('b')).body.errors?.[0].extensions.code).toBe('NOT_FOUND');
  await cypher("MATCH (ci:CI {id:'analytics-history'}) DETACH DELETE ci");
  await cypher("CREATE (:CI {id:'analytics-history', name:'reused', type:'server', organization_id:$org, incarnation_id:randomUUID()})", { org: B });
  const bMarker = (await graph.getCI('analytics-history', B))?._incarnation_id;
  await sql.query(`INSERT INTO ci_change_history (ci_id, change_type, change_source, metadata, ci_incarnation_id, organization_id)
    VALUES ('analytics-history', 'NEW', 'test', $1::jsonb, $2, $3)`,
    [JSON.stringify({ organization_id: B }), bMarker, B]);
  expect((await history('a')).status).toBe(404);
  expect((await history('b')).body.data.map((row: { change_type: string }) => row.change_type)).toEqual(['NEW']);
  expect((await graphql('a')).body.errors?.[0].extensions.code).toBe('NOT_FOUND');
  expect((await graphql('b')).body.data.analytics.getChangeHistory).toEqual([{ _changeType: 'NEW' }]);
});

it('answers REST health metrics only for an owned CI incarnation and keeps GraphQL health readers refused', async () => {
  await cypher("CREATE (:CI {id:'analytics-health', name:'health', type:'server', organization_id:$org, incarnation_id:randomUUID()})", { org: A });
  try {
    const own = await rest('a', '/health-metrics/analytics-health');
    expect(own.status).toBe(200);
    expect(own.body.data).toEqual([]);
    expect((await rest('b', '/health-metrics/analytics-health')).status).toBe(404);
    // Without an incarnation no recorded row is attributable to the CI.
    expect((await rest('a', '/health-metrics/analytics-a')).status).toBe(404);
    for (const user of ['a', 'b'] as const) {
      const result = await gql(user, '{ analytics { getCIHealthMetrics(ciId:"analytics-a", startTime:"2026-01-01", endTime:"2026-01-02") { _avgCpu } } }');
      expect(result.body.errors?.[0].extensions.code).toBe('FORBIDDEN');
    }
  } finally {
    await cypher("MATCH (ci:CI {id:'analytics-health'}) DETACH DELETE ci");
  }
});
