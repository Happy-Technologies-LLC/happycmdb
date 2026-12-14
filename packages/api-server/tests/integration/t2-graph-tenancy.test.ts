// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/** Mounted, authenticated routes against the shared integration Neo4j and PostgreSQL. */
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { getNeo4jClient, getPostgresClient } from '@cmdb/database';
import { loadConfig } from '@cmdb/common';
import { MAX_ARCHITECTURE_ROOTS } from '@cmdb/ai-ml-engine';

const A = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const users: Record<string, { _id: string; _username: string; _role: 'operator'; _enabled: boolean; _organizationId?: string }> = {
  a: { _id: 'a', _username: 'alice', _role: 'operator', _enabled: true, _organizationId: A },
  b: { _id: 'b', _username: 'bob', _role: 'operator', _enabled: true, _organizationId: B },
  none: { _id: 'none', _username: 'nora', _role: 'operator', _enabled: true },
};
// Only the identity directory is substituted: authenticate(), JWT verification,
// org rehydration, Neo4j graph queries and business-service SQL are real.
jest.mock('../../src/auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({
    findUserById: async (id: string) => users[id] ?? null,
    findApiKeyByKey: async () => null,
    updateApiKeyLastUsed: async () => undefined,
  })),
}));
jest.mock('../../src/middleware/audit.middleware', () => ({
  auditMiddleware: (_req: Request, _res: Response, next: NextFunction) => next(),
}));

import { JWTService } from '../../src/auth/jwt.service';
import { getAuthMiddleware } from '../../src/auth/auth-bootstrap';
import { relationshipRoutes } from '../../src/rest/routes/relationship.routes';
import { searchRoutes } from '../../src/rest/routes/search.routes';
import { reconciliationRoutes } from '../../src/rest/routes/reconciliation.routes';
import { architectureRoutes } from '../../src/rest/routes/architecture.routes';
import { tbmRoutes } from '../../src/rest/routes/tbm.routes';
import { dashboardRoutes } from '../../src/rest/routes/dashboard.routes';
import { createGraphQLServer } from '../../src/graphql/server';
import { tbmResolvers } from '../../src/graphql/resolvers/tbm.resolvers';
import type { GraphQLContext } from '../../src/graphql/resolvers';

const graph = getNeo4jClient();
const sql = getPostgresClient();
const jwt = new JWTService(loadConfig().auth.jwt);
const app = express();
app.use(express.json());
app.use('/api/v1', getAuthMiddleware().authenticate());
app.use('/api/v1/relationships', relationshipRoutes);
app.use('/api/v1/search', searchRoutes);
app.use('/api/v1/reconciliation', reconciliationRoutes);
app.use('/api/v1/architecture', architectureRoutes);
app.use('/api/v1/tbm', tbmRoutes);
app.use('/api/v1/dashboards', dashboardRoutes);
let gql: { server: { stop(): Promise<void> } };
const bearer = (id: keyof typeof users) => `Bearer ${jwt.generateAccessToken(id, users[id]._username, 'operator', A, 0, Math.floor(Date.now() / 1000))}`;
const auth = (id: keyof typeof users) => ({ authorization: bearer(id) });
// Architecture admission is principal-scoped; tenant graph tests use distinct
// authorized principals so a long suite does not exhaust one user's window.
let architecturePrincipal = 0;
const architectureAuth = () => {
  const id = `architecture-${++architecturePrincipal}`;
  users[id] = { _id: id, _username: id, _role: 'operator', _enabled: true, _organizationId: A };
  return auth(id);
};
const run = async (cypher: string, params: Record<string, unknown> = {}) => {
  const session = graph.getSession();
  try { return await session.run(cypher, params); } finally { await session.close(); }
};
// Mapping is a reporting dimension: graph ownership alone must not authorize
// a stale SQL mapping, so populate proven current dimension rows for test roots.
async function syncOwnedDimension(ids: string[]): Promise<void> {
  await sql.query(
    `INSERT INTO cmdb.dim_ci (ci_id, ci_name, ci_type, ci_status, organization_id)
     SELECT id, id, 'server', 'active', $2 FROM unnest($1::text[]) AS id`,
    [ids, A]
  );
}

const search = (id: keyof typeof users, path: string, body: Record<string, unknown>) =>
  request(app).post(`/api/v1/search/${path}`).set(auth(id)).send(body);
const match = (id: keyof typeof users, serial: string) =>
  request(app).post('/api/v1/reconciliation/match').set(auth(id)).send({ identifiers: { serial_number: serial } });
const findMatches = (id: keyof typeof users, serial: string) => request(app).post('/graphql').set(auth(id)).send({
  query: `{ _reconciliation { findMatches(_identifiers: { _serialNumber: "${serial}" }) { _ciId _confidence _matchStrategy } } }`,
});

