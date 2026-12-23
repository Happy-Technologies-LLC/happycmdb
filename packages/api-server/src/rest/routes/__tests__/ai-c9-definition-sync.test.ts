// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1447 (AAI S4): the per-tenant C9 sync binds agent releases to business services from HappyHive's active delivery
 * definitions, with the organization's own happyhive-c9 principal. Real journal, audit chain, credential store and
 * ai_sync_cursors on PGlite as the app login cmdb_user, and the real mapped-CIs route; Neo4j is an in-memory node map;
 * HappyHive is a 127.0.0.1 server that checks the bearer token and answers the lineage shape of
 * `GET /api/v1/delivery-definitions?service_id=`.
 */
import { fork } from 'child_process';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { join } from 'path';
import express from 'express';
import request from 'supertest';

const A = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const NO_CREDENTIAL = 'cccccccc-cccc-4ccc-cccc-cccccccccccc';
const TWO_CREDENTIALS = 'dddddddd-dddd-4ddd-dddd-dddddddddddd';
const UNDECODABLE = 'eeeeeeee-eeee-4eee-eeee-eeeeeeeeeeee';
const LONG_TOKEN = 'ffffffff-ffff-4fff-ffff-ffffffffffff';
const fakeToken = () => `test-c9-token-${randomBytes(16).toString('hex')}`;
const TOKEN_A = fakeToken();
const TOKEN_B = fakeToken();
/** Shaped like a signed JWT, far past the 512 characters the other principals allow. */
const TOKEN_LONG = `test-${'h'.repeat(95)}.${'p'.repeat(1000)}.${'s'.repeat(398)}`;
const TOKENS = [TOKEN_A, TOKEN_B, TOKEN_LONG];
Object.assign(process.env, {
  JWT_SECRET: randomBytes(32).toString('hex'), AUDIT_CHAIN_KEY: randomBytes(32).toString('hex'),
  CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  NEO4J_URI: 'bolt://127.0.0.1:1', NEO4J_USERNAME: 'unused', NEO4J_PASSWORD: 'unused',
  POSTGRES_HOST: '127.0.0.1', POSTGRES_DB: 'unused', POSTGRES_USER: 'unused', POSTGRES_PASSWORD: 'unused',
  REDIS_HOST: '127.0.0.1', KAFKA_CLIENT_ID: 'unused', KAFKA_GROUP_ID: 'unused',
});
const host = fork(join(__dirname, 'fixtures/pglite-host.cjs'), [], { serialization: 'advanced' });
let serial = 0;
const pending = new Map<number, PromiseWithResolvers<{ rows: Record<string, any>[]; rowCount: number }>>();
host.on('message', ({ id, rows, rowCount, error, code }: { id: number; rows: Record<string, any>[]; rowCount?: number;
  error?: string; code?: string }) => {
  const call = pending.get(id)!;
  pending.delete(id);
  if (error) call.reject(Object.assign(new Error(error), { code }));
  else call.resolve({ rows, rowCount: rowCount || rows.length });
});
function mockSql(text: string, params: unknown[] = [], op: 'query' | 'exec' = 'query') {
  const id = serial++;
  const call = Promise.withResolvers<{ rows: Record<string, any>[]; rowCount: number }>();
  pending.set(id, call);
  host.send({ id, op, sql: text, params });
  return call.promise;
}
/** Runs before a statement of the code under test; a test injects a failure or a concurrent change here. */
let mockBeforeStatement: ((text: string, params: unknown[]) => Promise<void>) | null = null;
/** What each transaction passed to release(): an Error discards the connection. */
const mockReleased: unknown[] = [];
jest.mock('pg', () => {
  const actual = jest.requireActual('pg');
  const query = async (text: string, params: unknown[] = []) => {
    await mockBeforeStatement?.(text, params);
    return mockSql(text, params);
  };
  class Pool {
    options = {};
    on() { return this; }
    query(text: string, params?: unknown[]) { return query(text, params); }
    async connect() { return { query, release: (error?: Error) => { mockReleased.push(error); } }; }
    async end() { return undefined; }
  }
  return { ...actual, Pool, default: { ...actual, Pool } };
});
const mockGraph = { nodes: new Map<string, Record<string, any>>(), fences: new Map<string, Record<string, unknown>>() };
jest.mock('neo4j-driver', () => {
  const actual = jest.requireActual('neo4j-driver');
  const record = (values: Record<string, unknown>) => ({ get: (key: string) => values[key], toObject: () => values });
  const owned = (id: unknown, org: unknown) => {
    const node = mockGraph.nodes.get(id as string);
    return node?.['organization_id'] === org ? node : undefined;
  };
  const run = async (query: string, params: Record<string, any> = {}) => {
    if (query.includes('SHOW CONSTRAINTS')) return { records: [record({ present: 1 })] };
    if (query.includes('MERGE (op:ReconciliationOp')) {
      return { records: [record(mockGraph.fences.get(params['op']) ?? { outcome: 'aborted', org: params['org'], ci: params['ci'], operation: params['operation'] })] };
    }
    if (query.includes('fences_created')) { // journaled CI create and update
      let applied = false;
      if (query.startsWith('CREATE (ci:CI')) {
        mockGraph.nodes.set(params['id'], { ...Object.fromEntries(Object.entries(params['props']).filter(([, v]) => v !== null)),
          id: params['id'], organization_id: params['org'] });
        applied = true;
      }
      for (const fence of applied ? params['fences'] : []) {
        mockGraph.fences.set(fence.op_id, { outcome: 'applied', org: params['org'], ci: fence.ci_id, operation: fence.operation });
      }
      return { records: [record({ fences_created: applied ? params['fences'].length : 0 })] };
    }
    if (query.includes('RETURN ci.id AS id')) { // filterOwnedDimensionRows
      return { records: (params['ids'] as string[]).filter(id => owned(id, params['organizationId'])).map(id => record({ id })) };
    }
    const node = owned(params['id'], params['organizationId']);
    if (query.includes('properties(ci) AS props')) return { records: node ? [record({ props: { ...node } })] : [] };
    if (query.trim().endsWith('RETURN ci')) return { records: node ? [record({ ci: { properties: node } })] : [] };
    throw new Error(`unexpected statement: ${query}`);
  };
  const driver = () => ({ session: () => ({ run, close: async () => undefined }), close: async () => undefined });
  return { __esModule: true, ...actual, default: { ...actual.default, driver }, driver };
});
jest.mock('@cmdb/database/bullmq/queue-manager', () => ({}));
const identities: Record<string, Record<string, unknown>> = {
  alice: { _id: 'alice', _username: 'alice', _role: 'operator', _enabled: true, _organizationId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa' },
};
jest.mock('../../../auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({ findUserById: async (id: string) => identities[id] ?? null, findApiKeyByKey: async () => null })),
}));
jest.mock('@cmdb/event-processor', () => ({
  ...jest.requireActual('@cmdb/event-processor'), getEventProducer: () => ({ emit: async () => [] }),
}));
// startAISyncC9 needs Redis: its queue and worker are recorders, the processor the worker was given is the real one.
const mockBull = { queues: [] as Array<{ name: string; added: unknown[][] }>,
  workers: [] as Array<{ name: string; processor: (job: unknown) => Promise<unknown>; closed: boolean }> };
