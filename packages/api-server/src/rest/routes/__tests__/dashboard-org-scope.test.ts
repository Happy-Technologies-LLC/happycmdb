// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Tenant scoping for /api/v1/dashboards/*, exercised through the real
 * dashboardRoutes, DashboardController and DashboardService behind the real
 * AuthMiddleware / AuthService (JWT verification), mounted at the production path.
 *
 * Business-service ownership SQL runs on PGlite hosted in a forked child
 * process (fixtures/pglite-host.cjs) with the dim_business_services DDL read
 * verbatim from 001_complete_schema.sql plus
 * 008_business_service_organization_scope.sql.
 *
 * Neo4j is a recording session over an in-memory graph of :CI nodes from two
 * organizations plus one with no organization, and :BusinessService nodes.
 * The fake honors the tenant predicates on each CI matched by a statement.
 */

import { fork } from 'child_process';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import express from 'express';
import request from 'supertest';
import neo4j from 'neo4j-driver';

// Placeholder config so loadConfig() validates; no Neo4j/Redis/PostgreSQL server is contacted.
// The signing secret is generated per run in memory; no literal credential.
Object.assign(process.env, {
  JWT_SECRET: randomBytes(32).toString('hex'),
  NEO4J_URI: 'bolt://127.0.0.1:1', NEO4J_USERNAME: 'unused', NEO4J_PASSWORD: 'unused',
  POSTGRES_HOST: '127.0.0.1', POSTGRES_DB: 'unused', POSTGRES_USER: 'unused', POSTGRES_PASSWORD: 'unused',
  REDIS_HOST: '127.0.0.1', KAFKA_CLIENT_ID: 'unused', KAFKA_GROUP_ID: 'unused',
});

const host = fork(join(__dirname, 'fixtures/pglite-host.cjs'), [], { serialization: 'advanced' });
let nextId = 0;
const pending = new Map<number, { resolve: (rows: unknown[]) => void; reject: (e: Error) => void }>();
host.on('message', ({ id, rows, error, code }: { id: number; rows: unknown[]; error?: string; code?: string }) => {
  const p = pending.get(id)!;
  pending.delete(id);
  if (error === undefined) p.resolve(rows);
  else p.reject(Object.assign(new Error(error), { code }));
});
function send(op: 'exec' | 'query', sql: string, params: unknown[] = []): Promise<unknown[]> {
  const id = nextId++;
  const { promise, resolve, reject } = Promise.withResolvers<unknown[]>();
  pending.set(id, { resolve, reject });
  host.send({ id, op, sql, params });
  return promise;
}

// Every data access is counted: Postgres through the client or its pool, Neo4j per Cypher run.
let pgQueries = 0;
const pgQuery = async (sql: string, params: unknown[] = []) => {
  pgQueries++;
  return { rows: await send('query', sql, params) };
};
// Plain functions (not jest.fn): the unit config resets mock implementations.
const pgClient = { query: pgQuery, pool: { query: pgQuery } };

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

// ---------------------------------------------------------------------------
// In-memory graph and recording Neo4j session
// ---------------------------------------------------------------------------

type Props = Record<string, unknown>;
interface FakeCI { id: string; organizationId?: string; cost: number; provider: string; status: string }
const FAKE_CIS: FakeCI[] = [
  // Org A: the CI behind its owned business service, plus three more.
  { id: 'bs-a-app', organizationId: ORG_A, cost: 100, provider: 'aws', status: 'active' },
  { id: 'a-web', organizationId: ORG_A, cost: 50, provider: 'azure', status: 'active' },
  { id: 'a-hidden', organizationId: ORG_A, cost: 0, provider: 'aws', status: 'active' },
  { id: 'a-retired', organizationId: ORG_A, cost: 1, provider: 'gcp', status: 'retired' },
  // Org B, including the CI behind B's business service.
  { id: 'bs-b-app', organizationId: ORG_B, cost: 7000, provider: 'aws', status: 'active' },
  { id: 'b-secret', organizationId: ORG_B, cost: 9000, provider: 'gcp', status: 'active' },
  // Not yet backfilled: belongs to no organization.
  { id: 'no-org', cost: 3000, provider: 'aws', status: 'active' },
];
// Node properties as Neo4j stores them (no organization_id property when unset).
const CIS: Props[] = FAKE_CIS.map(c => ({
  id: c.id, name: `${c.id} name`, type: 'server', status: c.status, environment: 'production',
  discovery_provider: c.provider,
  tbm_monthly_cost: c.cost, tbm_resource_tower: 'compute',
  bsm_business_criticality: 'tier_1', bsm_customer_facing: true,
  ...(c.organizationId === undefined ? {} : { organization_id: c.organizationId }),
}));
// bs-a-app - a-web (same org); bs-a-app - b-secret - a-hidden (A, reachable only through B).
const EDGES: Array<{ from: string; to: string }> = [
  { from: 'bs-a-app', to: 'a-web' },
  { from: 'bs-a-app', to: 'b-secret' },
  { from: 'b-secret', to: 'a-hidden' },
];
const A_ACTIVE = FAKE_CIS.filter(c => c.organizationId === ORG_A && c.status === 'active');
const A_ACTIVE_COST = A_ACTIVE.reduce((sum, c) => sum + c.cost, 0);
// :BusinessService nodes (FD-16 c). Org A owns bs-hijack, bs-orphan and bs-a-nodeless in
// Postgres, but bs-hijack's node is org B's, bs-orphan's node has no organization and
// bs-a-nodeless has no node at all.
const BUSINESS_SERVICE_NODES: Props[] = [
  { id: 'bs-a-app', organization_id: ORG_A },
  { id: 'bs-b-app', organization_id: ORG_B },
  { id: 'bs-hijack', organization_id: ORG_B },
  { id: 'bs-orphan' },
];

type Params = Record<string, unknown>;
interface FakeRecord { get(key: string): unknown }
const cypherRuns: Array<{ query: string; params: Params; config?: { timeout: number } }> = [];
const transferredCIs: number[] = [];
const int = (n: number) => neo4j.int(n);
const record = (fields: Record<string, unknown>): FakeRecord => ({ get: (key: string) => fields[key] });
const node = (props: Props) => ({ labels: ['CI'], properties: props });
const byId = (id: string) => CIS.find(c => c['id'] === id);