beforeAll(async () => {
  gql = await createGraphQLServer(app);
  await sql.query(`INSERT INTO dim_business_services
    (service_id, name, service_classification, tbm_tower, business_criticality, operational_status, organization_id)
    VALUES ('t2-a', 'A', 'application', 'application', 'high', 'active', $1),
           ('t2-b', 'B', 'application', 'application', 'high', 'active', $2)`, [A, B]);
  await run(`CREATE (a:CI {id:'t2-a', name:'tenant hit', type:'server', status:'active', serial_number:'shared', organization_id:$a, created_at:'2026'})
    CREATE (a2:CI {id:'t2-a2', name:'tenant second', type:'server', status:'active', organization_id:$a, created_at:'2026'})
    CREATE (b:CI {id:'t2-b', name:'tenant foreign', type:'server', status:'active', serial_number:'foreign-only', organization_id:$b, created_at:'2026'})
    CREATE (n:CI {id:'t2-null', name:'tenant legacy', type:'server', serial_number:'null-only', created_at:'2026'})
    CREATE (a)-[:DEPENDS_ON]->(a2) CREATE (a)-[:DEPENDS_ON]->(b) CREATE (a)-[:USES]->(n)
    CREATE (bs:BusinessService {id:'t2-a', name:'A', organization_id:$a})
    CREATE (bsB:BusinessService {id:'t2-b', name:'B', organization_id:$b})
    CREATE (cap:BusinessCapability {id:'t2-cap', name:'cap'})
    CREATE (bs)-[:SUPPORTED_BY]->(app:ApplicationService {id:'t2-app', organization_id:$a})
    CREATE (cap)-[:REALIZES]->(bs) CREATE (cap)-[:REALIZES]->(bsB)
    CREATE (app)-[:DEPENDS_ON]->(c1:CI {id:'t2-cost1', organization_id:$a, tbm_monthly_cost:100, tbm_resource_tower:'compute'})
    CREATE (app)-[:DEPENDS_ON]->(c2:CI {id:'t2-cost2', organization_id:$a, tbm_monthly_cost:100, tbm_resource_tower:'compute'})
    CREATE (app)-[:DEPENDS_ON]->(fb:CI {id:'t2-foreign-cost', organization_id:$b, tbm_monthly_cost:999, tbm_resource_tower:'data'})
    CREATE (app)-[:DEPENDS_ON]->(nl:CI {id:'t2-null-cost', tbm_monthly_cost:999, tbm_resource_tower:'data'})
    CREATE (app)-[:RUNS_ON]->(mid:CI {id:'t2-mid', organization_id:$a})
    CREATE (mid)-[:RUNS_ON]->(c1)
    CREATE (app)-[:RUNS_ON]->(foreignMid:CI {id:'t2-foreign-mid', organization_id:$b})
    CREATE (foreignMid)-[:RUNS_ON]->(:CI {id:'t2-through-foreign', organization_id:$a, tbm_monthly_cost:700, created_at:'2026'})
    CREATE (app)-[:RUNS_ON]->(nullMid:CI {id:'t2-null-mid'})
    CREATE (nullMid)-[:RUNS_ON]->(:CI {id:'t2-through-null', organization_id:$a, tbm_monthly_cost:700, created_at:'2026'})`, { a: A, b: B });
  await run(`MATCH (bs:BusinessService {id:'t2-a'}), (foreign:BusinessService {id:'t2-b'})
    CREATE (own:CI {id:'t2-own-support', name:'owned support', organization_id:$a})
    CREATE (own)-[:SUPPORTS]->(bs)
    CREATE (foreignLink:CI {id:'t2-foreign-link', name:'foreign link', organization_id:$a, created_at:'2099-01-02'})
    CREATE (foreignLink)-[:SUPPORTS]->(foreign)
    CREATE (legacy:BusinessService {id:'t2-legacy-service'})
    CREATE (nullLink:CI {id:'t2-null-link', name:'null link', organization_id:$a, created_at:'2099-01-01'})
    CREATE (nullLink)-[:SUPPORTS]->(legacy)`, { a: A });
});
afterAll(async () => {
  await gql?.server.stop();
  await run('MATCH (n) WHERE n.id STARTS WITH "t2-" DETACH DELETE n');
  await sql.query("DELETE FROM cmdb.dim_ci WHERE ci_id LIKE 't2-%'");
  await sql.query("DELETE FROM dim_business_services WHERE service_id IN ('t2-a', 't2-b')");
});

it('bounds mounted dashboard parallel-edge and fan-out graphs before path expansion', async () => {
  const small = await request(app).get('/api/v1/dashboards/business-service/t2-a').set(auth('a'));
  expect(small.status).toBe(200);
  expect(small.body.data.serviceDependencies.nodes.map((ci: { id: string }) => ci.id).sort())
    .toEqual(['t2-a', 't2-a2']);
  expect(small.body.data.serviceDependencies.edges.map((edge: { from: string; to: string }) =>
    [edge.from, edge.to])).toEqual([['t2-a', 't2-a2']]);

  await run(`MATCH (root:CI {id:'t2-a'}), (neighbor:CI {id:'t2-a2'})
    UNWIND range(1,401) AS ordinal CREATE (root)-[:DASHBOARD_DENSE {ordinal:ordinal}]->(neighbor)`);
  await run(`MATCH (root:CI {id:'t2-a'})
    UNWIND range(1,10) AS leafNumber
    CREATE (leaf:CI {id:'t2-dashboard-leaf-'+toString(leafNumber), name:'leaf',
      type:'server', organization_id:$organizationId})
    WITH root, leaf UNWIND range(1,50) AS ordinal
    CREATE (root)-[:DASHBOARD_DENSE {ordinal:ordinal}]->(leaf)`, { organizationId: A });
  let statements = 0;
  let adjacencyRows = 0;
  const original = graph.getSession.bind(graph);
  const spy = jest.spyOn(graph, 'getSession').mockImplementation(() => {
    const session = original();
    const originalRun = session.run.bind(session);
    session.run = (async (...args: Parameters<typeof originalRun>) => {
      statements++;
      const result = await originalRun(...args);
      if (String(args[0]).includes('LIMIT $rowLimit')) adjacencyRows += result.records.length;
      return result;
    }) as typeof session.run;
    return session;
  });
  const started = Date.now();
  try {
    const dense = await request(app).get('/api/v1/dashboards/business-service/t2-a').set(auth('a'));
    expect(dense.status).toBe(503);
    expect(dense.body).toEqual({ success: false, error: 'CI traversal resource limit exceeded' });
    expect(statements).toBeLessThanOrEqual(4);
    expect(adjacencyRows).toBeLessThanOrEqual(401);
    expect(Date.now() - started).toBeLessThan(4000);
  } finally {
    spy.mockRestore();
    await run("MATCH (:CI {id:'t2-a'})-[r:DASHBOARD_DENSE]->() DELETE r");
    await run("MATCH (ci:CI) WHERE ci.id STARTS WITH 't2-dashboard-leaf-' DETACH DELETE ci");
  }
});

it('default business-service dashboard reads no graph even with over 100 active owned CIs', async () => {
  await run(`UNWIND range(1,101) AS ordinal
    CREATE (:CI {id:'t2-budget-'+toString(ordinal), name:'budget', type:'server',
      status:'active', organization_id:$organizationId})`, { organizationId: A });
  const original = graph.getSession.bind(graph);
  const statements: string[] = [];
  const spy = jest.spyOn(graph, 'getSession').mockImplementation(() => {
    const session = original();
    const originalRun = session.run.bind(session);
    session.run = (async (...args: Parameters<typeof originalRun>) => {
      statements.push(String(args[0]));
      return originalRun(...args);
    }) as typeof session.run;
    return session;
  });
  try {
    const own = await request(app).get('/api/v1/dashboards/business-service').set(auth('a'));
    const foreign = await request(app).get('/api/v1/dashboards/business-service').set(auth('b'));
    expect(own.status).toBe(200);
    expect(foreign.status).toBe(200);
    // The tiles are each tenant's own dim_business_services rows (real Postgres), never the other's, and no
    // health exists in the graph, so every score is null (never fabricated) and serviceHealth says so.
    const tiles = (serviceId: string, serviceName: string) => [{
      businessUnit: 'All business services',
      businessServices: [{ serviceId, serviceName, healthScore: null, status: 'active' }],
    }];
    expect(own.body.data.serviceHealth).toEqual(tiles('t2-a', 'A'));
    expect(foreign.body.data.serviceHealth).toEqual(tiles('t2-b', 'B'));
    expect(own.body.data.unavailable).toContain('serviceHealth');
    expect(Object.keys(own.body.data).sort()).toEqual(Object.keys(foreign.body.data).sort());
    expect(statements).toEqual([]);
  } finally {
    spy.mockRestore();
    await run("MATCH (ci:CI) WHERE ci.id STARTS WITH 't2-budget-' DETACH DELETE ci");
  }
});