jest.mock('bullmq', () => {
  class Queue {
    readonly state: { name: string; added: unknown[][] };
    constructor(name: string) { this.state = { name, added: [] }; mockBull.queues.push(this.state); }
    async add(...args: unknown[]) { this.state.added.push(args); return {}; }
    async close() { return undefined; }
  }
  class Worker {
    readonly state: { name: string; processor: (job: unknown) => Promise<unknown>; closed: boolean };
    constructor(name: string, processor: (job: unknown) => Promise<unknown>) {
      this.state = { name, processor, closed: false };
      mockBull.workers.push(this.state);
    }
    on() { return this; }
    async close() { this.state.closed = true; }
  }
  return { ...jest.requireActual('bullmq'), Queue, Worker };
});
jest.mock('@cmdb/database', () => ({
  ...jest.requireActual('@cmdb/database'),
  getRedisClient: () => ({ getConnection: () => ({ duplicate: () => ({ quit: async () => undefined }) }) }),
}));

import { CodedJobError, getEncryptionService, jobErrorCode, loadConfig, logger } from '@cmdb/common';
import { ADMISSION_LOCK_KEY, AISyncWriter, getNeo4jClient, getPostgresClient, getUnifiedCredentialService } from '@cmdb/database';
import { c9Origin } from '../../../../../discovery-engine/src/ai-sync/c9-client';
import { C9_FANOUT_JOB, C9_TENANT_JOB, syncC9Definitions } from '../../../../../discovery-engine/src/ai-sync/c9-definition-sync';
import { C9_SYNC_CRON, startAISyncC9 } from '../../../../../discovery-engine/src/workers/ai-sync-c9.worker';
import { JWTService } from '../../../auth/jwt.service';
import { getAuthMiddleware } from '../../../auth/auth-bootstrap';
import { businessServiceRoutes } from '../business-service.routes';
import { APP_GRANTS_SQL, ENTER_APP_LOGIN_SQL, assertAppLogin, createLoginRolesSql, journalReadAclSql, receiptTableSql } from './fixtures/app-login';

const app = express();
app.use(express.json());
app.use('/api/v1', getAuthMiddleware().authenticate());
app.use('/api/v1/business-services', businessServiceRoutes);
const jwt = new JWTService(loadConfig().auth.jwt);

const rows = async (text: string, params: unknown[] = []) => (await mockSql(text, params)).rows;
const digest = (hex: string) => `sha256:${hex.repeat(64)}`;
const REL1 = digest('1');
const REL2 = digest('2');

type Version = [releaseDigest: string, status: 'draft' | 'active' | 'retired'];
/** The C9 list body: the one lineage of a service, as happyhive's deliveryDefinitionService.listByService builds it. */
function lineage(serviceId: string, ...versions: Version[]) {
  const active = versions.findIndex(([, status]) => status === 'active');
  const at = '2026-12-20T09:00:00.000Z';
  return { items: [{ definition_id: `def-${serviceId}`, organization_id: 'hive-org', service_id: serviceId, created_by: 'user-1',
    created_at: at, active_version: active < 0 ? null : active + 1,
    versions: versions.map(([release_digest, status], i) => ({ version: i + 1, release_digest, status, intake: null,
      outcome_measures: [], created_by: 'user-1', created_at: at, activated_at: null, retired_at: null })) }],
  next_cursor: null, as_of: at };
}