/**
 * Evaluates a Cypher WHERE predicate against one :CI node: `ci.prop`, `$param` and literal operands,
 * `=`, `IN`, NOT, AND, OR and parentheses. Anything else throws, so a statement is never silently
 * treated as filtered. The tenant boundary of a statement this models is its semantics, not its text.
 */
function evalWhere(predicate: string, props: Props, params: Params): boolean {
  const tokens = predicate.match(/\$\w+|ci\.\w+|'[^']*'|\(|\)|=|\w+/g) ?? [];
  const keyword = () => tokens[pos]?.toUpperCase();
  let pos = 0;
  const operand = (): unknown => {
    const token = tokens[pos++] ?? '';
    if (token.startsWith('$')) return params[token.slice(1)];
    if (token.startsWith('ci.')) return props[token.slice(3)];
    if (token.startsWith("'")) return token.slice(1, -1);
    if (/^(true|false)$/i.test(token)) return token.toLowerCase() === 'true';
    throw new Error(`fake Neo4j: unmodelled WHERE operand '${token}' in: ${predicate}`);
  };
  const term = (): unknown => {
    if (keyword() === '(') {
      pos++;
      const inner = disjunction();
      if (tokens[pos++] !== ')') throw new Error(`fake Neo4j: unbalanced parentheses in: ${predicate}`);
      return inner;
    }
    if (keyword() === 'NOT') { pos++; return !term(); }
    const left = operand();
    if (keyword() === '=') { pos++; const right = operand(); return left != null && left === right; }
    if (keyword() === 'IN') { pos++; return (operand() as unknown[]).includes(left); }
    return left;
  };
  const conjunction = (): unknown => {
    let value = term();
    while (keyword() === 'AND') { pos++; const right = term(); value = value === true && right === true; }
    return value;
  };
  const disjunction = (): unknown => {
    let value = conjunction();
    while (keyword() === 'OR') { pos++; const right = conjunction(); value = value === true || right === true; }
    return value;
  };
  const result = disjunction();
  if (pos !== tokens.length) throw new Error(`fake Neo4j: unmodelled WHERE syntax in: ${predicate}`);
  return result === true;
}

function run(rawQuery: string, params: Params): FakeRecord[] {
  const query = rawQuery.replace(/\s+/g, ' ').trim();
  const sameOrg = (props: Props) => props['organization_id'] === params['organizationId'];

  if (query.startsWith('OPTIONAL MATCH (bs:BusinessService {id: $serviceId})')) {
    // `WITH collect(bs) AS nodes RETURN all(b IN nodes WHERE b.organization_id = $organizationId)`;
    // without the node-org predicate, any existing node is allowed whoever owns it.
    const props = BUSINESS_SERVICE_NODES.find(p => p['id'] === params['serviceId']);
    const checksOrg = query.includes('RETURN all(b IN nodes WHERE b.organization_id = $organizationId) AS allowed');
    return [record({ allowed: props === undefined || !checksOrg || sameOrg(props) })];
  }
  if (query.startsWith('MATCH (ci:CI {id: $serviceId})')) {
    const ci = byId(params['serviceId'] as string);
    return ci && (!query.includes('ci.organization_id = $organizationId') || sameOrg(ci))
      ? [record({ ci: node(ci) })] : [];
  }
  if (query.startsWith('UNWIND $frontier AS sourceId')) {
    const rowLimit = (params['rowLimit'] as { toNumber: () => number }).toNumber();
    return (params['frontier'] as string[]).flatMap(sourceId => {
      const source = byId(sourceId);
      if (!source || (query.includes('source.organization_id = $organizationId') && !sameOrg(source))) return [];
      return EDGES.flatMap((edge, index) => {
        const related = byId(edge.from === sourceId ? edge.to : edge.to === sourceId ? edge.from : '');
        if (!related || (query.includes('related.organization_id = $organizationId') && !sameOrg(related))) return [];
        return [record({
          related: node(related), relationshipId: String(index),
          fromId: edge.from, toId: edge.to, relationshipType: 'DEPENDS_ON',
        })];
      });
    }).slice(0, rowLimit);
  }

  if (!query.startsWith('MATCH (ci:CI)')) throw new Error(`fake Neo4j: unmodelled statement: ${query}`);
  const identityLookup = query.match(/^MATCH \(ci:CI\) WHERE (.+) RETURN ci\.id AS id, ci\.name AS name, ci\.type AS type$/);
  if (identityLookup) {
    return CIS.filter(props => evalWhere(identityLookup[1]!, props, params))
      .map(ci => record({ id: ci['id'], name: ci['name'], type: ci['type'] }));
  }
  const matched = CIS.filter(props =>
    (!query.includes('ci.organization_id = $organizationId') || sameOrg(props)) &&
    (!query.includes("ci.status = 'active'") || props['status'] === 'active') &&
    (!query.includes('ci.id = $serviceId') || props['id'] === params['serviceId'])
  );

  if (query.includes('WITH ci.status AS status, count(ci) AS count')) {
    const statuses = [...new Set(matched.map(props => props['status'] as string))];
    return statuses.map(status => {
      const group = matched.filter(props => props['status'] === status);
      return record({ status, count: int(group.length), sampleCIs: group.slice(0, 5).map(node) });
    }).slice(0, 101);
  }
  if (query.includes('RETURN capability, sum(monthlyCost) AS totalCost, count(monthlyCost) AS costedCIs')) {
    const groups = new Map<string, { cost: number; costed: number }>();
    for (const ci of matched) {
      const tower = (ci['tbm_capability_tower'] || ci['tbm_resource_tower'] || 'Uncategorized') as string;
      const group = groups.get(tower) ?? { cost: 0, costed: 0 };
      if (typeof ci['tbm_monthly_cost'] === 'number') { group.cost += ci['tbm_monthly_cost']; group.costed++; }
      groups.set(tower, group);
    }
    return [...groups].sort(([a], [b]) => a.localeCompare(b)).slice(0, 101)
      .map(([capability, { cost, costed }]) => record({
        capability, totalCost: int(cost), costedCIs: int(costed),
      }));
  }
  if (query.includes('RETURN count(ci) AS totalCIs')) {
    return [record({ totalCIs: int(matched.length) })];
  }
  if (query.includes('AS tier_1,')) {
    const counts = Object.fromEntries(['tier_1', 'tier_2', 'tier_3', 'tier_4'].map(tier =>
      [tier, int(matched.filter(ci => ci['bsm_business_criticality'] === tier).length)]));
    return [record(counts)];
  }
  if (query.includes('AS criticality')) {
    return matched.filter(ci => (params['criticalTiers'] as string[]).includes(ci['bsm_business_criticality'] as string))
      .sort((a, b) => String(a['id']).localeCompare(String(b['id']))).slice(0, 10).map(ci => record({
        id: ci['id'], name: ci['name'], type: ci['type'], criticality: ci['bsm_business_criticality'],
      }));
  }
  if (query.includes('AS id, ci.name AS name, ci.tbm_monthly_cost AS monthlyCost') && query.includes('ci.tbm_monthly_cost > 0')) {
    return matched.filter(ci => (ci['tbm_monthly_cost'] as number) > 0)
      .sort((a, b) => ((b['tbm_monthly_cost'] as number) - (a['tbm_monthly_cost'] as number))
        || String(a['id']).localeCompare(String(b['id']))).slice(0, 10)
      .map(ci => record({ id: ci['id'], name: ci['name'], monthlyCost: int(ci['tbm_monthly_cost'] as number) }));
  }
  if (query.includes('ci.bsm_customer_facing = true')) {
    return matched.filter(ci => ci['bsm_customer_facing'] === true)
      .sort((a, b) => String(a['id']).localeCompare(String(b['id']))).slice(0, 5)
      .map(ci => record({
        id: ci['id'], name: ci['name'],
        monthlyCost: typeof ci['tbm_monthly_cost'] === 'number' ? int(ci['tbm_monthly_cost']) : null,
      }));
  }
  if (query.includes('AS cloudCost')) {
    const costed = matched.filter(ci => typeof ci['tbm_monthly_cost'] === 'number');
    const sum = (rows: Props[]) => rows.reduce((total, ci) => total + (ci['tbm_monthly_cost'] as number), 0);
    return [record({
      totalCost: int(sum(costed)),
      costedCIs: int(costed.length),
      cloudCost: int(sum(costed.filter(ci => ['aws', 'azure', 'gcp'].includes(ci['discovery_provider'] as string)))),
    })];
  }
  throw new Error(`fake Neo4j: unmodelled statement: ${query}`);
}