it('aggregates four mounted dashboards across large tenant CIs without returning an unbounded graph list', async () => {
  await run(`UNWIND range(1,130) AS ordinal
    CREATE (:CI {id:'t2-large-a-'+toString(ordinal), name:'owned', type:'server',
      status:'active', organization_id:$organizationId, tbm_monthly_cost:2,
      tbm_resource_tower:'compute', discovery_provider:'aws',
      bsm_business_criticality:'tier_1', bsm_customer_facing:true})`, { organizationId: A });
  await run(`UNWIND range(1,9) AS ordinal
    CREATE (:CI {id:'t2-large-b-'+toString(ordinal), name:'foreign', type:'server',
      status:'active', organization_id:$organizationId, tbm_monthly_cost:3000,
      tbm_resource_tower:'foreign', discovery_provider:'gcp',
      bsm_business_criticality:'tier_2', bsm_customer_facing:true})`, { organizationId: B });
  const recorded: Array<{ organizationId: unknown; timeout: number | undefined; rows: number; samples: number[] }> = [];
  const original = graph.getSession.bind(graph);
  const spy = jest.spyOn(graph, 'getSession').mockImplementation(() => {
    const session = original();
    const originalRun = session.run.bind(session);
    session.run = (async (...args: Parameters<typeof originalRun>) => {
      const result = await originalRun(...args);
      recorded.push({
        organizationId: args[1]?.organizationId, timeout: args[2]?.timeout,
        rows: result.records.length,
        samples: result.records.filter(row => row.keys.includes('sampleCIs'))
          .map(row => (row.get('sampleCIs') as unknown[]).length),
      });
      return result;
    }) as typeof session.run;
    return session;
  });
  try {
    const paths = ['executive', 'cio', 'finops', 'itsm'];
    const ownedAuth = architectureAuth();
    const owned = [];
    for (const path of paths) {
      owned.push(await request(app).get(`/api/v1/dashboards/${path}?organizationId=${B}`).set(ownedAuth));
    }
    for (const response of owned) expect(response.status).toBe(200);
    expect(owned[0]!.body.data.totalITSpend).toBe(260);
    expect(owned[0]!.body.data.costByCapability).toContainEqual({
      capability: 'compute', totalCost: 260, businessServices: [],
    });
    expect(owned[0]!.body.data.serviceHealthByTier[0].serviceCount).toBe(130);
    expect(owned[0]!.body.data.topCostDrivers).toHaveLength(10);
    expect(owned[0]!.body.data.topCostDrivers.every((ci: { serviceId: string }) =>
      ci.serviceId.startsWith('t2-large-a-'))).toBe(true);
    expect(owned[1]!.body.data.configurationAccuracy.totalCIs).toBe(132);
    expect(owned[2]!.body.data.onPremVsCloud.totalCost).toBe(260);
    expect(owned[2]!.body.data.costByTower).toContainEqual({ tower: 'compute', cost: 260, subTowers: [] });
    expect(owned[3]!.body.data.ciStatus.find((status: { status: string }) =>
      status.status === 'active').count).toBe(132);
    expect(owned[3]!.body.data.ciStatus.find((status: { status: string }) =>
      status.status === 'active').cis).toHaveLength(5);
    expect(recorded.length).toBeGreaterThan(4);
    expect(recorded.every(entry => entry.organizationId === A && entry.timeout === 5000
      && entry.rows <= 101 && entry.samples.every(size => size <= 5))).toBe(true);

    recorded.length = 0;
    const foreign = [];
    for (const path of paths) {
      foreign.push(await request(app).get(`/api/v1/dashboards/${path}?organizationId=${A}`).set(auth('b')));
    }
    for (const response of foreign) expect(response.status).toBe(200);
    expect(foreign[0]!.body.data.totalITSpend).toBe(27000);
    expect(foreign[1]!.body.data.configurationAccuracy.totalCIs).toBe(10);
    expect(foreign[2]!.body.data.onPremVsCloud.totalCost).toBe(27000);
    expect(foreign[3]!.body.data.ciStatus.find((status: { status: string }) =>
      status.status === 'active').count).toBe(10);
    expect(recorded.every(entry => entry.organizationId === B && entry.timeout === 5000
      && entry.rows <= 101 && entry.samples.every(size => size <= 5))).toBe(true);
  } finally {
    spy.mockRestore();
    await run("MATCH (ci:CI) WHERE ci.id STARTS WITH 't2-large-' DETACH DELETE ci");
  }
});

it('FinOps and executive costs are null, not 0, where no CI carries tbm_monthly_cost (real Cypher)', async () => {
  // Organization B's only active CI at this point is the uncosted 't2-b'.
  const principal = 'finops-null-gate';
  users[principal] = { _id: principal, _username: principal, _role: 'operator', _enabled: true, _organizationId: B };
  const get = async (path: string) => {
    const response = await request(app).get(`/api/v1/dashboards/${path}`).set(auth(principal));
    expect(response.status).toBe(200);
    return response.body.data;
  };
  try {
    // Uncosted CIs only: every total is unknown.
    await run(`CREATE (:CI {id:'t2-seg-aws-uncosted', name:'aws', type:'server', status:'active',
      organization_id:$b, discovery_provider:'aws', tbm_resource_tower:'compute'})`, { b: B });
    const none = await get('finops');
    expect(none.onPremVsCloud).toEqual({ onPremCost: null, cloudCost: null, totalCost: null, tcoComparison: [] });
    expect(none.unavailable).toEqual(expect.arrayContaining([
      'onPremVsCloud.totalCost', 'onPremVsCloud.onPremCost', 'onPremVsCloud.cloudCost']));
    expect(none.costByTower.every((tower: { cost: number | null }) => tower.cost === null)).toBe(true);
    const executiveNone = await get('executive');
    expect(executiveNone.totalITSpend).toBeNull();
    expect(executiveNone.costByCapability.every((cap: { totalCost: number | null }) => cap.totalCost === null)).toBe(true);

    // Costed on-prem next to an uncosted cloud CI: cloud is unknown, not $0.
    await run(`CREATE (:CI {id:'t2-seg-onprem', name:'onprem', type:'server', status:'active',
      organization_id:$b, tbm_monthly_cost:500, tbm_resource_tower:'compute'})`, { b: B });
    const onPremOnly = await get('finops');
    expect(onPremOnly.onPremVsCloud).toEqual({ onPremCost: 500, cloudCost: null, totalCost: 500, tcoComparison: [] });
    expect(onPremOnly.unavailable).toContain('onPremVsCloud.cloudCost');
    expect(onPremOnly.unavailable).not.toContain('onPremVsCloud.onPremCost');

    // Costed cloud next to uncosted on-prem CIs: on-prem is unknown, not $0.
    await run(`MATCH (ci:CI {id:'t2-seg-onprem'}) DETACH DELETE ci`);
    await run(`MATCH (ci:CI {id:'t2-seg-aws-uncosted'}) SET ci.tbm_monthly_cost = 40`);
    const cloudOnly = await get('finops');
    expect(cloudOnly.onPremVsCloud).toEqual({ onPremCost: null, cloudCost: 40, totalCost: 40, tcoComparison: [] });
    expect(cloudOnly.unavailable).toContain('onPremVsCloud.onPremCost');
    expect(cloudOnly.unavailable).not.toContain('onPremVsCloud.cloudCost');
  } finally {
    delete users[principal];
    await run("MATCH (ci:CI) WHERE ci.id STARTS WITH 't2-seg-' DETACH DELETE ci");
  }
});