type Reply = { status: number; body: string; type?: string; location?: string } | 'reset';
const hive = {
  /** `token|service_id` → the 200 body of that tenant's lineage. */
  definitions: new Map<string, unknown>(),
  /** service_id → a reply overriding the lineage. */
  replies: new Map<string, Reply>(),
  hits: [] as Array<{ method: string; path: string; query: string[]; auth: string; headers: string[]; at: number }>,
};
const bind = (token: string, serviceId: string, ...versions: Version[]) =>
  hive.definitions.set(`${token}|${serviceId}`, lineage(serviceId, ...versions));
const server: Server = createServer((req, res) => {
  const url = new URL(req.url!, 'http://hive');
  const serviceId = url.searchParams.get('service_id') ?? '';
  const auth = String(req.headers.authorization);
  hive.hits.push({ method: req.method!, path: url.pathname, query: [...url.searchParams.keys()], auth,
    headers: Object.keys(req.headers), at: Date.now() });
  const reply = hive.replies.get(serviceId);
  if (reply === 'reset') return req.socket.destroy();
  if (reply) {
    res.writeHead(reply.status, { 'content-type': reply.type ?? 'application/json', ...(reply.location ? { location: reply.location } : {}) });
    return res.end(reply.body);
  }
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const body = hive.definitions.get(`${token}|${serviceId}`);
  const status = !TOKENS.includes(token) ? 401 : body ? 200 : 404;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(status === 200 ? body : status === 404 ? { error: 'Delivery definition not found', code: 'definition_not_found' }
    : { error: 'unauthenticated' }));
});

let baseUrl = '';
const sync = (org: string) => syncC9Definitions(org, { neo4j: getNeo4jClient(), pool: getPostgresClient().pool, baseUrl });
const release = async (org: string, releaseDigest: string) => (await new AISyncWriter(getNeo4jClient()).upsert(org, 'c4_releases',
  { class: 'agent-release', name: `release ${releaseDigest.slice(7, 9)}`, lifecycle: 'live', attributes: { release_digest: releaseDigest } })).ciId;
let a1: string;
let a2: string;
let b1: string;
let bOnly: string;
const mapRow = (ciId: string, serviceId: string, type = 'provides') => mockSql(
  `INSERT INTO ci_business_service_mappings (ci_id, service_id, mapping_type, confidence_score) VALUES ($1, $2, $3, 0.5)`,
  [ciId, serviceId, type]);
const mappings = () => rows(`SELECT id, ci_id, service_id, mapping_type, confidence_score FROM ci_business_service_mappings
  ORDER BY service_id, mapping_type, ci_id`);
const pairs = async (serviceId = 'bs-a-1') => (await mappings()).filter(r => r['service_id'] === serviceId)
  .map(r => [r['ci_id'], r['mapping_type']]);
const audits = () => rows(`SELECT entity_id, action, actor, actor_type, organization_id, changes, metadata FROM audit_log
  WHERE entity_type = 'BUSINESS_SERVICE' ORDER BY timestamp, id`);
const auditChange = (serviceId: string, oldValue: string | null, newValue: string | null) => expect.objectContaining({
  entity_id: serviceId, action: 'UPDATE', actor: 'sync:c9_definitions', actor_type: 'system', organization_id: A,
  changes: [{ field: 'ci_mapping', old_value: oldValue, new_value: newValue }],
  metadata: { operation: 'update', version: 1, stream: 'c9_definitions', definition_id: `def-${serviceId}`, organization_id: A },
});
const cursor = async (org: string) => (await rows(`SELECT cursor, as_of, last_error_code FROM ai_sync_cursors
  WHERE organization_id = $1 AND stream = 'c9_definitions'`, [org]))[0];
const logSpies = () => (['info', 'warn', 'error', 'debug'] as const).map(level => jest.spyOn(logger, level));