let neo4jErrorCode: string | null = null;

const neo4jSession = {
  run: async (query: string, params: Params = {}, config?: { timeout: number }) => {
    cypherRuns.push({ query, params, config });
    if (neo4jErrorCode) throw Object.assign(new Error('graph failure details are not public'), { code: neo4jErrorCode });
    const records = run(query, params);
    for (const row of records) {
      for (const key of ['cis', 'sampleCIs']) {
        const cis = row.get(key);
        if (Array.isArray(cis)) transferredCIs.push(cis.length);
      }
    }
    return { records };
  },
  close: async () => undefined,
};

jest.mock('@cmdb/database', () => ({
  getPostgresClient: () => pgClient,
  getNeo4jClient: () => ({ getSession: () => neo4jSession }),
  getAuditService: () => ({}),
  CITraversalLimitError: class extends Error {},
  MAX_CI_TRAVERSAL_NODES: 100,
  MAX_CI_TRAVERSAL_WORK: 400,
}));

// bcrypt's native binding is only used for password hashing/login, never on token verification.
jest.mock('bcrypt', () => ({}));

// Users as the Neo4j store returns them; the org is a user attribute, never a request input.
const USERS: Record<string, { _id: string; _username: string; _role: string; _enabled: boolean; _organizationId?: string }> = {
  'user-a': { _id: 'user-a', _username: 'alice', _role: 'admin', _enabled: true, _organizationId: ORG_A },
  'user-b': { _id: 'user-b', _username: 'bob', _role: 'admin', _enabled: true, _organizationId: ORG_B },
  'user-none': { _id: 'user-none', _username: 'nora', _role: 'admin', _enabled: true },
  'user-bad': { _id: 'user-bad', _username: 'bart', _role: 'admin', _enabled: true, _organizationId: 'not-a-uuid' },
};

jest.mock('../../../auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({
    findUserById: async (userId: string) => USERS[userId] ??
      (userId.startsWith('user-a-') ? { ...USERS['user-a']!, _id: userId } : null),
    findApiKeyByKey: async () => null,
    updateApiKeyLastUsed: async () => undefined,
  })),
}));

// Imported after mocks are registered (jest hoists jest.mock).
import { loadConfig } from '@cmdb/common';
import { JWTService } from '../../../auth/jwt.service';
import { getAuthMiddleware } from '../../../auth/auth-bootstrap';
import type { UserRole } from '../../../auth/types';
import { dashboardRoutes } from '../dashboard.routes';

const MIGRATIONS = join(__dirname, '../../../../../database/src/postgres/migrations');