it('ITSM KPIs are computed from the tenant\'s ITIL rows and graph, never another tenant\'s (real Neo4j + Postgres)', async () => {
  const principalA = architectureAuth();
  const principalB = 'itsm-kpi-b';
  users[principalB] = { _id: principalB, _username: principalB, _role: 'operator', _enabled: true, _organizationId: B };
  const get = async (header: { authorization: string }) => {
    const response = await request(app).get('/api/v1/dashboards/itsm').set(header);
    expect(response.status).toBe(200);
    return response.body.data;
  };
  try {
    await run(`CREATE (:CI {id:'t2-itsm-db', name:'itsm db', type:'database', status:'active', organization_id:$a})
      CREATE (:CI {id:'t2-itsm-foreign', name:'itsm foreign secret', type:'server', status:'active', organization_id:$b})`,
    { a: A, b: B });
    await sql.query(`INSERT INTO itil_incidents (incident_number, title, impact, urgency, priority, affected_ci_id,
        status, reported_at, resolved_at, reported_by, organization_id)
      VALUES
        ('INC-t2-a1', 'a open on db', 'high', 'high', 2, 't2-itsm-db', 'in_progress', now() - interval '3 hours', NULL, 'alice', $1),
        ('INC-t2-a2', 'a resolved on db', 'low', 'low', 4, 't2-itsm-db', 'resolved', now() - interval '2 days', now() - interval '2 days' + interval '60 minutes', 'alice', $1),
        ('INC-t2-a3', 'a resolved on db', 'low', 'low', 4, 't2-itsm-db', 'closed', now() - interval '3 days', now() - interval '3 days' + interval '120 minutes', 'alice', $1),
        ('INC-t2-a4', 'a open on foreign ci id', 'low', 'low', 5, 't2-itsm-foreign', 'new', now() - interval '1 hour', NULL, 'alice', $1),
        ('INC-t2-b1', 'b open on db id', 'critical', 'critical', 1, 't2-itsm-db', 'new', now(), NULL, 'bob', $2),
        ('INC-t2-b2', 'b open on db id', 'critical', 'critical', 1, 't2-itsm-db', 'new', now(), NULL, 'bob', $2)`,
    [A, B]);

    const own = await get(principalA);
    const expectedActive = (await run(
      `MATCH (ci:CI) WHERE ci.organization_id = $a AND ci.status = 'active' RETURN count(ci) AS n`, { a: A },
    )).records[0].get('n').toNumber();
    expect(own.ciStatus.find((group: { status: string }) => group.status === 'active').count).toBe(expectedActive);
    expect(own.openIncidentCount).toBe(2);
    expect(own.openIncidents.map((i: { id: string }) => i.id)).toEqual(['INC-t2-a1', 'INC-t2-a4']);
    expect(own.openIncidents[0]).toMatchObject({ priority: 'P2', affectedCI: 't2-itsm-db', status: 'in_progress' });
    expect(own.topFailingCIs).toEqual([
      { ci_id: 't2-itsm-db', name: 'itsm db', type: 'database', incidentCount: 3, mttrMinutes: 90,
        lastFailure: expect.any(String) },
      // An incident naming another tenant's CI id discloses nothing about that CI.
      { ci_id: 't2-itsm-foreign', name: null, type: null, incidentCount: 1, mttrMinutes: null,
        lastFailure: expect.any(String) },
    ]);
    expect(own.slaCompliance).toEqual([]);
    expect(own.unavailable).toEqual(['slaCompliance', 'baselineCompliance']);
    expect(JSON.stringify(own)).not.toMatch(/itsm foreign secret|INC-t2-b/);

    const foreign = await get(auth(principalB));
    expect(foreign.openIncidentCount).toBe(2);
    expect(foreign.topFailingCIs).toEqual([
      { ci_id: 't2-itsm-db', name: null, type: null, incidentCount: 2, mttrMinutes: null,
        lastFailure: expect.any(String) },
    ]);
    // t2-itsm-foreign is B's own CI (visible to B); A's CI name and incidents are not.
    expect(JSON.stringify(foreign)).not.toMatch(/itsm db|INC-t2-a/);
  } finally {
    delete users[principalB];
    await sql.query("DELETE FROM itil_incidents WHERE incident_number LIKE 'INC-t2-%'");
    await run("MATCH (ci:CI) WHERE ci.id STARTS WITH 't2-itsm-' DETACH DELETE ci");
  }
});

it('refuses over 100 distinct dashboard cost towers or statuses on real Neo4j', async () => {
  await run(`UNWIND range(1,101) AS ordinal
    CREATE (:CI {id:'t2-groups-'+toString(ordinal), name:'group', type:'server',
      status:'active', organization_id:$organizationId, tbm_monthly_cost:1,
      tbm_resource_tower:'tower-'+toString(ordinal)})`, { organizationId: A });
  const groupAuth = architectureAuth();
  try {
    for (const path of ['executive', 'cio', 'finops']) {
      const response = await request(app).get(`/api/v1/dashboards/${path}`).set(groupAuth);
      expect(response.status).toBe(503);
      expect(response.body).toEqual({ success: false, error: 'Dashboard aggregate resource limit exceeded' });
    }
    await run(`MATCH (ci:CI) WHERE ci.id STARTS WITH 't2-groups-'
      SET ci.status = 'status-' + ci.id`);
    const itsm = await request(app).get('/api/v1/dashboards/itsm').set(groupAuth);
    expect(itsm.status).toBe(503);
    expect(itsm.body).toEqual({ success: false, error: 'Dashboard aggregate resource limit exceeded' });
  } finally {
    await run("MATCH (ci:CI) WHERE ci.id STARTS WITH 't2-groups-' DETACH DELETE ci");
  }
});