beforeAll(async () => {
  const migrations = join(__dirname, '../../../../../database/src/postgres/migrations');
  const sql = (file: string) => readFileSync(join(migrations, file), 'utf8');
  const schema = sql('001_complete_schema.sql');
  await mockSql(['CREATE SCHEMA cmdb;', ...schema.match(/CREATE TYPE audit_\w+ AS ENUM \([^;]*\);/g)!, ...['audit_log', 'cmdb.dim_ci',
    'ci_source_lineage', 'ci_field_sources', 'reconciliation_conflicts', 'reconciliation_rules', 'source_authority', 'ci_change_history',
    'dim_business_services', 'ci_business_service_mappings', 'credentials']
    .map(table => schema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table.replace('.', '\\.')} \\([\\s\\S]*?\\n\\);`))![0])]
    .join('\n'), [], 'exec');
  for (const file of ['003_audit_hash_chain.sql', '008_business_service_organization_scope.sql', '011_ci_organization_scope.sql',
    '028_change_history_reconciliation_org_provenance.sql', '029_reconciliation_conflict_identity_rules.sql',
    '037_reconciliation_org_contract.sql', '043_business_service_record_c1.sql']) {
    await mockSql(`BEGIN;\n${sql(file)}\nCOMMIT;`, [], 'exec');
  }
  await mockSql(`ALTER TABLE credentials ADD COLUMN organization_id UUID;
    ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS organization_id UUID;
    ALTER TABLE ci_change_history ADD COLUMN ci_incarnation_id UUID;
    ALTER TABLE ci_change_history ADD CONSTRAINT ci_change_history_organization_required CHECK (organization_id IS NOT NULL) NOT VALID;`,
  [], 'exec'); // 021, 025
  const [{ db }] = (await mockSql('SELECT current_database() AS db')).rows;
  await mockSql(`${createLoginRolesSql(db)} RESET ROLE; ${APP_GRANTS_SQL} ${journalReadAclSql()}
    GRANT SELECT, INSERT, UPDATE ON ci_reconciliation_operations, ci_reconciliation_epochs, ci_field_sources, ci_source_lineage,
      reconciliation_conflicts, source_authority TO cmdb_user;
    GRANT SELECT ON reconciliation_rules TO cmdb_user; GRANT SELECT, INSERT ON ci_change_history TO cmdb_user;
    GRANT SELECT ON credentials TO cmdb_user;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA public, cmdb TO cmdb_user;`, [], 'exec');
  await mockSql(`BEGIN;\n${sql('047_ai_sync_cursors.sql')}\nCOMMIT;`, [], 'exec');
  await mockSql(receiptTableSql(), [], 'exec');
  for (const [serviceId, org, lifecycle] of [['bs-a-1', A, 'live'], ['bs-a-2', A, 'live'], ['bs-a-planned', A, 'planned'],
    ['bs-b-1', B, 'live'], ['bs-none', NO_CREDENTIAL, 'live'], ['bs-two', TWO_CREDENTIALS, 'live'],
    ['bs-bad', UNDECODABLE, 'live'], ['bs-long', LONG_TOKEN, 'live']] as const) {
    await mockSql(`INSERT INTO dim_business_services (service_id, name, service_classification, tbm_tower, business_criticality,
      operational_status, organization_id, lifecycle) VALUES ($1, $1, 'application', 'application', 'high', 'active', $2, $3)`,
    [serviceId, org, lifecycle]);
  }
  const stored = (token: string) => JSON.stringify(getEncryptionService().encrypt(JSON.stringify({ token })));
  for (const [name, org, credentials] of [['a', A, stored(TOKEN_A)], ['b', B, stored(TOKEN_B)],
    ['two-1', TWO_CREDENTIALS, stored(TOKEN_A)], ['two-2', TWO_CREDENTIALS, stored(TOKEN_B)],
    ['bad', UNDECODABLE, '{"encrypted":"fake-undecodable"}'], ['long', LONG_TOKEN, stored(TOKEN_LONG)]] as const) {
    await mockSql(`INSERT INTO credentials (name, protocol, scope, credentials, tags, created_by, organization_id)
      VALUES ($3, 'bearer', 'api', $1::jsonb, ARRAY['happyhive-c9'], 'admin', $2)`, [credentials, org, `happyhive c9 ${name}`]);
  }
  await mockSql(ENTER_APP_LOGIN_SQL, [], 'exec');
  await assertAppLogin(rows);
  // A and B hold the same release digest as two CIs; only B holds `digest('9')`.
  a1 = await release(A, REL1);
  a2 = await release(A, REL2);
  b1 = await release(B, REL1);
  bOnly = await release(B, digest('9'));
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60000);
beforeEach(async () => {
  mockBeforeStatement = null;
  hive.definitions.clear();
  hive.replies.clear();
  hive.hits.length = 0;
  await mockSql('DELETE FROM ci_business_service_mappings');
});
afterAll(async () => {
  host.kill();
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
});

it('AC1: an active definition binding a service to a release maps the release CI as provides, with one audit row, inside one locked transaction', async () => {
  bind(TOKEN_A, 'bs-a-1', [REL1, 'active']);
  await mockSql(`INSERT INTO cmdb.dim_ci (ci_id, ci_name, ci_type, ci_status, organization_id)
    VALUES ($1, 'release 11', 'agent-release', 'active', $2)`, [a1, A]); // the ETL copies every :CI node to the dimension
  let held: Record<string, unknown> | undefined;
  mockBeforeStatement = async text => {
    if (!text.startsWith('INSERT INTO ci_business_service_mappings')) return;
    held = (await rows(`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND mode = 'ShareLock'
        AND ((classid::bigint << 32) | objid::bigint) = ${ADMISSION_LOCK_KEY}) AS admission,
      (SELECT xmax::text = pg_current_xact_id_if_assigned()::text FROM dim_business_services WHERE service_id = 'bs-a-1') AS service_row,
      current_setting('lock_timeout') AS lock_timeout`, [A]))[0];
  };
  const before = (await audits()).length;
  const started = Date.now();
  await expect(sync(A)).resolves.toEqual({ success: true, services: 2, added: 1, removed: 0 });
  expect(held).toEqual({ admission: true, service_row: true, lock_timeout: '5s' });
  expect(await mappings()).toEqual([expect.objectContaining({ ci_id: a1, service_id: 'bs-a-1', mapping_type: 'provides', confidence_score: 1 })]);
  expect((await audits()).slice(before)).toEqual([auditChange('bs-a-1', null, a1)]);
  const stored = (await cursor(A))!;
  expect(stored).toEqual({ cursor: stored['cursor'], as_of: new Date(stored['cursor']), last_error_code: null });
  // as_of is the start of the run.
  expect(stored['as_of'].getTime()).toBeGreaterThanOrEqual(started);
  expect(stored['as_of'].getTime()).toBeLessThanOrEqual(hive.hits[0]!.at);
  const mapped = await request(app).get('/api/v1/business-services/bs-a-1/cis')
    .set({ Authorization: `Bearer ${jwt.generateAccessToken('alice', 'alice', 'operator', A, 0, Math.floor(Date.now() / 1000))}` });
  expect([mapped.status, mapped.body.data.map((m: Record<string, unknown>) => [m['ci_id'], m['mapping_type']])])
    .toEqual([200, [[a1, 'provides']]]);
});

it('AC2: a new active release replaces the old mapping with one audit row each, a failed audit write changes nothing, and an unchanged run writes nothing', async () => {
  // bs-a-2 has no definition: its rows, to the old and the new release, are not this service's to change.
  await mapRow(a1, 'bs-a-2');
  await mapRow(a2, 'bs-a-2');
  await mapRow(a1, 'bs-a-1');
  bind(TOKEN_A, 'bs-a-1', [REL1, 'retired'], [REL2, 'active']);
  const [stored, before] = [await mappings(), (await audits()).length];
  mockBeforeStatement = async text => {
    if (text.includes('INSERT INTO audit_log')) throw new Error('test-audit-write-failure');
  };
  await expect(sync(A)).rejects.toThrow('test-audit-write-failure');
  expect([await mappings(), (await audits()).length]).toEqual([stored, before]);
  mockBeforeStatement = null;

  await expect(sync(A)).resolves.toEqual({ success: true, services: 2, added: 1, removed: 1 });
  expect(await pairs()).toEqual([[a2, 'provides']]);
  expect((await pairs('bs-a-2')).sort()).toEqual([[a1, 'provides'], [a2, 'provides']].sort());
  expect((await audits()).slice(before)).toEqual([auditChange('bs-a-1', a1, null), auditChange('bs-a-1', null, a2)]);

  const settled = [await mappings(), (await audits()).length];
  const writes: string[] = [];
  mockBeforeStatement = async text => {
    if (/^\s*(INSERT INTO|DELETE FROM) (ci_business_service_mappings|audit_log)/.test(text)) writes.push(text);
  };
  await expect(sync(A)).resolves.toEqual({ success: true, services: 2, added: 0, removed: 0 });
  expect([await mappings(), (await audits()).length, writes]).toEqual([...settled, []]);
});

it('AC2: a row another writer added or removed first gets no audit row, and a connection that cannot roll back is discarded', async () => {
  await mapRow(a1, 'bs-a-1');
  bind(TOKEN_A, 'bs-a-1', [REL2, 'active']);
  const before = (await audits()).length;
  mockBeforeStatement = async text => {
    if (text.startsWith('DELETE FROM ci_business_service_mappings')) await mockSql('DELETE FROM ci_business_service_mappings');
    if (text.startsWith('INSERT INTO ci_business_service_mappings')) await mapRow(a2, 'bs-a-1');
  };
  await expect(sync(A)).resolves.toEqual({ success: true, services: 2, added: 0, removed: 0 });
  expect([await pairs(), (await audits()).length]).toEqual([[[a2, 'provides']], before]);

  bind(TOKEN_A, 'bs-a-1', [REL1, 'active']);
  mockReleased.length = 0;
  mockBeforeStatement = async text => {
    if (text.includes('INSERT INTO audit_log')) throw new Error('test-audit-write-failure');
    if (text === 'ROLLBACK') throw new Error('test-rollback-failure');
  };
  try {
    await expect(sync(A)).rejects.toThrow('test-audit-write-failure');
    expect(mockReleased).toEqual([expect.objectContaining({ message: 'test-rollback-failure' })]);
  } finally {
    await mockSql('ROLLBACK'); // the one the code could not send
  }
});

it('AC3: a release with no CI removes the old row and records c9_release_ci_missing; a later run adds it once the CI exists', async () => {
  const REL3 = digest('3');
  await mapRow(a1, 'bs-a-1');
  bind(TOKEN_A, 'bs-a-1', [REL1, 'retired'], [REL3, 'active']);
  const before = (await audits()).length;
  await expect(sync(A)).resolves.toEqual({ success: true, services: 2, added: 0, removed: 1 });
  expect(await pairs()).toEqual([]);
  expect((await audits()).slice(before)).toEqual([auditChange('bs-a-1', a1, null)]);
  expect((await cursor(A))!['last_error_code']).toBe('c9_release_ci_missing');

  const a3 = await release(A, REL3);
  await expect(sync(A)).resolves.toEqual({ success: true, services: 2, added: 1, removed: 0 });
  expect(await pairs()).toEqual([[a3, 'provides']]);
  expect((await cursor(A))!['last_error_code']).toBeNull();
});

it('AC4: a first binding to a digest with no CI, or with an unfinished journaled write, maps nothing, creates no CI and is retried', async () => {
  const REL4 = digest('4');
  bind(TOKEN_A, 'bs-a-1', [REL4, 'active']);
  const nodes = mockGraph.nodes.size;
  for (let run = 0; run < 2; run++) {
    await expect(sync(A)).resolves.toEqual({ success: true, services: 2, added: 0, removed: 0 });
    expect([await mappings(), mockGraph.nodes.size, (await cursor(A))!['last_error_code']]).toEqual([[], nodes, 'c9_release_ci_missing']);
  }
  // Only B holds digest 9: A's binding to it has no CI, whatever another organization holds.
  bind(TOKEN_A, 'bs-a-1', [digest('9'), 'active']);
  await expect(sync(A)).resolves.toMatchObject({ added: 0 });
  expect([await mappings(), (await cursor(A))!['last_error_code']]).toEqual([[], 'c9_release_ci_missing']);

  const a4 = await release(A, REL4);
  bind(TOKEN_A, 'bs-a-1', [REL4, 'active']);
  for (const state of ['pending', 'failed']) {
    await mockSql('UPDATE ci_reconciliation_operations SET state = $2 WHERE ci_id = $1', [a4, state]);
    await expect(sync(A)).resolves.toEqual({ success: true, services: 2, added: 0, removed: 0 });
    expect([await mappings(), (await cursor(A))!['last_error_code']]).toEqual([[], 'c9_release_ci_missing']);
  }
  // Another organization's unfinished operation on the same id does not hold A's mapping back.
  await mockSql(`UPDATE ci_reconciliation_operations SET state = 'committed' WHERE ci_id = $1`, [a4]);
  await mockSql(`UPDATE ci_reconciliation_operations SET ci_id = $1, state = 'pending' WHERE ci_id = $2`, [a4, bOnly]);
  await expect(sync(A)).resolves.toEqual({ success: true, services: 2, added: 1, removed: 0 });
  expect([await pairs(), (await cursor(A))!['last_error_code']]).toEqual([[[a4, 'provides']], null]);
  await mockSql(`UPDATE ci_reconciliation_operations SET ci_id = $2, state = 'committed' WHERE ci_id = $1 AND organization_id = $3`,
    [a4, bOnly, B]);
});

it('AC5: a retired definition removes the agent-release provides row only; other CI types, other mapping types and unknown CIs stay', async () => {
  const model = (await new AISyncWriter(getNeo4jClient()).upsert(A, 'c4_releases',
    { class: 'ai-model', name: 'model', attributes: { model_id: 'test-model', profile: 'default' } })).ciId;
  await mapRow(a1, 'bs-a-1');
  await mapRow(a1, 'bs-a-1', 'supports');
  await mapRow(model, 'bs-a-1');
  await mapRow('test-manual-server', 'bs-a-1');
  await mapRow(b1, 'bs-a-1'); // another organization's agent-release CI is not this organization's
  bind(TOKEN_A, 'bs-a-1', [REL1, 'retired'], [REL2, 'draft']);
  const before = (await audits()).length;
  await expect(sync(A)).resolves.toEqual({ success: true, services: 2, added: 0, removed: 1 });
  const kept = [[b1, 'provides'], [model, 'provides'], ['test-manual-server', 'provides'], [a1, 'supports']];
  expect((await pairs()).sort()).toEqual([...kept].sort());
  expect((await audits()).slice(before)).toEqual([auditChange('bs-a-1', a1, null)]);
  expect((await cursor(A))!['last_error_code']).toBeNull();
  // A `supports` row of the desired CI is not its `provides` row.
  bind(TOKEN_A, 'bs-a-1', [REL1, 'active']);
  await expect(sync(A)).resolves.toEqual({ success: true, services: 2, added: 1, removed: 0 });
  expect((await pairs()).sort()).toEqual([...kept, [a1, 'provides']].sort());
});

it('AC6: a service with no definition (404 definition_not_found) keeps its mappings and is not an error', async () => {
  await mapRow(a1, 'bs-a-1');
  const [stored, before] = [await mappings(), (await audits()).length];
  await expect(sync(A)).resolves.toEqual({ success: true, services: 2, added: 0, removed: 0 });
  expect([await mappings(), (await audits()).length, (await cursor(A))!['last_error_code']]).toEqual([stored, before, null]);
});

it('AC7: a definition naming a service this organization does not have, or a service gone before the write, is skipped with service_not_found', async () => {
  const services = () => rows('SELECT service_id, organization_id FROM dim_business_services ORDER BY service_id');
  const held = await services();
  for (const named of ['bs-nowhere', 'bs-b-1']) {
    await mockSql('DELETE FROM ci_business_service_mappings');
    hive.definitions.set(`${TOKEN_A}|bs-a-1`, lineage(named, [REL1, 'active']));
    bind(TOKEN_A, 'bs-a-2', [digest('8'), 'active']); // processed all the same; the first skip is the one recorded
    await expect(sync(A)).resolves.toEqual({ success: true, services: 2, added: 0, removed: 0 });
    expect([await mappings(), await services(), (await cursor(A))!['last_error_code']]).toEqual([[], held, 'service_not_found']);
  }
  // bs-a-1 moves to another organization between the service list and its row lock.
  hive.definitions.clear();
  bind(TOKEN_A, 'bs-a-1', [REL1, 'active']);
  await mapRow(a2, 'bs-a-1');
  const [stored, before] = [await mappings(), (await audits()).length];
  mockBeforeStatement = async (text, params) => {
    if (text.includes('FOR UPDATE') && params[0] === 'bs-a-1') {
      await mockSql(`UPDATE dim_business_services SET organization_id = $1 WHERE service_id = 'bs-a-1'`, [B]);
    }
  };
  try {
    await expect(sync(A)).resolves.toEqual({ success: true, services: 2, added: 0, removed: 0 });
    expect([await mappings(), (await audits()).length, (await cursor(A))!['last_error_code']]).toEqual([stored, before, 'service_not_found']);
  } finally {
    mockBeforeStatement = null;
    await mockSql(`UPDATE dim_business_services SET organization_id = $1 WHERE service_id = 'bs-a-1'`, [A]);
  }
});

it('AC8: HappyHive receives only GETs, for this organization’s live services, with its token and no organization header; no row of another organization changes', async () => {
  await mapRow(b1, 'bs-b-1');
  bind(TOKEN_A, 'bs-a-1', [REL1, 'active']);
  bind(TOKEN_B, 'bs-b-1', [digest('9'), 'active']);
  const other = () => rows(`SELECT * FROM ci_business_service_mappings WHERE service_id = 'bs-b-1'`);
  const held = [await other(), await cursor(B)];
  const logs = logSpies();
  try {
    const result = await sync(A);
    expect(result).toMatchObject({ success: true, added: 1 });
    // A finished run exposes the token in none of its result, its logs or its audit rows.
    expect(logs[0]!.mock.calls.length).toBeGreaterThan(0);
    expect(JSON.stringify([result, logs.map(spy => spy.mock.calls), await audits()])).not.toContain(TOKEN_A);
  } finally {
    logs.forEach(spy => spy.mockRestore());
  }
  expect(hive.hits.map(hit => [hit.method, hit.path, hit.query, hit.auth])).toEqual([
    ['GET', '/api/v1/delivery-definitions', ['service_id'], `Bearer ${TOKEN_A}`],
    ['GET', '/api/v1/delivery-definitions', ['service_id'], `Bearer ${TOKEN_A}`],
  ]);
  expect(hive.hits.flatMap(hit => hit.headers).filter(header => /org|tenant/i.test(header))).toEqual([]);
  expect([await other(), await cursor(B)]).toEqual(held);
});

const body = (change: (item: Record<string, any>) => void) => {
  const list = lineage('bs-a-1', [REL1, 'retired'], [REL2, 'active']);
  change(list.items[0]!);
  return JSON.stringify(list);
};
const ok = (text: string): Reply => ({ status: 200, body: text });
it.each<[string, Reply, string]>([
  ['401', { status: 401, body: '{"error":"unauthenticated"}' }, 'c9_unauthenticated'],
  ['403', { status: 403, body: '{"error":"forbidden"}' }, 'c9_unauthenticated'],
  ['429', { status: 429, body: '{"error":"slow down"}' }, 'c9_unavailable'],
  ['500', { status: 500, body: '{"error":"Internal server error"}' }, 'c9_unavailable'],
  ['503', { status: 503, body: '{"error":"unavailable"}' }, 'c9_unavailable'],
  ['a transport failure', 'reset', 'c9_unavailable'],
  ['a 404 with another code', { status: 404, body: '{"code":"version_not_found"}' }, 'c9_not_found'],
  ['a non-JSON 404', { status: 404, body: '<html></html>', type: 'text/html' }, 'c9_not_found'],
  ['a redirect', { status: 302, body: '', location: '/api/v1/elsewhere?service_id=other' }, 'c9_invalid_response'],
  ['a non-JSON 200', { status: 200, body: '<html></html>', type: 'text/html' }, 'c9_invalid_response'],
  ['no item', ok('{"items":[],"next_cursor":null}'), 'c9_invalid_response'],
  ['two items', ok(JSON.stringify({ items: [lineage('bs-a-1', [REL2, 'active']).items[0], lineage('bs-a-1', [REL2, 'active']).items[0]] })),
    'c9_invalid_response'],
  ['an empty definition_id', ok(body(item => { item.definition_id = ''; })), 'c9_invalid_response'],
  ['a service_id with a control character', ok(body(item => { item.service_id = 'bs\u0000'; })), 'c9_invalid_response'],
  ['no versions', ok(body(item => { delete item.versions; })), 'c9_invalid_response'],
  ['an active_version naming a retired version', ok(body(item => { item.active_version = 1; })), 'c9_invalid_response'],
  ['a null active_version with an active version', ok(body(item => { item.active_version = null; })), 'c9_invalid_response'],
  ['a missing active_version', ok(body(item => { delete item.active_version; })), 'c9_invalid_response'],
  ['a release_digest that is not sha256:<64 hex>', ok(body(item => { item.versions[1].release_digest = 'sha256:abc'; })), 'c9_invalid_response'],
  ['another service of this organization', ok(body(item => { item.service_id = 'bs-a-2'; })), 'c9_invalid_response'],
])('AC9: %s stops the run, changes no mapping, keeps the cursor, records the fixed c9_* code and exposes no token', async (_label, reply, code) => {
  await mapRow(a1, 'bs-a-1');
  await mapRow(a1, 'bs-a-2');
  bind(TOKEN_A, 'bs-a-2', [REL2, 'active']); // would change if the run went on
  hive.replies.set('bs-a-1', reply);
  const logs = logSpies();
  try {
    const [stored, before, held] = [await mappings(), (await audits()).length, await cursor(A)];
    const result = await sync(A);
    expect(result).toMatchObject({ success: false, added: 0, removed: 0 });
    expect([await mappings(), (await audits()).length]).toEqual([stored, before]);
    expect(await cursor(A)).toEqual({ ...held, last_error_code: code });
    expect(hive.hits).toHaveLength(1);
    expect(JSON.stringify([result, logs.map(spy => spy.mock.calls), await audits()])).not.toContain(TOKEN_A);
  } finally {
    logs.forEach(spy => spy.mockRestore());
  }
});

it('AC10: no, two or an undecodable credential records its code and requests nothing; a 1500-character JWT-shaped token is sent', async () => {
  for (const [org, code] of [[NO_CREDENTIAL, 'c9_no_credential'], [TWO_CREDENTIALS, 'c9_credential_ambiguous'],
    [UNDECODABLE, 'c9_credential_invalid']] as const) {
    await expect(sync(org)).resolves.toEqual({ success: false, services: 0, added: 0, removed: 0 });
    expect(await cursor(org)).toEqual({ cursor: null, as_of: null, last_error_code: code });
  }
  expect(hive.hits).toEqual([]);
  expect(TOKEN_LONG).toHaveLength(1500);
  await expect(sync(LONG_TOKEN)).resolves.toEqual({ success: true, services: 1, added: 0, removed: 0 });
  expect(hive.hits.map(hit => hit.auth)).toEqual([`Bearer ${TOKEN_LONG}`]);
});

it('AC12: the sync starts only for an http(s) HAPPYHIVE_C9_URL without userinfo; job data is {} or {organizationId} and results are counts', async () => {
  expect([undefined, '', 'not a url', 'ftp://hive.internal', 'https://u:p@hive.internal', 'https://tok@hive.internal',
    'http://hive.internal/api?x=1'].map(c9Origin)).toEqual([null, null, null, null, null, null, 'http://hive.internal']);
  for (const url of [undefined, '', 'ftp://hive.internal', 'https://u:p@hive.internal']) await expect(startAISyncC9(url)).resolves.toBeNull();
  expect(mockBull.queues).toEqual([]);
  await expect(sync('not-a-uuid')).rejects.toThrow('invalid organization id');
  expect(hive.hits).toEqual([]);
  const handle = (await startAISyncC9(`${baseUrl}/ignored/path`))!;
  expect(handle).not.toBeNull();
  const [queue] = mockBull.queues;
  const [worker] = mockBull.workers;
  expect([queue!.name, worker!.name]).toEqual(['ai-sync-c9-definitions', 'ai-sync-c9-definitions']);
  expect(queue!.added).toEqual([[C9_FANOUT_JOB, {}, expect.objectContaining({ repeat: { pattern: C9_SYNC_CRON }, jobId: 'c9-definitions-fanout-repeatable' })]]);
  expect(C9_SYNC_CRON).toBe('*/15 * * * *');
  queue!.added.length = 0;
  await expect(worker!.processor({ name: C9_FANOUT_JOB, data: {} })).resolves.toEqual({ enqueued: 5 });
  expect(queue!.added).toEqual([A, B, TWO_CREDENTIALS, UNDECODABLE, LONG_TOKEN].map(organizationId =>
    [C9_TENANT_JOB, { organizationId }, { jobId: `${C9_TENANT_JOB}-${organizationId}`, removeOnComplete: true, removeOnFail: true }]));
  expect(await getUnifiedCredentialService(getPostgresClient().pool).listHappyHiveC9PrincipalOrganizations()).not.toContain(NO_CREDENTIAL);
  bind(TOKEN_A, 'bs-a-1', [REL1, 'active']);
  await expect(worker!.processor({ name: C9_TENANT_JOB, data: { organizationId: A } }))
    .resolves.toEqual({ success: true, services: 2, added: 1, removed: 0 });
  expect(hive.hits.map(hit => hit.path)).toEqual(['/api/v1/delivery-definitions', '/api/v1/delivery-definitions']);
  for (const job of [{ name: C9_TENANT_JOB, data: { organizationId: A, token: TOKEN_A } },
    { name: C9_TENANT_JOB, data: { organizationId: 'not-a-uuid' } }, { name: C9_TENANT_JOB, data: {} },
    { name: C9_FANOUT_JOB, data: { organizationId: A } }, { name: 'c8-cells', data: { organizationId: A } }]) {
    const refused = await worker!.processor(job).catch((error: unknown) => error);
    expect([refused instanceof CodedJobError, jobErrorCode(refused)]).toEqual([true, 'ERR_VALIDATION']);
  }
  await handle.close();
  expect(worker!.closed).toBe(true);
});