function baseDdl(): string {
  const sql = readFileSync(join(MIGRATIONS, '001_complete_schema.sql'), 'utf8');
  return ['dim_business_services', 'itil_incidents', 'itil_changes'].map(table => {
    const match = sql.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`));
    if (!match) throw new Error(`DDL for ${table} not found in 001_complete_schema.sql`);
    return match[0];
  }).join('\n') + `
-- 035_itil_record_ownership adds the owner column (its DO block also needs itil_baselines).
ALTER TABLE itil_incidents ADD COLUMN organization_id uuid;
ALTER TABLE itil_changes ADD COLUMN organization_id uuid;`;
}

const SEED = `
INSERT INTO dim_business_services (service_id, name, service_classification, tbm_tower, business_criticality, operational_status, organization_id) VALUES
  ('bs-a-app', 'A App', 'application', 'application', 'high', 'active', '${ORG_A}'),
  ('bs-hijack', 'A Claims B Node', 'application', 'application', 'high', 'active', '${ORG_A}'),
  ('bs-orphan', 'A Claims Orphan Node', 'application', 'application', 'high', 'active', '${ORG_A}'),
  ('bs-a-nodeless', 'A Without Node', 'application', 'application', 'high', 'active', '${ORG_A}'),
  ('bs-b-app', 'B Secret App', 'application', 'application', 'medium', 'active', '${ORG_B}');

INSERT INTO itil_incidents (incident_number, title, impact, urgency, priority, affected_ci_id, assigned_group, status,
    reported_at, resolved_at, reported_by, organization_id) VALUES
  ('INC-A1', 'A p3 open', 'medium', 'medium', 3, 'a-web', NULL, 'in_progress', now() - interval '5 hours', NULL, 'alice', '${ORG_A}'),
  ('INC-A2', 'A p1 open', 'critical', 'critical', 1, 'bs-a-app', 'DBA', 'new', now() - interval '2 days', NULL, 'alice', '${ORG_A}'),
  ('INC-A3', 'A resolved', 'low', 'low', 4, 'a-web', NULL, 'resolved', now() - interval '3 days', now() - interval '3 days' + interval '60 minutes', 'alice', '${ORG_A}'),
  ('INC-A4', 'A resolved', 'low', 'low', 4, 'a-web', NULL, 'closed', now() - interval '4 days', now() - interval '4 days' + interval '120 minutes', 'alice', '${ORG_A}'),
  ('INC-A5', 'A old', 'low', 'low', 4, 'a-web', NULL, 'closed', now() - interval '200 days', now() - interval '200 days' + interval '999 minutes', 'alice', '${ORG_A}'),
  ('INC-A6', 'A foreign ci id', 'low', 'low', 5, 'b-secret', NULL, 'resolved', now() - interval '1 day', NULL, 'alice', '${ORG_A}'),
  ('INC-A7', 'A opened in error', 'low', 'low', 5, 'a-web', NULL, 'cancelled', now() - interval '1 day', NULL, 'alice', '${ORG_A}'),
  ('INC-B1', 'B secret open', 'critical', 'critical', 1, 'b-secret', 'B Team', 'new', now() - interval '2 hours', NULL, 'bob', '${ORG_B}'),
  ('INC-B2', 'B secret open', 'critical', 'critical', 1, 'a-web', 'B Team', 'new', now() - interval '1 hour', NULL, 'bob', '${ORG_B}');
INSERT INTO itil_incidents (incident_number, title, impact, urgency, priority, affected_ci_id, status, reported_by)
  VALUES ('INC-NULL', 'legacy owner-less open', 'low', 'low', 1, 'a-web', 'new', 'legacy');

INSERT INTO itil_changes (change_number, title, change_type, status, scheduled_start, affected_ci_ids, assigned_to,
    risk_assessment, requested_by, organization_id) VALUES
  ('CHG-A1', 'A later', 'normal', 'scheduled', now() + interval '2 days', ARRAY['a-web'], NULL, '{"risk_level":"high"}', 'alice', '${ORG_A}'),
  ('CHG-A2', 'A running', 'emergency', 'in_progress', now() - interval '1 hour', ARRAY['bs-a-app','a-web'], 'alice', '{"risk_level":"low"}', 'alice', '${ORG_A}'),
  ('CHG-A3', 'A draft', 'normal', 'draft', NULL, ARRAY[]::text[], NULL, '{"risk_level":"low"}', 'alice', '${ORG_A}'),
  ('CHG-A4', 'A done', 'normal', 'closed', NULL, ARRAY[]::text[], NULL, '{"risk_level":"low"}', 'alice', '${ORG_A}'),
  ('CHG-B1', 'B secret', 'normal', 'in_progress', now(), ARRAY['b-secret'], NULL, '{"risk_level":"low"}', 'bob', '${ORG_B}');
INSERT INTO itil_changes (change_number, title, change_type, status, requested_by)
  VALUES ('CHG-NULL', 'legacy owner-less', 'normal', 'in_progress', 'legacy');`;

const jwt = new JWTService(loadConfig().auth.jwt);
const bearer = (userId: string, organizationId?: string) => {
  const user = USERS[userId] ?? USERS['user-a']!;
  return {
    Authorization: `Bearer ${jwt.generateAccessToken(userId, user._username, user._role as UserRole, organizationId, 0, Math.floor(Date.now() / 1000))}`,
  };
};
let AS_A = bearer('user-a', ORG_A);

const app = express();
app.use(express.json());
app.use('/api/v1', getAuthMiddleware().authenticate());
app.use('/api/v1/dashboards', dashboardRoutes);

/** The tile bucket org A sees: its four seeded services by name, health unknown, none of org B's. */
const A_SERVICE_TILES = {
  businessUnit: 'All business services',
  businessServices: [
    { serviceId: 'bs-a-app', serviceName: 'A App', healthScore: null, status: 'active' },
    { serviceId: 'bs-hijack', serviceName: 'A Claims B Node', healthScore: null, status: 'active' },
    { serviceId: 'bs-orphan', serviceName: 'A Claims Orphan Node', healthScore: null, status: 'active' },
    { serviceId: 'bs-a-nodeless', serviceName: 'A Without Node', healthScore: null, status: 'active' },
  ],
};

// Request-supplied org hints that must never reach a query.
const SPOOF = `organization_id=${ORG_B}&organizationId=${ORG_B}`;

/**
 * Every (x:CI) pattern of every recorded statement is bound to the token org.
 * Returns the offending (statement, variable) pairs.
 */
function unscopedCIMatches(expectedOrg = ORG_A, runs = cypherRuns): string[] {
  return runs.flatMap(({ query, params }) => {
    const variables = [...query.matchAll(/\((\w+):CI\b/g)].map(m => m[1]!);
    const unscoped = variables.filter(v => !query.includes(`${v}.organization_id = $organizationId`));
    if (variables.length > 0 && params['organizationId'] !== expectedOrg) unscoped.push('$organizationId param');
    return unscoped.map(v => `${v} in: ${query.replace(/\s+/g, ' ').trim()}`);
  });
}

beforeAll(async () => {
  await send('exec', baseDdl());
  await send('exec', `BEGIN;\n${readFileSync(join(MIGRATIONS, '008_business_service_organization_scope.sql'), 'utf8')}\nCOMMIT;`);
  await send('exec', SEED);
});

afterAll(() => {
  host.kill();
});

let principalOrdinal = 0;
beforeEach(() => { AS_A = bearer(`user-a-${++principalOrdinal}`, ORG_A); });
beforeEach(() => {
  pgQueries = 0;
  cypherRuns.length = 0;
  transferredCIs.length = 0;
  neo4jErrorCode = null;
});

describe('GET /api/v1/dashboards/business-service/:serviceId', () => {
  it('business-service dashboard for a foreign service is 404 and runs no Cypher', async () => {
    const foreign = await request(app).get('/api/v1/dashboards/business-service/bs-b-app').set(AS_A);
    const foreignQuery = await request(app).get('/api/v1/dashboards/business-service?serviceId=bs-b-app').set(AS_A);
    const repeated = await request(app).get('/api/v1/dashboards/business-service?serviceId=bs-a-app&serviceId=bs-b-app').set(AS_A);
    // A CI of org A that is not a business service it owns in Postgres.
    const graphOnly = await request(app).get('/api/v1/dashboards/business-service/a-web').set(AS_A);
    const missing = await request(app).get('/api/v1/dashboards/business-service/bs-missing').set(AS_A);

    expect(missing.status).toBe(404);
    for (const res of [foreign, foreignQuery, repeated, graphOnly]) {
      expect(res.status).toBe(404);
      expect(res.text).toBe(missing.text);
    }
    expect(foreign.text).not.toContain('bs-b-app');
    expect(cypherRuns).toEqual([]);
  });

  it('business-service dashboard is 404 for a foreign-org node', async () => {
    // Postgres ownership passes for bs-hijack and bs-orphan; their nodes are not org A's.
    const hijack = await request(app).get('/api/v1/dashboards/business-service/bs-hijack').set(AS_A);
    const hijackQuery = await request(app).get('/api/v1/dashboards/business-service?serviceId=bs-hijack').set(AS_A);
    const orphan = await request(app).get('/api/v1/dashboards/business-service/bs-orphan').set(AS_A);
    const missing = await request(app).get('/api/v1/dashboards/business-service/bs-missing').set(AS_A);

    for (const res of [hijack, hijackQuery, orphan]) {
      expect(res.status).toBe(404);
      expect(res.text).toBe(missing.text);
    }
    // Each owned id ran only the node gate, bound to the token org; no CI was read.
    expect(cypherRuns.map(run => run.params)).toEqual([
      { serviceId: 'bs-hijack', organizationId: ORG_A },
      { serviceId: 'bs-hijack', organizationId: ORG_A },
      { serviceId: 'bs-orphan', organizationId: ORG_A },
    ]);

    // An owned service with no :BusinessService node keeps its CI-only dashboard.
    const nodeless = await request(app).get('/api/v1/dashboards/business-service/bs-a-nodeless').set(AS_A);
    expect(nodeless.status).toBe(200);
  });

  it("business-service dashboard tiles, Cypher and dependency traversal stay inside the caller org", async () => {
    const own = await request(app).get(`/api/v1/dashboards/business-service/bs-a-app?${SPOOF}`).set(AS_A);
    const all = await request(app).get('/api/v1/dashboards/business-service').set(AS_A);

    expect(own.status).toBe(200);
    expect(all.status).toBe(200);
    // HAP-1921 K5: the tiles list every service of the token org (spoofed org hints ignored) and none of
    // org B's, in one honest bucket (no business-unit column exists), with health unknown and said so.
    // Org A's admission window is saturated by this file, so these ride on the reads above.
    for (const res of [own, all]) {
      expect(res.body.data.serviceHealth).toEqual([A_SERVICE_TILES]);
      expect(JSON.stringify(res.body.data.serviceHealth)).not.toMatch(/bs-b-app|B Secret App/);
      expect(res.body.data.unavailable).toContain('serviceHealth');
    }
    const overviewB = await request(app).get('/api/v1/dashboards/business-service').set(bearer('user-b', ORG_B));
    expect(overviewB.status).toBe(200);
    expect(overviewB.body.data.serviceHealth).toEqual([{
      businessUnit: 'All business services',
      businessServices: [{ serviceId: 'bs-b-app', serviceName: 'B Secret App', healthScore: null, status: 'active' }],
    }]);
    // a-hidden is in org A but only reachable through org B's b-secret.
    expect(own.body.data.serviceDependencies.nodes.map((n: { id: string }) => n.id).sort()).toEqual(['a-web', 'bs-a-app']);
    expect(own.body.data.serviceDependencies.edges.map(
      (edge: { from: string; to: string }) => ({ from: edge.from, to: edge.to })
    )).toEqual([{ from: 'bs-a-app', to: 'a-web' }]);
    // The graph holds no CI health state, so no health score or impact is invented.
    expect(own.body.data.serviceDependencies.nodes.map((n: { healthScore: unknown }) => n.healthScore)).toEqual([null, null]);
    expect(own.body.data.serviceDependencies.edges.map((e: { healthImpact: unknown }) => e.healthImpact)).toEqual([null]);
    expect(unscopedCIMatches()).toEqual([]);
  });
  it('an organization over the 500-tile bound gets 503 on the overview and on a selected service, not 500', async () => {
    const ORG_BIG = '44444444-4444-4444-8444-444444444444';
    USERS['user-big'] = { _id: 'user-big', _username: 'bigsby', _role: 'admin', _enabled: true, _organizationId: ORG_BIG };
    const AS_BIG = bearer('user-big', ORG_BIG);
    await send('exec', `INSERT INTO dim_business_services (service_id, name, service_classification, tbm_tower, business_criticality, operational_status, organization_id)
      SELECT 'bs-c-' || n, 'C Service ' || n, 'application', 'application', 'low', 'active', '${ORG_BIG}' FROM generate_series(1, 501) AS n`);
    try {
      const overview = await request(app).get('/api/v1/dashboards/business-service').set(AS_BIG);
      const selected = await request(app).get('/api/v1/dashboards/business-service/bs-c-1').set(AS_BIG);
      for (const res of [overview, selected]) {
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ success: false, error: 'Dashboard aggregate resource limit exceeded' });
      }
      // Exactly at the bound the list is served in full.
      await send('exec', `DELETE FROM dim_business_services WHERE service_id = 'bs-c-501'`);
      const atBound = await request(app).get('/api/v1/dashboards/business-service').set(AS_BIG);
      expect(atBound.status).toBe(200);
      expect(atBound.body.data.serviceHealth[0].businessServices).toHaveLength(500);
    } finally {
      await send('exec', `DELETE FROM dim_business_services WHERE organization_id = '${ORG_BIG}'`);
    }
  });

  it('returns a null-health payload for over 100 owned active CIs without querying Neo4j', async () => {
    const baseline = CIS.length;
    try {
      const small = await request(app).get('/api/v1/dashboards/business-service').set(AS_A);
      expect(small.status).toBe(200);
      expect(small.body.data.serviceHealth).toEqual([A_SERVICE_TILES]);
      expect(small.body.data.unavailable).toContain('serviceHealth');
      expect(cypherRuns).toEqual([]);
      CIS.push(...Array.from({ length: 121 }, (_, index) => ({
        id: `budget-${index}`, name: `Budget ${index}`, status: 'active', organization_id: ORG_A,
      })));
      const large = await request(app).get(`/api/v1/dashboards/business-service?organizationId=${ORG_B}`).set(AS_A);
      expect(large.status).toBe(200);
      expect(large.body.data).toEqual(small.body.data);
      expect(cypherRuns).toEqual([]);
    } finally {
      CIS.length = baseline;
    }
  });

});

describe('global dashboards', () => {
  it("executive dashboard aggregates only the caller org's CIs", async () => {
    const res = await request(app).get(`/api/v1/dashboards/executive?${SPOOF}`).set(AS_A);

    expect(res.status).toBe(200);
    expect(res.body.data.totalITSpend).toBe(A_ACTIVE_COST);
    const reported = [
      ...res.body.data.topCostDrivers.map((d: { serviceId: string }) => d.serviceId),
      ...res.body.data.riskMatrix.services.map((s: { id: string }) => s.id),
      ...res.body.data.valueScorecard.map((v: { serviceId: string }) => v.serviceId),
    ];
    expect(reported.length).toBeGreaterThan(0);
    expect(reported.filter(id => byId(id)!['organization_id'] !== ORG_A)).toEqual([]);
    expect(unscopedCIMatches()).toEqual([]);
  });

  it('finops dashboard Cypher carries the token org on every CI match', async () => {
    const res = await request(app).get(`/api/v1/dashboards/finops?${SPOOF}`).set(AS_A);

    expect(res.status).toBe(200);
    expect(cypherRuns.length).toBeGreaterThan(0);
    expect(unscopedCIMatches()).toEqual([]);
    expect(res.body.data.onPremVsCloud.totalCost).toBe(A_ACTIVE_COST);
  });

  it('itsm and cio dashboards carry the token org', async () => {
    const itsm = await request(app).get(`/api/v1/dashboards/itsm?${SPOOF}`).set(AS_A);
    const cio = await request(app).get(`/api/v1/dashboards/cio?${SPOOF}`).set(AS_A);

    expect(itsm.status).toBe(200);
    expect(cio.status).toBe(200);
    expect(unscopedCIMatches()).toEqual([]);

    const statusCIs = itsm.body.data.ciStatus.flatMap((s: { cis: Array<{ ci_id: string }> }) => s.cis.map(c => c.ci_id));
    expect(statusCIs.sort()).toEqual(FAKE_CIS.filter(c => c.organizationId === ORG_A).map(c => c.id).sort());
    expect(cio.body.data.configurationAccuracy.totalCIs).toBe(A_ACTIVE.length);
  });
  it('itsm serves the token org\'s own ITIL records, never another org\'s or an owner-less row', async () => {
    const own = await request(app).get(`/api/v1/dashboards/itsm?${SPOOF}`).set(AS_A);
    expect(own.status).toBe(200);
    const data = own.body.data;

    // Open = not resolved/closed/cancelled; most urgent first; INC-B*/INC-NULL are not A's.
    expect(data.openIncidents.map((i: { id: string }) => i.id)).toEqual(['INC-A2', 'INC-A1']);
    expect(data.openIncidentCount).toBe(2);
    expect(data.openIncidents[0]).toMatchObject({
      id: 'INC-A2', title: 'A p1 open', priority: 'P1', status: 'new',
      affectedCI: 'bs-a-app', assignedTeam: 'DBA',
    });
    expect(data.openIncidents[1]).toMatchObject({ priority: 'P3', affectedCI: 'a-web', assignedTeam: null });
    expect(data.openIncidents[0].age).toBeGreaterThanOrEqual(48);
    expect(data.openIncidents[0].age).toBeLessThan(50);
    expect(data.openIncidents[1].age).toBeGreaterThanOrEqual(5);
    expect(data.openIncidents[1].age).toBeLessThan(7);

    expect(data.changesInProgress.map((c: { id: string }) => c.id)).toEqual(['CHG-A2', 'CHG-A1']);
    expect(data.changesInProgressCount).toBe(2);
    expect(data.changesInProgress[0]).toMatchObject({
      id: 'CHG-A2', type: 'emergency', status: 'in_progress', riskLevel: 'low',
      affectedCIs: ['bs-a-app', 'a-web'], assignedTo: 'alice',
    });
    expect(data.changesInProgress[1]).toMatchObject({ id: 'CHG-A1', riskLevel: 'high', assignedTo: null });

    // 90-day window (INC-A5 is 200 days old); mean over resolved incidents only; cancelled
    // INC-A7 (also on a-web) is not a failure; a CI id that is not this org's graph node
    // (b-secret) is named null, never B's name.
    expect(data.topFailingCIs).toEqual([
      { ci_id: 'a-web', name: 'a-web name', type: 'server', incidentCount: 3, mttrMinutes: 90,
        lastFailure: expect.any(String) },
      { ci_id: 'b-secret', name: null, type: null, incidentCount: 1, mttrMinutes: null,
        lastFailure: expect.any(String) },
      { ci_id: 'bs-a-app', name: 'bs-a-app name', type: 'server', incidentCount: 1, mttrMinutes: null,
        lastFailure: expect.any(String) },
    ]);

    // No SLA target or drift evaluation is stored: empty and named, not invented.
    expect(data.slaCompliance).toEqual([]);
    expect(data.baselineCompliance).toEqual([]);
    expect(data.unavailable).toEqual(['slaCompliance', 'baselineCompliance']);
    expect(JSON.stringify(data)).not.toMatch(/INC-B|CHG-B|INC-NULL|CHG-NULL|B Secret|B Team|b-secret name/);
  });

  it('itsm MTTR is computed from timestamps for an incident resolved through resolveIncident', async () => {
    // resolveIncident (itil.controller.ts) sets resolved_at = NOW() and never time_to_resolve_minutes.
    await send('query', `INSERT INTO itil_incidents (incident_number, title, impact, urgency, priority, affected_ci_id,
        status, reported_at, reported_by, organization_id)
      VALUES ('INC-A-RESOLVE', 'A resolved via product', 'low', 'low', 4, 'a-resolve-ci', 'in_progress',
        now() - interval '3 hours', 'alice', $1)`, [ORG_A]);
    try {
      const resolved = await send('query', `UPDATE itil_incidents
        SET status = 'resolved', resolution = $1, resolved_at = NOW(), updated_at = NOW()
        WHERE incident_number = $2 AND organization_id = $3 RETURNING id`, ['fixed', 'INC-A-RESOLVE', ORG_A]);
      expect(resolved).toHaveLength(1);

      const res = await request(app).get(`/api/v1/dashboards/itsm?${SPOOF}`).set(AS_A);

      expect(res.status).toBe(200);
      const entry = res.body.data.topFailingCIs.find((c: { ci_id: string }) => c.ci_id === 'a-resolve-ci');
      expect(entry).toMatchObject({ incidentCount: 1, mttrMinutes: 180 });
    } finally {
      await send('query', `DELETE FROM itil_incidents WHERE incident_number = 'INC-A-RESOLVE'`);
    }
  });

  it('itsm for org B sees only B\'s records, and an org with none gets honest zeros', async () => {
    const foreign = await request(app).get('/api/v1/dashboards/itsm').set(bearer('user-b', ORG_B));
    expect(foreign.status).toBe(200);
    expect(foreign.body.data.openIncidents.map((i: { id: string }) => i.id)).toEqual(['INC-B1', 'INC-B2']);
    expect(foreign.body.data.changesInProgress.map((c: { id: string }) => c.id)).toEqual(['CHG-B1']);
    // INC-B2's CI belongs to org A: its name is not disclosed to B.
    expect(foreign.body.data.topFailingCIs).toContainEqual(
      expect.objectContaining({ ci_id: 'a-web', name: null, type: null, incidentCount: 1 }));

    const ORG_C = '33333333-3333-4333-8333-333333333333';
    USERS['user-c'] = { _id: 'user-c', _username: 'carol', _role: 'admin', _enabled: true, _organizationId: ORG_C };
    const empty = await request(app).get('/api/v1/dashboards/itsm').set(bearer('user-c', ORG_C));
    expect(empty.status).toBe(200);
    expect(empty.body.data).toMatchObject({
      openIncidents: [], openIncidentCount: 0, changesInProgress: [], changesInProgressCount: 0, topFailingCIs: [],
      ciStatus: [],
    });
    // Zero open incidents is a real zero: only SLA and drift are unavailable.
    expect(empty.body.data.unavailable).toEqual(['slaCompliance', 'baselineCompliance']);
  });

  it('keeps large-tenant executive, CIO, FinOps and ITSM counts complete without materializing all CIs', async () => {
    const baseline = CIS.length;
    try {
      CIS.push(...Array.from({ length: 130 }, (_, index) => ({
        id: `large-a-${index}`, name: `Large A ${index}`, status: 'active', organization_id: ORG_A,
        tbm_monthly_cost: 2, tbm_resource_tower: 'compute',
        bsm_business_criticality: 'tier_1', bsm_customer_facing: true,
        discovery_provider: 'aws',
      })));
      CIS.push(...Array.from({ length: 9 }, (_, index) => ({
        id: `large-b-${index}`, name: `Large B ${index}`, status: 'active', organization_id: ORG_B,
        tbm_monthly_cost: 3000, tbm_resource_tower: 'foreign',
        bsm_business_criticality: 'tier_2', bsm_customer_facing: true,
        discovery_provider: 'gcp',
      })));
      const paths = ['executive', 'cio', 'finops', 'itsm'];
      const owned = [];
      for (const path of paths) {
        owned.push(await request(app).get(`/api/v1/dashboards/${path}?organizationId=${ORG_B}`).set(AS_A));
      }
      for (const response of owned) expect(response.status).toBe(200);
      expect(owned[0]!.body.data.totalITSpend).toBe(A_ACTIVE_COST + 260);
      expect(owned[0]!.body.data.costByCapability).toContainEqual({
        capability: 'compute', totalCost: A_ACTIVE_COST + 260, businessServices: [],
      });
      expect(owned[0]!.body.data.serviceHealthByTier[0].serviceCount).toBe(A_ACTIVE.length + 130);
      expect(owned[0]!.body.data.topCostDrivers).toHaveLength(10);
      expect(owned[1]!.body.data.configurationAccuracy.totalCIs).toBe(A_ACTIVE.length + 130);
      expect(owned[2]!.body.data.onPremVsCloud.totalCost).toBe(A_ACTIVE_COST + 260);
      expect(owned[2]!.body.data.cloudCosts).toEqual([]);
      expect(owned[3]!.body.data.ciStatus.find((status: { status: string }) =>
        status.status === 'active').count).toBe(A_ACTIVE.length + 130);
      expect(owned[3]!.body.data.ciStatus.find((status: { status: string }) =>
        status.status === 'active').cis).toHaveLength(5);
      expect(Math.max(0, ...transferredCIs)).toBeLessThanOrEqual(5);
      expect(cypherRuns.every(({ config }) => config?.timeout === 5000)).toBe(true);

      const firstForeignRun = cypherRuns.length;
      const foreign = [];
      for (const path of paths) {
        foreign.push(await request(app).get(`/api/v1/dashboards/${path}?organizationId=${ORG_A}`)
          .set(bearer('user-b', ORG_B)));
      }
      for (const response of foreign) expect(response.status).toBe(200);
      expect(foreign[0]!.body.data.totalITSpend).toBe(16000 + 27000);
      expect(foreign[1]!.body.data.configurationAccuracy.totalCIs).toBe(11);
      expect(foreign[2]!.body.data.onPremVsCloud.totalCost).toBe(16000 + 27000);
      expect(foreign[3]!.body.data.ciStatus.find((status: { status: string }) =>
        status.status === 'active').count).toBe(11);
      expect(unscopedCIMatches(ORG_B, cypherRuns.slice(firstForeignRun))).toEqual([]);
    } finally {
      CIS.length = baseline;
    }
  });

  it('refuses over 100 distinct tenant towers or statuses with one fixed aggregate error', async () => {
    const baseline = CIS.length;
    try {
      CIS.push(...Array.from({ length: 101 }, (_, index) => ({
        id: `group-${index}`, status: 'active', organization_id: ORG_A,
        tbm_monthly_cost: 1, tbm_resource_tower: `tower-${index}`,
      })));
      for (const path of ['executive', 'cio', 'finops']) {
        const res = await request(app).get(`/api/v1/dashboards/${path}`).set(AS_A);
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ success: false, error: 'Dashboard aggregate resource limit exceeded' });
      }
      for (let index = 0; index < 101; index++) CIS[baseline + index]!['status'] = `status-${index}`;
      const itsm = await request(app).get('/api/v1/dashboards/itsm').set(AS_A);
      expect(itsm.status).toBe(503);
      expect(itsm.body).toEqual({ success: false, error: 'Dashboard aggregate resource limit exceeded' });
    } finally {
      CIS.length = baseline;
    }
  });

  it('returns a fixed timeout for graph transaction deadlines on each global dashboard', async () => {
    neo4jErrorCode = 'Neo.TransientError.Transaction.TransactionTimedOut';
    for (const path of ['executive', 'cio', 'finops', 'itsm']) {
      const res = await request(app).get(`/api/v1/dashboards/${path}`).set(AS_A);
      expect(res.status).toBe(504);
      expect(res.body).toEqual({ success: false, error: 'Dashboard analysis timed out' });
    }
    expect(cypherRuns.every(({ config }) => config?.timeout === 5000)).toBe(true);
  });

  it('shares principal and tenant dashboard admission across all global routes and business service', async () => {
    const hold = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const secondEntered = Promise.withResolvers<void>();
    let ownRuns = 0;
    const original = neo4jSession.run.bind(neo4jSession);
    const spy = jest.spyOn(neo4jSession, 'run').mockImplementation(async (query, params = {}, config) => {
      if (params['organizationId'] === ORG_A
        && ((ownRuns === 0 && query.includes('RETURN capability, sum(monthlyCost) AS totalCost'))
          || (ownRuns === 1 && query.includes('AS cloudCost')))) {
        if (++ownRuns === 1) entered.resolve();
        else secondEntered.resolve();
        await hold.promise;
      }
      return original(query, params, config);
    });
    const first = request(app).get('/api/v1/dashboards/executive').set(AS_A).then(response => response);
    let second: Promise<request.Response> | undefined;
    try {
      await entered.promise;
      const principal = await request(app).get('/api/v1/dashboards/cio').set(AS_A);
      expect(principal.status).toBe(429);
      expect(principal.body).toEqual({ success: false, error: 'Dashboard analysis rate limit exceeded' });
      const businessService = await request(app).get('/api/v1/dashboards/business-service').set(AS_A);
      expect(businessService.status).toBe(429);
      expect(businessService.body).toEqual(principal.body);

      second = request(app).get('/api/v1/dashboards/finops')
        .set(bearer(`user-a-${++principalOrdinal}`, ORG_A)).then(response => response);
      await secondEntered.promise;
      const tenant = await request(app).get('/api/v1/dashboards/itsm')
        .set(bearer(`user-a-${++principalOrdinal}`, ORG_A));
      expect(tenant.status).toBe(429);
      expect(tenant.body).toEqual(principal.body);
      expect(ownRuns).toBe(2);
      const foreign = await request(app).get('/api/v1/dashboards/itsm').set(bearer('user-b', ORG_B));
      expect(foreign.status).toBe(200);
    } finally {
      hold.resolve();
      await Promise.all([first, second].filter((pending): pending is Promise<request.Response> => !!pending));
      spy.mockRestore();
    }
  });

  it('returns fixed 504 when total dashboard work exceeds its 20-second deadline', async () => {
    const started = Date.now();
    const original = neo4jSession.run.bind(neo4jSession);
    let clock: jest.SpyInstance | undefined;
    const spy = jest.spyOn(neo4jSession, 'run').mockImplementation(async (...args) => {
      const result = await original(...args);
      clock ??= jest.spyOn(Date, 'now').mockReturnValue(started + 30_000);
      return result;
    });
    try {
      const response = await request(app).get('/api/v1/dashboards/executive').set(AS_A);
      expect(response.status).toBe(504);
      expect(response.body).toEqual({ success: false, error: 'Dashboard analysis timed out' });
    } finally {
      clock?.mockRestore();
      spy.mockRestore();
    }
  });

  it('keeps a stalled global graph request admitted only until work actually finishes after deadline 504', async () => {
    const hold = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const realSetTimeout = global.setTimeout;
    const timer = jest.spyOn(global, 'setTimeout').mockImplementation(((handler, ms, ...args) =>
      realSetTimeout(handler, ms === 20_000 ? 10 : ms, ...args)) as typeof setTimeout);
    const original = neo4jSession.run.bind(neo4jSession);
    const spy = jest.spyOn(neo4jSession, 'run').mockImplementation(async (...args) => {
      entered.resolve();
      await hold.promise;
      return original(...args);
    });
    const finished = Promise.withResolvers<void>();
    const close = jest.spyOn(neo4jSession, 'close').mockImplementation(async () => { finished.resolve(); });
    const running = request(app).get('/api/v1/dashboards/executive').set(AS_A).then(response => response);
    try {
      await entered.promise;
      const timedOut = await running;
      expect(timedOut.status).toBe(504);
      expect(timedOut.body).toEqual({ success: false, error: 'Dashboard analysis timed out' });
      const stillWorking = await request(app).get('/api/v1/dashboards/business-service').set(AS_A);
      expect(stillWorking.status).toBe(429);
      expect(stillWorking.body).toEqual({ success: false, error: 'Dashboard analysis rate limit exceeded' });
    } finally {
      hold.resolve();
      await finished.promise;
      timer.mockRestore();
      spy.mockRestore();
      close.mockRestore();
    }
  });

  it('does not expose unexpected graph diagnostics from any global dashboard', async () => {
    neo4jErrorCode = 'Neo.ClientError.Statement.SyntaxError';
    for (const [path, failure] of [
      ['executive', 'Failed to fetch executive dashboard'],
      ['cio', 'Failed to fetch CIO dashboard'],
      ['finops', 'Failed to fetch FinOps dashboard'],
      ['itsm', 'Failed to fetch ITSM dashboard'],
    ]) {
      const response = await request(app).get(`/api/v1/dashboards/${path}`).set(AS_A);
      expect(response.status).toBe(500);
      expect(response.body).toEqual({ success: false, error: failure });
      expect(response.text).not.toContain('graph failure details');
    }
  });

});

describe('fail closed without an organization claim', () => {
  it.each([
    '/api/v1/dashboards/executive',
    '/api/v1/dashboards/cio',
    '/api/v1/dashboards/itsm',
    '/api/v1/dashboards/finops',
    '/api/v1/dashboards/business-service',
    '/api/v1/dashboards/business-service/bs-a-app',
  ])('403 with zero queries without an org claim: %s', async path => {
    for (const headers of [bearer('user-none'), bearer('user-bad', 'not-a-uuid')]) {
      const res = await request(app).get(`${path}?organizationId=${ORG_A}`).set(headers);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ _error: 'Forbidden', _message: 'Organization claim required', code: 'ORGANIZATION_REQUIRED' });
    }
    expect(pgQueries + cypherRuns.length).toBe(0);
  });
});