it('relationships fence both endpoints for lists, type counts, create and atomic delete', async () => {
  for (const [path, type] of [
    ['/api/v1/relationships', null],
    ['/api/v1/relationships/type/DEPENDS_ON', 'DEPENDS_ON'],
  ] as const) {
    const expected = await run(`
      MATCH (from:CI)-[r]->(to:CI)
      WHERE from.organization_id = $organizationId AND to.organization_id = $organizationId
        AND ($type IS NULL OR type(r) = $type)
      RETURN count(r) AS total
    `, { organizationId: A, type });
    const response = await request(app).get(path).set(auth('a'));
    expect(response.status).toBe(200);
    expect(response.body.pagination.total).toBe(expected.records[0].get('total').toNumber());
    expect(response.body.data.some((edge: { to_id: string }) => ['t2-b', 't2-null'].includes(edge.to_id))).toBe(false);
  }
  for (const filter of ['from_id=t2-a', 'ci_id=t2-a']) {
    const response = await request(app).get(`/api/v1/relationships?${filter}`).set(auth('a'));
    expect(response.body.pagination.total).toBe(1);
    expect(response.body.data.map((edge: { to_id: string }) => edge.to_id)).toEqual(['t2-a2']);
  }
  const filtered = await request(app).get('/api/v1/relationships?from_id=t2-b').set(auth('a'));
  expect(filtered.body.pagination.total).toBe(0);
  const missing = await request(app).post('/api/v1/relationships').set(auth('a')).send({ from_id: 't2-a', to_id: 't2-missing', type: 'DEPENDS_ON' });
  for (const id of ['t2-b', 't2-null']) {
    const denied = await request(app).post('/api/v1/relationships').set(auth('a')).send({ from_id: 't2-a', to_id: id, type: 'DEPENDS_ON' });
    expect(denied.body).toEqual(missing.body);
  }
  for (const id of ['t2-b', 't2-null', 't2-missing']) {
    const denied = await request(app).delete(`/api/v1/relationships?from_id=t2-a&to_id=${id}&type=DEPENDS_ON`).set(auth('a'));
    expect(denied.status).toBe(404);
  }
  const edges = await run("MATCH (:CI {id:'t2-a'})-[r]->(n:CI) RETURN collect(n.id) AS ids");
  expect(edges.records[0].get('ids').sort()).toEqual(['t2-a2', 't2-b', 't2-null']);
  const created = await request(app).post('/api/v1/relationships').set(auth('a'))
    .send({ from_id: 't2-a2', to_id: 't2-a', type: 'HOSTS' });
  expect(created.status).toBe(201);
  expect((await request(app).delete('/api/v1/relationships?from_id=t2-a2&to_id=t2-a&type=HOSTS').set(auth('a'))).status).toBe(200);
});

it('all search paths filter before count, ordering and LIMIT, including NULL legacy nodes', async () => {
  const advanced = await search('a', 'advanced', { query: 'tenant', limit: 1 });
  expect(advanced.body.pagination.total).toBe(2);
  expect(['t2-a', 't2-a2']).toContain(advanced.body.data[0].id);
  const otherTenant = await search('b', 'advanced', { query: 'tenant' });
  expect(otherTenant.body.pagination.total).toBe(1);
  expect(otherTenant.body.data.map((ci: { id: string }) => ci.id)).toEqual(['t2-b']);
  const fulltext = await search('a', 'fulltext', { query: 'tenant', limit: 2 });
  expect(fulltext.body.data.map((hit: { ci: { id: string } }) => hit.ci.id).sort()).toEqual(['t2-a', 't2-a2']);
  const related = await search('a', 'relationships', { ci_type: 'server', relationship_type: 'DEPENDS_ON', related_ci_type: 'server' });
  expect(related.body.data.map((ci: { id: string }) => ci.id)).toEqual(['t2-a']);
  const orphans = await request(app).get('/api/v1/search/orphaned').set(auth('a'));
  expect(orphans.status).toBe(200);
  const orphanIds = orphans.body.data.map((ci: { id: string }) => ci.id);
  expect([...orphanIds].sort()).toEqual([
    't2-foreign-link',
    't2-null-link',
    't2-through-foreign',
    't2-through-null',
  ]);
  expect(orphans.body.pagination.total).toBe(4);
  for (const offset of [0, 1]) {
    const page = await request(app).get(`/api/v1/search/orphaned?limit=1&offset=${offset}`).set(auth('a'));
    expect(page.status).toBe(200);
    expect(page.body.pagination).toMatchObject({ total: 4, count: 1, offset, limit: 1 });
    expect(page.body.data.map((ci: { id: string }) => ci.id)).toEqual([orphanIds[offset]]);
  }
});

it('REST and production GraphQL findMatches give foreign-only and NULL-only the same no-match response', async () => {
  for (const serial of ['foreign-only', 'null-only', 'missing-only']) {
    const rest = await match('a', serial);
    const graphResult = await findMatches('a', serial);
    expect(rest.body.data).toBeNull();
    expect(graphResult.body.errors).toBeUndefined();
    expect(graphResult.body.data._reconciliation.findMatches).toBeNull();
  }
  expect((await match('a', 'shared')).body.data).toMatchObject({ ci_id: 't2-a', confidence: 95, match_strategy: 'serial_number' });
  expect((await findMatches('a', 'shared')).body.data._reconciliation.findMatches._ciId).toBe('t2-a');
  expect((await match('b', 'foreign-only')).body.data.ci_id).toBe('t2-b');
});

it('architecture rejects over-cap POST roots before any ownership lookup or graph work', async () => {
  const lookup = jest.spyOn(graph, 'getCI');
  const session = jest.spyOn(graph, 'getSession');
  try {
    const response = await request(app).post('/api/v1/architecture/analyze').set(architectureAuth())
      .send({ ci_ids: Array.from({ length: MAX_ARCHITECTURE_ROOTS + 1 }, (_, index) => `t2-excess-${index}`) });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, error: `Too many CI IDs (maximum ${MAX_ARCHITECTURE_ROOTS})` });
    expect(lookup).not.toHaveBeenCalled();
    expect(session).not.toHaveBeenCalled();
  } finally {
    lookup.mockRestore();
    session.mockRestore();
  }
});

it('architecture bounds dense owned cycles on both entry points without exposing foreign nodes', async () => {
  const ids = Array.from({ length: 7 }, (_, index) => `t2-load-${index}`);
  try {
    await run(`UNWIND $ids AS id CREATE (:CI {id:id, name:id, organization_id:$a})`, { ids, a: A });
    await run(`MATCH (a:CI), (b:CI)
      WHERE a.id IN $ids AND b.id IN $ids AND a.id <> b.id
      CREATE (a)-[:DEPENDS_ON]->(b)`, { ids });
    await run(`MATCH (a:CI {id:$id}), (b:CI {id:'t2-b'})
      CREATE (a)-[:DEPENDS_ON]->(b)`, { id: ids[0] });
    await syncOwnedDimension(ids);
    await sql.query(
      `INSERT INTO ci_business_service_mappings (ci_id, service_id, mapping_type)
       SELECT id, 't2-a', 'supports' FROM unnest($1::text[]) AS id`, [ids]
    );
    for (const response of [
      await request(app).post('/api/v1/architecture/analyze').set(architectureAuth()).send({ ci_ids: [ids[0]] }),
      await request(app).get('/api/v1/architecture/business-services/t2-a/analysis').set(architectureAuth()),
    ]) {
      expect(response.status).toBe(503);
      expect(response.body).toEqual({ success: false, error: 'Architecture analysis resource limit exceeded' });
      expect(JSON.stringify(response.body)).not.toContain('t2-b');
    }
  } finally {
    await sql.query("DELETE FROM ci_business_service_mappings WHERE service_id = 't2-a' AND ci_id LIKE 't2-load-%'");
    await run("MATCH (ci:CI) WHERE ci.id STARTS WITH 't2-load-' DETACH DELETE ci");
  }
});

it.each([6, 10])('architecture retains owned %i-edge cycle detection on POST and GET', async (length) => {
  const ids = Array.from({ length }, (_, index) => `t2-ring-${index}`);
  try {
    await run(`UNWIND $ids AS id CREATE (:CI {id:id, name:id, organization_id:$a})`, { ids, a: A });
    await run(`UNWIND range(0, size($ids)-1) AS index
      MATCH (from:CI {id:$ids[index]}), (to:CI {id:$ids[(index+1) % size($ids)]})
      CREATE (from)-[:DEPENDS_ON]->(to)`, { ids });
    await run(`MATCH (root:CI {id:$id}), (foreign:CI {id:'t2-b'})
      CREATE (root)-[:USES]->(foreign)-[:USES]->(root)`, { id: ids[0] });
    await syncOwnedDimension([ids[0]]);
    await sql.query(
      `INSERT INTO ci_business_service_mappings (ci_id, service_id, mapping_type)
       VALUES ($1, 't2-a', 'supports')`, [ids[0]]
    );
    for (const response of [
      await request(app).post('/api/v1/architecture/analyze').set(architectureAuth()).send({ ci_ids: [ids[0]] }),
      await request(app).get('/api/v1/architecture/business-services/t2-a/analysis').set(architectureAuth()),
    ]) {
      expect(response.status).toBe(200);
      expect(response.body.analysis.dependency_graph_summary.circular_dependencies).toBe(1);
      const cycle = response.body.analysis.issues.find((issue: { issue_type: string }) =>
        issue.issue_type === 'circular_dependency');
      expect(cycle.affected_cis).toEqual([...ids, ids[0]]);
      expect(cycle.metrics.chain_length).toBe(length + 1);
      expect(JSON.stringify(response.body.analysis)).not.toContain('t2-b');
    }
  } finally {
    await sql.query("DELETE FROM ci_business_service_mappings WHERE service_id = 't2-a' AND ci_id LIKE 't2-ring-%'");
    await run("MATCH (ci:CI) WHERE ci.id STARTS WITH 't2-ring-' DETACH DELETE ci");
  }
});

it('architecture omits non-root pending and failed neighbors from cycles, counts and issue descriptions', async () => {
  const root = 't2-gap-root';
  const valid = 't2-gap-valid';
  const pending = 't2-gap-pending';
  const failed = 't2-gap-failed';
  const ids = [root, valid, pending, failed];
  await run(`UNWIND $ids AS id CREATE (:CI {id:id, name:id, organization_id:$a})`, { ids, a: A });
  await run(`MATCH (root:CI {id:$root})
    UNWIND $neighbors AS id MATCH (neighbor:CI {id:id})
    CREATE (root)-[:DEPENDS_ON]->(neighbor)-[:DEPENDS_ON]->(root)`,
    { root, neighbors: [valid, pending, failed] });
  await syncOwnedDimension([root]);
  await sql.query(`INSERT INTO ci_business_service_mappings (ci_id, service_id, mapping_type)
    VALUES ($1, 't2-a', 'supports')`, [root]);
  await sql.query(`INSERT INTO ci_reconciliation_operations
    (id, group_id, organization_id, ci_id, origin, operation, graph_effect, state, actor, epoch, lease_expires_at)
    VALUES ('aaaaaaaa-2000-4000-8000-000000000001', 'aaaaaaaa-2000-4000-8000-000000000001',
      $1, $2, 'api', 'update', true, 'pending', 'test', 1, now()),
      ('aaaaaaaa-2000-4000-8000-000000000002', 'aaaaaaaa-2000-4000-8000-000000000002',
      $1, $3, 'api', 'update', true, 'failed', 'test', 1, now())`, [A, pending, failed]);
  try {
    for (const response of [
      await request(app).post('/api/v1/architecture/analyze').set(architectureAuth()).send({ ci_ids: [root] }),
      await request(app).get('/api/v1/architecture/business-services/t2-a/analysis').set(architectureAuth()),
    ]) {
      expect(response.status).toBe(200);
      expect(response.body.analysis.dependency_graph_summary).toMatchObject({
        total_dependencies: 1, circular_dependencies: 1,
      });
      expect(response.body.analysis.issues.find((issue: { issue_type: string }) =>
        issue.issue_type === 'circular_dependency').affected_cis).toEqual([root, valid, root]);
      expect(JSON.stringify(response.body.analysis)).not.toContain(pending);
      expect(JSON.stringify(response.body.analysis)).not.toContain(failed);
    }
  } finally {
    await sql.query("DELETE FROM ci_reconciliation_operations WHERE ci_id = ANY($1::text[])", [[pending, failed]]);
    await sql.query("DELETE FROM ci_business_service_mappings WHERE ci_id = $1", [root]);
    await sql.query("DELETE FROM cmdb.dim_ci WHERE ci_id = $1", [root]);
    await run('MATCH (ci:CI) WHERE ci.id IN $ids DETACH DELETE ci', { ids });
  }
});

it('architecture counts each owned neighbour once when two relationship types link every CI in a chain', async () => {
  const ids = Array.from({ length: 10 }, (_, index) => `t2-dual-${index}`);
  try {
    await run(`UNWIND $ids AS id CREATE (:CI {id:id, name:id, organization_id:$a})`, { ids, a: A });
    await run(`UNWIND range(0, size($ids)-2) AS index
      MATCH (from:CI {id:$ids[index]}), (to:CI {id:$ids[index+1]})
      CREATE (from)-[:DEPENDS_ON]->(to) CREATE (from)-[:USES]->(to)`, { ids });
    await syncOwnedDimension([ids[0]]);
    await sql.query(
      `INSERT INTO ci_business_service_mappings (ci_id, service_id, mapping_type)
       VALUES ($1, 't2-a', 'supports')`, [ids[0]]
    );
    for (const response of [
      await request(app).post('/api/v1/architecture/analyze').set(architectureAuth()).send({ ci_ids: [ids[0]] }),
      await request(app).get('/api/v1/architecture/business-services/t2-a/analysis').set(architectureAuth()),
    ]) {
      expect(response.status).toBe(200);
      expect(response.body.analysis.dependency_graph_summary.circular_dependencies).toBe(0);
      expect(response.body.analysis.dependency_graph_summary.max_depth).toBe(9);
    }
  } finally {
    await sql.query("DELETE FROM ci_business_service_mappings WHERE service_id = 't2-a' AND ci_id LIKE 't2-dual-%'");
    await run("MATCH (ci:CI) WHERE ci.id STARTS WITH 't2-dual-' DETACH DELETE ci");
  }
});

it('architecture stops an 11-edge ring at ten hops on both entry points', async () => {
  const ids = Array.from({ length: 11 }, (_, index) => `t2-depth-${index}`);
  const incoming = Array.from({ length: 3 }, (_, index) => `t2-depth-in-${index}`);
  try {
    await run(`UNWIND $ids AS id CREATE (:CI {id:id, name:id, organization_id:$a})`, { ids, a: A });
    await run(`UNWIND range(0, size($ids)-1) AS index
      MATCH (from:CI {id:$ids[index]}), (to:CI {id:$ids[(index+1) % size($ids)]})
      CREATE (from)-[:DEPENDS_ON]->(to)`, { ids });
    await run(`UNWIND $incoming AS id
      MATCH (root:CI {id:$root}) CREATE (:CI {id:id, name:id, organization_id:$a})-[:DEPENDS_ON]->(root)`,
      { incoming, root: ids[0], a: A });
    await syncOwnedDimension([ids[0]]);
    await sql.query(
      `INSERT INTO ci_business_service_mappings (ci_id, service_id, mapping_type)
       VALUES ($1, 't2-a', 'supports')`, [ids[0]]
    );

    for (const response of [
      await request(app).post('/api/v1/architecture/analyze').set(architectureAuth()).send({ ci_ids: [ids[0]] }),
      await request(app).get('/api/v1/architecture/business-services/t2-a/analysis').set(architectureAuth()),
    ]) {
      expect(response.status).toBe(200);
      expect(response.body.analysis.dependency_graph_summary).toMatchObject({
        circular_dependencies: 0, max_depth: 10,
      });
      expect(JSON.stringify(response.body.analysis)).not.toContain('t2-b');
    }
  } finally {
    await sql.query("DELETE FROM ci_business_service_mappings WHERE service_id = 't2-a' AND ci_id LIKE 't2-depth-%'");
    await run("MATCH (ci:CI) WHERE ci.id STARTS WITH 't2-depth-' DETACH DELETE ci");
  }
});

it('architecture GET caps distinct mapped CIs rather than repeated mapping types', async () => {
  const ids = Array.from({ length: 11 }, (_, index) => `t2-repeat-${index}`);
  try {
    await run(`UNWIND $ids AS id CREATE (:CI {id:id, name:id, organization_id:$a})`, { ids, a: A });
    await syncOwnedDimension(ids);
    await sql.query(
      `INSERT INTO ci_business_service_mappings (ci_id, service_id, mapping_type)
       SELECT id, 't2-a', mapping_type
       FROM unnest($1::text[]) AS id CROSS JOIN (VALUES ('hosts'), ('supports')) AS types(mapping_type)`, [ids]
    );
    const response = await request(app).get('/api/v1/architecture/business-services/t2-a/analysis').set(architectureAuth());
    expect(response.status).toBe(200);
    expect(response.body.analysis.dependency_graph_summary.total_cis).toBe(11);
  } finally {
    await sql.query("DELETE FROM ci_business_service_mappings WHERE service_id = 't2-a' AND ci_id LIKE 't2-repeat-%'");
    await run("MATCH (ci:CI) WHERE ci.id STARTS WITH 't2-repeat-' DETACH DELETE ci");
  }
});

it('architecture rejects over-cap GET mappings before graph work and preserves foreign-service 404', async () => {
  const ids = Array.from({ length: MAX_ARCHITECTURE_ROOTS + 1 }, (_, index) => `t2-mapped-${index}`);
  try {
    await syncOwnedDimension(ids);
    await sql.query(
      `INSERT INTO ci_business_service_mappings (ci_id, service_id, mapping_type)
       SELECT id, 't2-a', 'supports' FROM unnest($1::text[]) AS id`, [ids]
    );
    const session = jest.spyOn(graph, 'getSession');
    try {
      const response = await request(app).get('/api/v1/architecture/business-services/t2-a/analysis').set(architectureAuth());
      expect(response.status).toBe(503);
      expect(response.body).toEqual({ success: false, error: 'Architecture analysis resource limit exceeded' });
      expect(session).not.toHaveBeenCalled();
    } finally {
      session.mockRestore();
    }
    const foreign = await request(app).get('/api/v1/architecture/business-services/t2-b/analysis').set(architectureAuth());
    const missing = await request(app).get('/api/v1/architecture/business-services/t2-missing/analysis').set(architectureAuth());
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
  } finally {
    await sql.query("DELETE FROM ci_business_service_mappings WHERE service_id = 't2-a' AND ci_id LIKE 't2-mapped-%'");
  }
});

it('architecture denies any foreign, missing or NULL input before writing an analysis', async () => {
  const before = await sql.query('SELECT count(*)::integer AS total FROM architecture_analyses');
  for (const id of ['t2-b', 't2-null', 't2-missing']) {
    const result = await request(app).post('/api/v1/architecture/analyze').set(architectureAuth()).send({ ci_ids: ['t2-a', id] });
    expect(result.status).toBe(404);
    expect(result.body).toEqual({ success: false, error: 'Not Found', message: 'CI not found' });
  }
  const after = await sql.query('SELECT count(*)::integer AS total FROM architecture_analyses');
  expect(after.rows[0].total).toBe(before.rows[0].total);
});

it('architecture POST and business-service GET ignore cross-org cycles, database apps, fan-out and stale mappings', async () => {
  const ciIds = ['t2-arch-db', 't2-arch-cycle', 't2-arch-owned-cycle', 't2-arch-fan'];
  const post = () => request(app).post('/api/v1/architecture/analyze').set(architectureAuth()).send({ ci_ids: ciIds });
  const service = () => request(app).get('/api/v1/architecture/business-services/t2-a/analysis').set(architectureAuth());
  const visible = (analysis: any) => ({
    health: analysis.health_metrics,
    summary: analysis.dependency_graph_summary,
    issues: analysis.issues.map((issue: any) => ({
      type: issue.issue_type,
      description: issue.description,
      affected: [...issue.affected_cis].sort(),
      metrics: issue.metrics,
    })).sort((left: any, right: any) => left.type.localeCompare(right.type)),
  });
  try {
    await run(`
      CREATE (db:CI {id:'t2-arch-db', name:'architecture database', ci_type:'database', organization_id:$a})
      CREATE (app1:CI {id:'t2-arch-app1', ci_type:'application', organization_id:$a})
      CREATE (app2:CI {id:'t2-arch-app2', ci_type:'application', organization_id:$a})
      CREATE (app3:CI {id:'t2-arch-app3', ci_type:'application', organization_id:$a})
      CREATE (app1)-[:USES]->(db) CREATE (app2)-[:USES]->(db) CREATE (app3)-[:USES]->(db)
      CREATE (cycle:CI {id:'t2-arch-cycle', organization_id:$a})
      CREATE (ownCycle:CI {id:'t2-arch-owned-cycle', organization_id:$a})
      CREATE (ownNext:CI {id:'t2-arch-owned-next', organization_id:$a})
      CREATE (ownCycle)-[:DEPENDS_ON]->(ownNext) CREATE (ownNext)-[:DEPENDS_ON]->(ownCycle)
      CREATE (fan:CI {id:'t2-arch-fan', organization_id:$a})
      CREATE (leaf:CI {id:'t2-arch-owned-leaf', organization_id:$a})
      CREATE (fan)-[:DEPENDS_ON]->(leaf)
    `, { a: A });
    await syncOwnedDimension(ciIds);
    await sql.query(
      `INSERT INTO ci_business_service_mappings (ci_id, service_id, mapping_type)
       SELECT ci_id, 't2-a', 'supports' FROM unnest($1::text[]) AS ci_id`,
      [ciIds]
    );
    const beforePost = await post();
    const beforeGet = await service();
    for (const result of [beforePost, beforeGet]) {
      expect(result.status).toBe(200);
      expect(result.body.analysis.issues.some((issue: { issue_type: string }) =>
        issue.issue_type === 'circular_dependency')).toBe(true);
      const shared = result.body.analysis.issues.find((issue: { issue_type: string }) =>
        issue.issue_type === 'shared_database');
      expect(Number(shared.metrics.shared_by_count.low ?? shared.metrics.shared_by_count)).toBe(3);
      expect([...shared.affected_cis].sort()).toEqual([
        't2-arch-db', 't2-arch-app1', 't2-arch-app2', 't2-arch-app3',
      ].sort());
    }
    await run(`
      MATCH (db:CI {id:'t2-arch-db'}), (cycle:CI {id:'t2-arch-cycle'}), (fan:CI {id:'t2-arch-fan'})
      CREATE (foreignApp:CI {id:'t2-arch-foreign-app', ci_type:'application', organization_id:$b})
      CREATE (foreignCycle:CI {id:'t2-arch-foreign-cycle', organization_id:$b})
      CREATE (foreignLeaf:CI {id:'t2-arch-foreign-leaf', organization_id:$b})
      CREATE (through:CI {id:'t2-arch-owned-through', organization_id:$a})
      CREATE (foreignApp)-[:USES]->(db)
      CREATE (cycle)-[:DEPENDS_ON]->(foreignCycle)
      CREATE (foreignCycle)-[:DEPENDS_ON]->(cycle)
      CREATE (fan)-[:DEPENDS_ON]->(foreignLeaf)
      CREATE (foreignLeaf)-[:DEPENDS_ON]->(through)
    `, { a: A, b: B });
    await sql.query(
      `INSERT INTO ci_business_service_mappings (ci_id, service_id, mapping_type)
       VALUES ('t2-arch-foreign-app', 't2-a', 'supports')`
    );
    for (const [route, baseline] of [[post, beforePost], [service, beforeGet]] as const) {
      const result = await route();
      expect(result.status).toBe(200);
      expect(JSON.stringify(result.body.analysis)).not.toContain('t2-arch-foreign');
      expect(visible(result.body.analysis)).toEqual(visible(baseline.body.analysis));
    }
  } finally {
    await sql.query("DELETE FROM ci_business_service_mappings WHERE service_id = 't2-a' AND ci_id LIKE 't2-arch-%'");
    await run("MATCH (ci:CI) WHERE ci.id STARTS WITH 't2-arch-' DETACH DELETE ci");
  }
});

it('TBM sums two same-cost CIs once each despite multipath, excluding foreign and NULL costs', async () => {
  for (const path of ['by-service/t2-a', 'by-capability/t2-cap']) {
    const result = await request(app).get(`/api/v1/tbm/costs/${path}`).set(auth('a'));
    expect(result.status).toBe(200);
    expect(result.body.data.totalMonthlyCost).toBe(200);
    expect(result.body.data.ciCount).toBe(2);
  }
  const foreign = await request(app).get('/api/v1/tbm/costs/by-service/t2-b').set(auth('a'));
  const missing = await request(app).get('/api/v1/tbm/costs/by-service/t2-missing').set(auth('a'));
  expect(foreign.body).toEqual(missing.body);
  // This source resolver is intentionally not mounted in production.
  const context: GraphQLContext = {
    _neo4jClient: graph,
    _loaders: { _ciLoader: null, _relationshipLoader: null, _dependentLoader: null },
    user: { _userId: 'a', _username: 'alice', _role: 'operator', _type: 'access', _organizationId: A },
  };
  const service = await tbmResolvers.Query.costsByBusinessService(null, { id: 't2-a' }, context);
  const capability = await tbmResolvers.Query.costsByCapability(null, { id: 't2-cap' }, context);
  expect(service).toMatchObject({ totalMonthlyCost: 200, ciCount: 2, towers: ['compute'] });
  expect(capability).toMatchObject({
    totalMonthlyCost: 200, ciCount: 2,
    costByTower: [{ tower: 'compute', totalCost: 200, ciCount: 2 }],
  });
});

it('org-less authenticated callers fail before any graph or SQL work on all T2 paths', async () => {
  const sessionSpy = jest.spyOn(graph, 'getSession');
  const sqlSpy = jest.spyOn(sql, 'query');
  for (const response of [
    await request(app).get('/api/v1/relationships').set(auth('none')),
    await request(app).get('/api/v1/relationships/type/DEPENDS_ON').set(auth('none')),
    await request(app).post('/api/v1/relationships').set(auth('none'))
      .send({ from_id: 't2-a', to_id: 't2-a2', type: 'DEPENDS_ON' }),
    await request(app).delete('/api/v1/relationships?from_id=t2-a&to_id=t2-a2&type=DEPENDS_ON').set(auth('none')),
    await search('none', 'advanced', { query: 'tenant' }),
    await search('none', 'relationships', { ci_type: 'server', relationship_type: 'DEPENDS_ON', related_ci_type: 'server' }),
    await request(app).get('/api/v1/search/orphaned').set(auth('none')),
    await search('none', 'fulltext', { query: 'tenant' }),
    await match('none', 'shared'),
    await request(app).post('/api/v1/architecture/analyze').set(auth('none')).send({ ci_ids: ['t2-a'] }),
    await request(app).get('/api/v1/tbm/costs/by-service/t2-a').set(auth('none')),
    await request(app).get('/api/v1/tbm/costs/by-capability/t2-cap').set(auth('none')),
  ]) expect(response.status).toBe(403);
  const graphql = await findMatches('none', 'shared');
  expect(graphql.body.errors[0].extensions.code).toBe('FORBIDDEN');
  expect(sessionSpy).not.toHaveBeenCalled();
  expect(sqlSpy).not.toHaveBeenCalled();
});
